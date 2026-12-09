import { devicePushRegistration } from "@cubby/schemas/device-fields";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  backgroundResultAlertPolicies,
  entityRoster,
} from "@cubby/schemas/entity-roster";
import type { ProvenanceJson as KernelJson } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  userId,
  type DeviceInstallId,
} from "@cubby/schemas/identifiers";
import { APPLE_APP_IDENTITIES } from "@cubby/shared/apple-app-identity";
import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { analysisImageUrl, transformWidth } from "~/lib/image-url";
import { formatCurrency } from "~/lib/number-format";
import { getApnsCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { session } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  auditLog,
  device,
  deviceAlertDelivery,
  deviceInstall,
  ledgerParty,
} from "~/server/db/schema";
import { resolveEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";

import {
  apnsJwt,
  fetchApns,
  DEAD_TOKEN_REASONS,
  redactPushToken,
  withTokensScrubbed,
  type ApnsTransport,
  type ApnsCredentials,
} from "./apns";

const resultRecord = z.object({ id: z.string() }).catchall(z.unknown());
const alertPolicy = z.object({
  amountField: z.string().optional(),
  group: z.object({ entity: entitySchema, field: z.string() }).optional(),
});
const policies = z
  .record(z.string(), alertPolicy)
  .parse(backgroundResultAlertPolicies);
type PushPorts = {
  transport?: ApnsTransport;
  credentials?: ApnsCredentials;
  requireEnabled?: boolean;
  expectedRegistration?: string;
};
const claimRow = z.object({
  ageMs: z.number(),
  id: z.uuid(),
  deviceId: z.uuid().transform((id) => parseEntityId("deviceInstall", id)),
  auditId: z.uuid(),
  registration: z.uuid(),
  batchId: z.uuid(),
});

/** Session and current owner must still match the login which registered the credential. */
async function livePushInstall(db: Database, id: DeviceInstallId) {
  const [row] = await getDb(db)
    .select({
      id: deviceInstall.id,
      backgroundAlerts: deviceInstall.backgroundAlerts,
      pushRegistration: deviceInstall.pushRegistration,
      ledgerPartyId: device.ledgerPartyId,
    })
    .from(deviceInstall)
    .innerJoin(device, eq(deviceInstall.deviceId, device.id))
    .where(
      and(
        eq(deviceInstall.id, id),
        notDeleted(deviceInstall),
        notDeleted(device),
      ),
    );
  if (!row || !row.ledgerPartyId) return null;
  const parsed = devicePushRegistration.safeParse(row.pushRegistration);
  if (!parsed.success) return null;
  const registration = parsed.data;
  const [owner] = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, row.ledgerPartyId),
        eq(ledgerParty.userId, userId.parse(registration.userId)),
        notDeleted(ledgerParty),
      ),
    );
  const [login] = await getDb(db)
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.id, registration.sessionId),
        eq(session.userId, registration.userId),
        sql`${session.expiresAt} > now()`,
      ),
    );
  return owner && login ? { row, registration } : null;
}

export async function sendDeviceAlert(
  db: Database,
  id: DeviceInstallId,
  body: KernelJson,
  collapseId: string,
  ports: PushPorts = {},
) {
  const current = await livePushInstall(db, id);
  if (
    !current ||
    (ports.requireEnabled && !current.row.backgroundAlerts) ||
    (current &&
      ports.expectedRegistration !== undefined &&
      current.registration.generation !== ports.expectedRegistration)
  )
    return {
      accepted: false,
      error: "This install has no active notification registration.",
    };
  const { registration } = current;
  const credentials = ports.credentials ?? getApnsCredentials();
  let error: string | null = null;
  let dead = false;
  let accepted = false;
  try {
    if (!credentials) throw new Error("APNs credentials are not configured.");
    const authorization = `bearer ${await apnsJwt(credentials, Math.floor(Date.now() / 1000))}`;
    const outcome = await withTokensScrubbed([registration.token], () =>
      (ports.transport ?? fetchApns)({
        environment: registration.environment,
        pushToken: registration.token,
        headers: {
          authorization,
          "apns-topic":
            APPLE_APP_IDENTITIES[registration.appIdentity].bundleIdentifier,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-collapse-id": collapseId,
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400),
        },
        body: JSON.stringify(body),
      }),
    );
    accepted = outcome.status === 200;
    dead =
      outcome.status === 410 ||
      (outcome.reason !== null && DEAD_TOKEN_REASONS.has(outcome.reason));
    if (!accepted)
      error = `APNs ${outcome.status}: ${outcome.reason ?? "request refused"}`;
  } catch (cause) {
    error = redactPushToken(
      cause instanceof Error ? cause.message : String(cause),
      registration.token,
    );
  }
  if (error) error = redactPushToken(error, registration.token);
  // A late refusal must never retire a rotated token or a different login's registration.
  await getDb(db)
    .update(deviceInstall)
    .set({
      pushLastError: error,
      ...(dead ? { pushRegistration: null, backgroundAlerts: false } : {}),
    })
    .where(
      and(
        eq(deviceInstall.id, current.row.id),
        sql`${deviceInstall.pushRegistration}->>'generation' = ${registration.generation}`,
      ),
    );
  return { accepted, error, registration: registration.generation };
}

async function resultContent(
  db: Database,
  receipts: readonly { entityKind: Entity; entityId: string }[],
) {
  const groups = new Map<
    string,
    {
      entity: Entity;
      id: string;
      title: string;
      detail: string;
      internalId: string;
      imageEntity: Entity;
      created: boolean;
    }
  >();
  for (const receipt of receipts) {
    const scaffold = kernelScaffold(receipt.entityKind);
    if (!scaffold) continue;
    const read = await scaffold.getByIds(db, [receipt.entityId]);
    const parsed = resultRecord.safeParse(read.data[0]);
    if (!parsed.success) continue;
    let record = parsed.data;
    let entity = receipt.entityKind;
    const group = policies[entity]?.group;
    const parentCode = group ? record[group.field] : null;
    if (group && typeof parentCode === "string") {
      const parent = await kernelScaffold(group.entity)?.get(db, [parentCode]);
      const parsedParent = resultRecord.safeParse(parent?.data[0]);
      if (parsedParent.success) {
        record = parsedParent.data;
        entity = group.entity;
      }
    }
    const amountField = policies[entity]?.amountField;
    const amount = amountField ? record[amountField] : null;
    const titleField = entityRoster[entity].titleField;
    const title = String(
      record[titleField] ??
        record.name ??
        record.title ??
        entityRoster[entity].singular,
    ).slice(0, 100);
    const groupKey = `${entity}:${record.id}`;
    groups.set(groupKey, {
      entity,
      id: record.id,
      title,
      detail: typeof amount === "number" ? formatCurrency(amount) : "",
      internalId: receipt.entityId,
      imageEntity: receipt.entityKind,
      created:
        receipt.entityKind === entity || groups.get(groupKey)?.created === true,
    });
  }
  const results = [...groups.values()];
  const first = results[0];
  if (!first) return null;
  let imageUrl: string | undefined;
  try {
    const covers = await resolveEntityDisplayCovers(db, [
      { entityKind: first.imageEntity, entityId: first.internalId },
    ]);
    const image = [...covers.displayCovers.values()][0]?.image;
    if (image) {
      imageUrl = analysisImageUrl(image.url, transformWidth(1024));
      if (imageUrl.length > 768) imageUrl = undefined;
    }
  } catch {
    // SILENT: Image availability never prevents the complete text alert.
  }
  return {
    aps: {
      alert: {
        title:
          results.length === 1
            ? `${first.created ? "Added" : "Added to"} ${entityRoster[first.entity].singular}`
            : `Cubby added ${results.length} results`,
        body: results
          .slice(0, 3)
          .map((r) => [r.title, r.detail].filter(Boolean).join(" · "))
          .join("; ")
          .slice(0, 600),
      },
      sound: "default",
      ...(imageUrl ? { "mutable-content": 1 } : {}),
    },
    ...(results.length === 1
      ? { entity: first.entity, entityId: first.id }
      : {}),
    backgroundResults: true,
    ...(imageUrl ? { imageUrl } : {}),
  };
}

/**
 * Frozen batch membership and a fenced lease survive a crash before or after
 * APNs acceptance. Returns when the next claim or retry falls due, which the
 * delivery offers with the kernel's next deadline.
 */
export async function dispatchBackgroundAlerts(
  db: Database,
  ports: PushPorts = {},
): Promise<Date | null> {
  for (let page = 0; page < 8; page++) {
    const token = crypto.randomUUID();
    const claimed = await withTransactionDatabase(db, async (tx) => {
      const result = await getDb(tx).execute<z.input<typeof claimRow>>(sql`
        WITH candidate AS (
          SELECT di.id FROM "DeviceInstall" di
          JOIN "Device" d ON d.id = di."deviceId" AND ${notDeleted(alias(device, "d"))}
          WHERE ${notDeleted(alias(deviceInstall, "di"))} AND di."backgroundAlerts"
          AND (SELECT a."availableAt" FROM "DeviceAlertDelivery" a
            WHERE a."deviceId" = di.id AND a."acceptedAt" IS NULL
            ORDER BY a."createdAt", a.id LIMIT 1) <= now()
          ORDER BY di.id FOR UPDATE OF di SKIP LOCKED LIMIT 1
        ), first_batch AS (
          SELECT a."batchId", a."createdAt" + interval '2 minutes' AS cutoff FROM "DeviceAlertDelivery" a JOIN candidate c ON c.id = a."deviceId"
          WHERE a."acceptedAt" IS NULL ORDER BY a."createdAt", a.id LIMIT 1
        )
        UPDATE "DeviceAlertDelivery" a SET "batchId" = coalesce((SELECT "batchId" FROM first_batch), ${crypto.randomUUID()}::uuid),
          "claimToken" = ${token}::uuid, "availableAt" = now() + interval '5 minutes'
        FROM candidate c WHERE a."deviceId" = c.id AND a."acceptedAt" IS NULL
          AND ((a."batchId" = (SELECT "batchId" FROM first_batch)) OR ((SELECT "batchId" FROM first_batch) IS NULL AND a."batchId" IS NULL AND a."createdAt" <= (SELECT cutoff FROM first_batch)))
          AND NOT EXISTS (SELECT 1 FROM "DeviceAlertDelivery" busy WHERE busy."deviceId" = c.id AND busy."claimToken" IS NOT NULL AND busy."availableAt" > now() AND busy."acceptedAt" IS NULL)
        RETURNING a.id, a."deviceId", a."auditId", a."batchId", a.registration,
          (1000 * extract(epoch from now() - a."createdAt"))::float8 AS "ageMs"`);
      return z.array(claimRow).parse(result.rows);
    });
    const first = claimed[0];
    if (!first) break;
    const current = await livePushInstall(db, first.deviceId);
    const receipts = await getDb(db)
      .select({ entityKind: auditLog.entityKind, entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        inArray(
          auditLog.id,
          claimed.map((row) => row.auditId),
        ),
      );
    const content = current
      ? await resultContent(
          db,
          receipts.map((r) => ({
            ...r,
            entityKind: entitySchema.parse(r.entityKind),
          })),
        )
      : null;
    const outcome = content
      ? await sendDeviceAlert(db, first.deviceId, content, first.batchId, {
          ...ports,
          requireEnabled: true,
          expectedRegistration: first.registration,
        })
      : { accepted: true, error: null };
    await getDb(db)
      .update(deviceAlertDelivery)
      .set({
        claimToken: null,
        lastError: outcome.error,
        availableAt:
          (first.ageMs >= 10 * 60_000 ? quietHoursEnd() : null) ??
          new Date(
            Date.now() +
              Math.min(10 * 60_000, Math.max(60_000, first.ageMs)) *
                (0.75 + Math.random() / 2),
          ),
        ...(outcome.accepted ? { acceptedAt: new Date() } : {}),
      })
      .where(
        and(
          inArray(
            deviceAlertDelivery.id,
            claimed.map((r) => r.id),
          ),
          eq(deviceAlertDelivery.claimToken, token),
        ),
      );
  }
  // An unbatched arrival cannot advance a frozen batch's retry or claim deadline.
  const next = await getDb(db)
    .select({
      at: sql<Date | null>`min((SELECT a."availableAt" FROM "DeviceAlertDelivery" a
        WHERE a."deviceId" = ${outer(deviceInstall.id)} AND a."acceptedAt" IS NULL
        ORDER BY a."createdAt", a.id LIMIT 1))`.mapWith(
        deviceAlertDelivery.availableAt,
      ),
    })
    .from(deviceInstall)
    .where(
      and(eq(deviceInstall.backgroundAlerts, true), notDeleted(deviceInstall)),
    );
  return next[0]?.at ?? null;
}
