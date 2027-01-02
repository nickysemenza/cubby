import { devicePushRegistration } from "@cubby/schemas/device-fields";
import { entityRefKey, entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  backgroundResultAlertPolicies,
  entityRoster,
} from "@cubby/schemas/entity-roster";
import type { ProvenanceJson as KernelJson } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
  type DeviceInstallId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { shipmentTimeBasis } from "@cubby/schemas/shipment-evidence";
import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import { analysisImageUrl, transformWidth } from "~/lib/image-url";
import { formatCurrency } from "~/lib/number-format";
import { getApnsCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { session } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import {
  auditLog,
  device,
  deviceAlertDelivery,
  deviceInstall,
  ledgerParty,
} from "~/server/db/schema";
import {
  isRepairQuestion,
  needsYouQuestion,
} from "~/server/db/tables/needs-you";
import {
  loadQuestionHooks,
  loadRunPhraseHooks,
} from "~/server/entity-kernel/plugins";
import { resolveEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import {
  DAILY_QUESTIONS_KEY_PREFIX,
  RUN_QUESTIONS_KEY_PREFIX,
  runLineageSql,
  SIGN_IN_KEY_PREFIX,
  SHIPMENT_MILESTONE_KEY_PREFIX,
  shipmentMilestoneKind,
} from "~/server/generic/push/repo/admission";
import { createLogger } from "~/server/observability/log";

import { isAlertForMember, resolveAlertOwners } from "./alert-ownership";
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
const recordTitle = (entity: Entity, record: z.output<typeof resultRecord>) =>
  String(
    record[entityRoster[entity].titleField] ??
      record.name ??
      record.title ??
      entityRoster[entity].singular,
  ).slice(0, 100);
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
/** Maximum delivery attempts before an alert batch is dead-lettered so later alerts proceed. */
export const MAX_ALERT_ATTEMPTS = 10;

const claimRow = z.object({
  ageMs: z.number(),
  id: z.uuid(),
  deviceId: z.uuid().transform((id) => parseEntityId("deviceInstall", id)),
  auditId: z.uuid(),
  registration: z.uuid(),
  batchId: z.uuid(),
  creationKey: z.string(),
  attempts: z.number().int(),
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
    .select({ shortcode: ledgerParty.shortcode })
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
  return owner && login
    ? {
        row,
        registration,
        ledgerPartyId: row.ledgerPartyId,
        member: parseShortcodeFor("ledgerParty", owner.shortcode),
      }
    : null;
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
    (ports.expectedRegistration !== undefined &&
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
    error = cause instanceof Error ? cause.message : String(cause);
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

const log = createLogger("push.delivery");

const subtitleLineageRow = z.object({
  id: z.string(),
  purpose: z.string(),
  input: z.unknown(),
  progress: z.unknown(),
  vendorId: z.string().nullable(),
  parentRunId: z.string().nullable(),
  predecessorRunId: z.string().nullable(),
});

/**
 * Load every contributing receipt's Run and its ancestry over `parentRunId` and
 * `predecessorRunId`, then derive one honest push subtitle.
 */
async function resolveResultSubtitle(
  db: Database,
  contributingRunIds: readonly (string | null)[],
): Promise<string | undefined> {
  const distinctIds = [...new Set(contributingRunIds)].filter(
    (id): id is string => id !== null,
  );
  if (!distinctIds.length || contributingRunIds.includes(null))
    return undefined;
  // includes-deleted: Run ancestry retains attribution after retirement.
  const lineage = await getDb(db).execute<
    z.input<typeof subtitleLineageRow>
  >(sql`
    ${runLineageSql(sql`
      SELECT u.r::text AS "rootKey", u.r AS "runId"
      FROM unnest(${uuidArrayParam(distinctIds)}) AS u(r)
    `)}
    SELECT DISTINCT l.id::text AS id, r.purpose, r.input, r.progress, r."vendorId"::text AS "vendorId",
      l."parentRunId"::text AS "parentRunId",
      l."predecessorRunId"::text AS "predecessorRunId"
    FROM lineage l
    JOIN "Run" r ON r.id = l.id`);
  const rows = z.array(subtitleLineageRow).parse(lineage.rows);
  const { derivePushSubtitle } = await loadRunPhraseHooks();
  return derivePushSubtitle(contributingRunIds, rows);
}

/**
 * One digest of the batch's receipts routed to `member` (either owned by
 * `member` or shared/unknown); receipts belonging to other members are filtered
 * out before grouping and are never counted or named. Null when none is left to
 * tell.
 */
async function resultContent(
  db: Database,
  batch: readonly {
    entityKind: Entity;
    entityId: string;
    runId: string | null;
  }[],
  member: LedgerPartyShortcode,
) {
  const owners = await resolveAlertOwners(db, batch);
  const receipts = batch.filter((receipt) =>
    isAlertForMember(
      owners.get(entityRefKey(receipt.entityKind, receipt.entityId)),
      member,
    ),
  );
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
      runIds: Set<string | null>;
    }
  >();
  for (const receipt of receipts) {
    const scaffold = await loadKernelScaffold(receipt.entityKind);
    if (!scaffold) continue;
    const read = await scaffold.getByIds(db, [receipt.entityId]);
    const parsed = resultRecord.safeParse(read.data[0]);
    if (!parsed.success) continue;
    let record = parsed.data;
    let entity = receipt.entityKind;
    const group = policies[entity]?.group;
    const parentCode = group ? record[group.field] : null;
    if (group && typeof parentCode === "string") {
      const parent = await (
        await loadKernelScaffold(group.entity)
      )?.get(db, [parentCode]);
      const parsedParent = resultRecord.safeParse(parent?.data[0]);
      if (parsedParent.success) {
        record = parsedParent.data;
        entity = group.entity;
      }
    }
    const amountField = policies[entity]?.amountField;
    const amount = amountField ? record[amountField] : null;
    const title = recordTitle(entity, record);
    const groupKey = `${entity}:${record.id}`;
    const existingGroup = groups.get(groupKey);
    const runIds = existingGroup?.runIds ?? new Set<string | null>();
    runIds.add(receipt.runId);
    groups.set(groupKey, {
      entity,
      id: record.id,
      title,
      detail: typeof amount === "number" ? formatCurrency(amount) : "",
      internalId: receipt.entityId,
      imageEntity: receipt.entityKind,
      created: receipt.entityKind === entity || existingGroup?.created === true,
      runIds,
    });
  }
  const results = [...groups.values()];
  const first = results[0];
  if (!first) return null;
  const subtitle = await resolveResultSubtitle(
    db,
    results.flatMap((group) => [...group.runIds]),
  ).catch((error: unknown) => {
    log.warn("Push source lookup failed; sending without it", { error });
    return undefined;
  });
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
        ...(subtitle ? { subtitle } : {}),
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

const milestoneRow = z.object({
  shortcode: z.string(),
  seller: z.string().nullable(),
  carrier: z.string().nullable(),
  topItem: z.string().nullable(),
  itemCount: z.number(),
  purchaseLabel: z.string().nullable(),
  eta: z.object({ kind: z.string(), value: z.string() }).nullable(),
  receivable: z.number(),
});

/** The notification category whose action opens a delivered Shipment to receive it. */
const SHIPMENT_RECEIVE_CATEGORY = "SHIPMENT_DELIVERED_RECEIVE";

const MILESTONE_TITLE = {
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  delayed: "Delayed",
} as const;

const recipientListFormat = new Intl.ListFormat("en", {
  style: "long",
  type: "conjunction",
});

/**
 * What a member hears when someone else's package lands: whose it is and nothing
 * about it. It omits `backgroundResults`, whose tap opens the list of handled work when no
 * entity is named; without it the app acts on nothing, so a tap only opens the app.
 */
async function othersDeliveredContent(
  db: Database,
  parties: ReadonlySet<LedgerPartyShortcode>,
) {
  const buyers = await getDb(db)
    .select({ name: ledgerParty.name })
    .from(ledgerParty)
    .where(
      and(
        inArray(ledgerParty.shortcode, [...parties]),
        notDeleted(ledgerParty),
      ),
    );
  const firstNames = [
    ...new Set(
      buyers.flatMap((buyer) => {
        const firstName = buyer.name.trim().split(/\s+/u)[0];
        return firstName ? [firstName] : [];
      }),
    ),
  ].sort((a, b) => a.localeCompare(b));
  if (firstNames.length === 0) return null;
  return {
    aps: {
      alert: {
        title: MILESTONE_TITLE.delivered,
        body: `A package for ${recipientListFormat.format(firstNames)} was delivered`,
      },
      sound: "default",
    },
  };
}

/**
 * One Shipment milestone's alert for `member`: what the box holds, an ETA for a delay, and, once
 * delivered with stock-tracked lines not yet on a shelf, the Receive into Inventory category whose
 * action opens the Shipment. Every milestone of one Shipment collapses onto the same notification.
 * Someone else's Shipment tells only that it was delivered, under the batch's opaque collapse id.
 * Null means there is nothing to tell (the Shipment is gone, or its milestone is someone
 * else's); the delivery is then settled without a push.
 */
async function shipmentMilestoneContent(
  db: Database,
  creationKey: string,
  member: LedgerPartyShortcode,
) {
  const [shipmentId, rawKind] = creationKey
    .slice(SHIPMENT_MILESTONE_KEY_PREFIX.length)
    .split(":");
  const kind = shipmentMilestoneKind.safeParse(rawKind);
  const id = z.uuid().safeParse(shipmentId);
  if (!kind.success || !id.success) return null;
  const result = await getDb(db).execute<z.input<typeof milestoneRow>>(sql`
    SELECT s.shortcode, coalesce(v.name, s.name) AS seller, carrier.name AS carrier,
      CASE WHEN box.count > 0 THEN box.top ELSE buy.top END AS "topItem",
      coalesce(nullif(box.count, 0), buy.count, 0)::int AS "itemCount",
      p."displayLabel" AS "purchaseLabel", box.receivable::int AS receivable,
      (SELECT o.event->'time' FROM "ShipmentObservation" o
        WHERE o."shipmentId" = s.id AND o."supersededById" IS NULL AND o.event->>'timeBasis' = ${shipmentTimeBasis.enum.estimate}
          AND o.event->>'kind' = ${shipmentMilestoneKind.enum.delivered}
          AND o.event->'time'->>'value' IS NOT NULL
        ORDER BY o."lastSeenAt" DESC, o.id LIMIT 1) AS eta
    FROM "Shipment" s
    LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Vendor" v ON v.id = p."vendorId" LEFT JOIN "Vendor" carrier ON carrier.id = s."carrierId"
    CROSS JOIN LATERAL (
      SELECT count(*) AS count, (array_agg(pr.name ORDER BY si."createdAt", si.id))[1] AS top,
        count(*) FILTER (WHERE x.id IS NOT NULL AND pr."stockTracked" AND NOT EXISTS (
          SELECT FROM "InventoryEntry" ie WHERE ie."sourceExpenseId" = x.id AND ${notDeleted("ie")})) AS receivable
      FROM "ShipmentItem" si JOIN "Product" pr ON pr.id = si."productId" AND ${notDeleted("pr")}
      LEFT JOIN "Expense" x ON x.id = si."expenseId" AND ${notDeleted("x")}
      WHERE si."shipmentId" = s.id
    ) box
    LEFT JOIN LATERAL (
      SELECT count(*) AS count, (array_agg(e.name ORDER BY e."costMinor" DESC NULLS LAST, e.id))[1] AS top
      FROM "Expense" e WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
    ) buy ON true
    WHERE s.id = ${id.data}::uuid AND ${notDeleted("s")}`);
  const [row] = z.array(milestoneRow).parse(result.rows);
  if (!row) return null;
  const owners = (
    await resolveAlertOwners(db, [
      { entityKind: "shipment", entityId: id.data },
    ])
  ).get(entityRefKey("shipment", id.data));
  if (owners && !isAlertForMember(owners, member)) {
    const content =
      kind.data === "delivered"
        ? await othersDeliveredContent(db, owners)
        : null;
    return content && { collapseId: null, content };
  }
  const what =
    row.topItem && row.itemCount > 1
      ? `${row.topItem} + ${row.itemCount - 1} more`
      : (row.topItem ?? row.purchaseLabel ?? "Your package");
  const receive = kind.data === "delivered" && row.receivable > 0;
  const etaDay =
    row.eta?.kind === "instant"
      ? householdLocalDate(new Date(row.eta.value))
      : row.eta?.value.slice(0, 10);
  const detail =
    kind.data === "delayed" && etaDay
      ? `Now expected ${etaDay}`
      : receive
        ? `${countLabel(row.receivable, "item")} to receive into Inventory`
        : row.carrier;
  return {
    collapseId: `shipment-${row.shortcode}`,
    content: {
      aps: {
        alert: {
          title:
            `${MILESTONE_TITLE[kind.data]}${row.seller ? ` · ${row.seller}` : ""}`.slice(
              0,
              100,
            ),
          body: [what, detail].filter(Boolean).join(" — ").slice(0, 600),
        },
        sound: "default",
        "thread-id": `shipment-${row.shortcode}`,
        ...(receive ? { category: SHIPMENT_RECEIVE_CATEGORY } : {}),
      },
      entity: "shipment",
      entityId: row.shortcode,
      backgroundResults: true,
      milestone: kind.data,
      ...(receive ? { receive: true } : {}),
    },
  };
}

/**
 * What repair Runs still ask a member: what one Run asked, or all of it. A tap on a single question
 * opens its Purchase, which shows it. Several open the app, whose first page lists them. Null once
 * each is settled, and in the quiet hours, after which the daily notice tells it.
 */
async function questionContent(
  db: Database,
  creationKey: string,
  memberPartyId: LedgerPartyId,
) {
  if (quietHoursEnd()) return null;
  const questions = await loadQuestionHooks();
  const asked = creationKey.startsWith(RUN_QUESTIONS_KEY_PREFIX)
    ? await questions.readRunAsks(
        db,
        parseEntityId(
          "run",
          creationKey.slice(RUN_QUESTIONS_KEY_PREFIX.length),
        ),
      )
    : null;
  const open = await getDb(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        questions.openNeedsYouInScope({ memberPartyId }),
        isRepairQuestion,
        asked
          ? inArray(
              needsYouQuestion.primaryShortcode,
              asked.map(({ purchaseShortcode }) => purchaseShortcode),
            )
          : undefined,
      ),
    )
    .orderBy(desc(needsYouQuestion.updatedAt));
  const [first] = open;
  if (!first) return null;
  const purchaseIds = [...new Set(open.map((q) => q.primaryEntityId))];
  const multiplePurchases = purchaseIds.length > 1;
  const { data } = (await (
    await loadKernelScaffold("purchase")
  )?.getByIds(db, purchaseIds.slice(0, 3))) ?? { data: [] };
  const titles = z
    .array(resultRecord)
    .parse(data)
    .map((record) => recordTitle("purchase", record));
  return {
    collapseId: "questions",
    content: {
      aps: {
        alert: {
          title: multiplePurchases
            ? `Cubby has questions about ${purchaseIds.length} purchases`
            : "Cubby has a question",
          body: (multiplePurchases
            ? titles.join("; ")
            : [
                titles[0],
                open.length > 1
                  ? `Cubby could not decide ${open.length} things about this purchase`
                  : first.prompt,
              ]
                .filter(Boolean)
                .join(" \u2014 ")
          ).slice(0, 600),
        },
        sound: "default",
      },
      ...(multiplePurchases
        ? {}
        : {
            entity: "purchase",
            entityId: first.primaryShortcode,
            backgroundResults: true,
          }),
    },
  };
}

/** Where a Run ended at a sign-in or bot check. Null once it is over, and in the quiet hours. */
async function signInContent(db: Database, creationKey: string) {
  if (quietHoursEnd()) return null;
  const { readSignInWait } = await loadQuestionHooks();
  const runId = parseEntityId(
    "run",
    creationKey.slice(SIGN_IN_KEY_PREFIX.length),
  );
  const wait = await readSignInWait(db, runId);
  if (!wait) return null;
  const { store } = wait;
  // A member can have several. Only this one holds the page.
  const browser = wait.browser ?? "the browser Cubby uses";
  return {
    collapseId: `sign-in-${runId}`,
    content: {
      aps: {
        alert:
          wait.kind === "captcha"
            ? {
                title: `${store} asks if you are human`,
                body: `Complete the check in ${browser}, and Cubby will continue.`,
              }
            : {
                title: `Sign in to ${store}`,
                body: `Use ${browser}, and Cubby will continue.`,
              },
        sound: "default",
      },
      ...(wait.purchase && {
        entity: "purchase",
        entityId: wait.purchase,
        backgroundResults: true,
      }),
    },
  };
}

type ClaimedAlertRow = z.output<typeof claimRow>;
type LivePushInstall = NonNullable<Awaited<ReturnType<typeof livePushInstall>>>;

async function claimNextAlertBatch(
  db: Database,
  token: string,
): Promise<ClaimedAlertRow[]> {
  return withTransactionDatabase(db, async (tx) => {
    const expiredExhausted = await getDb(tx)
      .update(deviceAlertDelivery)
      .set({
        deadAt: sql`now()`,
        claimToken: null,
        lastError: sql`coalesce(${deviceAlertDelivery.lastError}, ${"Delivery attempt limit reached"})`,
      })
      .where(
        and(
          isNull(deviceAlertDelivery.acceptedAt),
          isNull(deviceAlertDelivery.deadAt),
          gte(deviceAlertDelivery.attempts, MAX_ALERT_ATTEMPTS),
          lte(deviceAlertDelivery.availableAt, sql`now()`),
        ),
      )
      .returning({ id: deviceAlertDelivery.id });
    if (expiredExhausted.length > 0) {
      log.warn("alert_delivery_dead_lettered_expired", {
        count: expiredExhausted.length,
        maxAttempts: MAX_ALERT_ATTEMPTS,
      });
    }
    const result = await getDb(tx).execute<z.input<typeof claimRow>>(sql`
      WITH candidate AS (
        SELECT di.id FROM "DeviceInstall" di
        JOIN "Device" d ON d.id = di."deviceId" AND ${notDeleted(alias(device, "d"))}
        WHERE ${notDeleted(alias(deviceInstall, "di"))} AND di."backgroundAlerts"
        AND (SELECT a."availableAt" FROM "DeviceAlertDelivery" a
          WHERE a."deviceId" = di.id AND a."acceptedAt" IS NULL AND a."deadAt" IS NULL
          ORDER BY a."createdAt", a.id LIMIT 1) <= now()
        ORDER BY di.id FOR UPDATE OF di SKIP LOCKED LIMIT 1
      ), first_batch AS (
        SELECT a."batchId", a.registration, a."createdAt" + interval '2 minutes' AS cutoff FROM "DeviceAlertDelivery" a JOIN candidate c ON c.id = a."deviceId"
        WHERE a."acceptedAt" IS NULL AND a."deadAt" IS NULL ORDER BY a."createdAt", a.id LIMIT 1
      )
      UPDATE "DeviceAlertDelivery" a SET "batchId" = coalesce((SELECT "batchId" FROM first_batch), ${crypto.randomUUID()}::uuid),
        "claimToken" = ${token}::uuid,
        "availableAt" = now() + interval '5 minutes',
        "attempts" = a."attempts" + 1
      FROM candidate c WHERE a."deviceId" = c.id AND a."acceptedAt" IS NULL AND a."deadAt" IS NULL
        AND a."attempts" < ${MAX_ALERT_ATTEMPTS}
        AND ((a."batchId" = (SELECT "batchId" FROM first_batch)) OR ((SELECT "batchId" FROM first_batch) IS NULL AND a."batchId" IS NULL AND a.registration = (SELECT registration FROM first_batch) AND a."createdAt" <= (SELECT cutoff FROM first_batch)))
        AND NOT EXISTS (SELECT 1 FROM "DeviceAlertDelivery" busy WHERE busy."deviceId" = c.id AND busy."claimToken" IS NOT NULL AND busy."availableAt" > now() AND busy."acceptedAt" IS NULL AND busy."deadAt" IS NULL)
      RETURNING a.id, a."deviceId", a."auditId", a."batchId", a.registration, a."creationKey", a."attempts",
        (1000 * extract(epoch from now() - a."createdAt"))::float8 AS "ageMs"`);
    return z.array(claimRow).parse(result.rows);
  });
}

async function resolveClaimedAlertPayload(
  db: Database,
  claimed: readonly ClaimedAlertRow[],
  first: ClaimedAlertRow,
  current: LivePushInstall,
): Promise<{
  content: KernelJson | null;
  collapseId: string;
}> {
  // Milestones and questions are admitted in batches of their own, never with result receipts.
  const key = first.creationKey;
  if (key.startsWith(SHIPMENT_MILESTONE_KEY_PREFIX)) {
    const own = await shipmentMilestoneContent(db, key, current.member);
    return {
      content: own?.content ?? null,
      collapseId: own?.collapseId ?? first.batchId,
    };
  }
  if (
    key.startsWith(RUN_QUESTIONS_KEY_PREFIX) ||
    key.startsWith(DAILY_QUESTIONS_KEY_PREFIX)
  ) {
    const own = await questionContent(db, key, current.ledgerPartyId);
    return {
      content: own?.content ?? null,
      collapseId: own?.collapseId ?? first.batchId,
    };
  }
  if (key.startsWith(SIGN_IN_KEY_PREFIX)) {
    const own = await signInContent(db, key);
    return {
      content: own?.content ?? null,
      collapseId: own?.collapseId ?? first.batchId,
    };
  }
  const receipts = await getDb(db)
    .select({
      entityKind: auditLog.entityKind,
      entityId: auditLog.entityId,
      runId: auditLog.runId,
    })
    .from(auditLog)
    .where(
      inArray(
        auditLog.id,
        claimed.map((row) => row.auditId),
      ),
    )
    .orderBy(auditLog.createdAt, auditLog.id);
  const content = await resultContent(
    db,
    receipts.map((r) => ({
      ...r,
      entityKind: entitySchema.parse(r.entityKind),
    })),
    current.member,
  );
  return { content, collapseId: first.batchId };
}

function nextAlertAvailableAt(ageMs: number): Date {
  const quietEnd = ageMs >= 10 * 60_000 ? quietHoursEnd() : null;
  if (quietEnd) return quietEnd;
  const backoff =
    Math.min(10 * 60_000, Math.max(60_000, ageMs)) * (0.75 + Math.random() / 2);
  return new Date(Date.now() + backoff);
}

async function dispatchOneAlertBatch(
  db: Database,
  ports: PushPorts,
): Promise<boolean> {
  const token = crypto.randomUUID();
  const claimed = await claimNextAlertBatch(db, token);
  const first = claimed[0];
  if (!first) return false;

  let outcome: {
    accepted: boolean;
    error: string | null;
    registration?: string;
  };
  let settled: boolean;
  try {
    const live = await livePushInstall(db, first.deviceId);
    const current =
      live &&
      live.row.backgroundAlerts &&
      live.registration.generation === first.registration
        ? live
        : null;

    const payload = current
      ? await resolveClaimedAlertPayload(db, claimed, first, current)
      : null;
    outcome = payload?.content
      ? await sendDeviceAlert(
          db,
          first.deviceId,
          payload.content,
          payload.collapseId,
          {
            ...ports,
            requireEnabled: true,
            expectedRegistration: first.registration,
          },
        )
      : { accepted: true, error: null, registration: undefined };
    settled = outcome.accepted || outcome.registration === undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("alert_delivery_batch_failed", {
      batchId: first.batchId,
      attempts: first.attempts,
      maxAttempts: MAX_ALERT_ATTEMPTS,
      error: message.slice(0, 500),
    });
    outcome = {
      accepted: false,
      error: message.slice(0, 1000),
      registration: first.registration,
    };
    settled = false;
  }

  const deadLettered = !settled && first.attempts >= MAX_ALERT_ATTEMPTS;
  if (deadLettered) {
    log.error("alert_delivery_dead_lettered", {
      batchId: first.batchId,
      attempts: first.attempts,
      maxAttempts: MAX_ALERT_ATTEMPTS,
      lastError: outcome.error,
    });
  }
  await getDb(db)
    .update(deviceAlertDelivery)
    .set({
      claimToken: null,
      lastError: outcome.error,
      availableAt: nextAlertAvailableAt(first.ageMs),
      ...(settled ? { acceptedAt: new Date() } : {}),
      ...(deadLettered ? { deadAt: new Date() } : {}),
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
  return true;
}

/**
 * Frozen batch membership and a fenced lease survive a crash before or after
 * APNs acceptance. Admission offers every install each record, because the
 * purchaser is often learned after the record is written; whose it is gets
 * decided here, on each attempt, so a retry uses the newest answer over the
 * same batch. `db` must be the strong database. Returns when the next claim or
 * retry falls due, which the delivery offers with the kernel's next deadline.
 */
export async function dispatchBackgroundAlerts(
  db: Database,
  ports: PushPorts = {},
): Promise<Date | null> {
  for (let page = 0; page < 8; page++) {
    const dispatched = await dispatchOneAlertBatch(db, ports);
    if (!dispatched) break;
  }
  // An unbatched arrival cannot advance a frozen batch's retry or claim deadline.
  const next = await getDb(db)
    .select({
      at: sql<Date | null>`min((SELECT a."availableAt" FROM "DeviceAlertDelivery" a
        WHERE a."deviceId" = ${outer(deviceInstall.id)} AND a."acceptedAt" IS NULL AND a."deadAt" IS NULL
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
