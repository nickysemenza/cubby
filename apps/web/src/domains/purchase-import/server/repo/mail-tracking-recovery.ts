import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { retainedMailClassificationWait } from "@cubby/schemas/mailbox-research";
import type { RecoverMailTrackingInput } from "@cubby/schemas/maintenance";
import type { RecordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { resolveCarrierName } from "~/domains/shipment/server/repo/carrier-evidence";
import {
  carrierFamilyName,
  carrierFromNumber,
  normalizeTrackingNumber,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { CARRIER_FIELD } from "~/domains/shipment/server/repo/packet-gaps";
import { shopShipmentLineItems } from "~/domains/shop/server/policy/shipments";
import {
  attachShopParcelItems,
  previewShopParcelItems,
} from "~/domains/shop/server/repo/shop-parcel-items";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { email, shipment } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { requestDerivedRefresh } from "~/server/generic/derived/repo/write-capture";

import { mailReadContent } from "./gmail/read-content";
import { retainedClassificationRoster } from "./gmail/retained-classification-admission";
import { releaseNonPendingMailAttempts } from "./mail-attempts";
import { readEmailMailKeys } from "./mail-rule-evidence";
import { applyRecognizedCarriers } from "./recognized-carriers";

const QUOTE_PROOF_EXCEPTION =
  "Isolated classification exception: A quote could not be verified against this Email.";

/** The whole matching backlog beside a `LIMIT`ed page, in the page's statement. */
const backlogTotal = sql<number>`(count(*) OVER ())::int`;

/** Settle-or-skip pages are re-read each call, so `remaining` is the backlog after it. */
export const step = (matched: number, applied: number, total: number) => ({
  matched,
  applied,
  remaining: Math.max(total - applied, 0),
});

/**
 * An `unrelated` Email no Run holds belongs `completed`. Reconciliation owns
 * that transition (`reconcile-email.ts`), so each one reconciles rather than
 * having its status written here.
 */
export async function drainUnrelatedPending(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const stuck = and(
    notDeleted(email),
    eq(email.classification, "unrelated"),
    eq(email.status, "pending"),
    isNull(email.runId),
  );
  const rows = await getDb(db)
    .select({ id: email.id, total: backlogTotal })
    .from(email)
    .where(stuck)
    .orderBy(email.id)
    .limit(input.batchSize);
  const total = rows[0]?.total ?? 0;
  if (input.dryRun) return step(rows.length, 0, total);
  // Reconciliation owns each Email's transition (ADR 0036), so this stays one
  // `reconcileEmail` per Email; everything around it is one statement.
  let applied = 0;
  for (const row of rows) {
    const result = await reconcileEmail(db, row.id);
    if (result?.kind === "reconciled" && result.status === "completed")
      applied += 1;
  }
  return step(rows.length, applied, total);
}

/**
 * The one carrier family every carrier name a Shipment's current observations
 * state canonicalizes to, by Shipment; a Shipment whose names disagree or
 * name no known family is left out.
 */
async function observedCarrierFamilies(
  db: Database,
  shipmentIds: readonly string[],
) {
  const families = new Map<string, string>();
  if (!shipmentIds.length) return families;
  const rows = z
    .array(z.object({ shipmentId: z.string(), names: z.array(z.string()) }))
    .parse(
      await getDb(db).execute(
        sql`SELECT o."shipmentId"::text AS "shipmentId", array_agg(DISTINCT o.event->>'carrierName') AS names
        FROM "ShipmentObservation" o
        WHERE o."shipmentId" = ANY(${uuidArrayParam(shipmentIds)}) AND o."supersededById" IS NULL
          AND nullif(trim(o.event->>'carrierName'), '') IS NOT NULL
        GROUP BY o."shipmentId"`,
        "objects",
      ),
    );
  for (const row of rows) {
    const named = new Set(row.names.map(carrierFamilyName));
    const [family, ...others] = named;
    if (family && !others.length) families.set(row.shipmentId, family);
  }
  return families;
}

/**
 * A Shipment without a carrier takes the Vendor of the carrier its tracking
 * number's format proves, else of the one carrier family all its current
 * observations name. A member's carrier decision (set or cleared) wins.
 */
export async function recognizeShipmentCarriers(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const open = and(
    notDeleted(shipment),
    isNull(shipment.carrierId),
    sql`${shipment.trackingNumber} IS NOT NULL`,
    sql`NOT EXISTS (SELECT 1 FROM "Decision" d WHERE d.channel = ${"assignment"}
      AND d.subject = 'shipment:' || ${shipment.id}::text AND d.slot = ${CARRIER_FIELD})`,
  );
  const rows = await getDb(db)
    .select({ id: shipment.id, trackingNumber: shipment.trackingNumber })
    .from(shipment)
    .where(open)
    .orderBy(shipment.id);
  const vendors = new Map<
    string,
    Awaited<ReturnType<typeof resolveCarrierName>>
  >();
  const missingVendors = new Set<string>();
  const recognized: {
    id: typeof shipment.$inferSelect.id;
    carrierId: NonNullable<typeof shipment.$inferSelect.carrierId>;
  }[] = [];
  const formats = new Map(
    rows.map((row) => [
      row.id,
      row.trackingNumber
        ? carrierFromNumber(normalizeTrackingNumber(row.trackingNumber))
        : null,
    ]),
  );
  const observed = await observedCarrierFamilies(
    db,
    rows.flatMap((row) => (formats.get(row.id) ? [] : [row.id])),
  );
  for (const row of rows) {
    const family = formats.get(row.id) ?? observed.get(row.id);
    if (!family) continue;
    if (!vendors.has(family))
      vendors.set(family, await resolveCarrierName(db, family));
    const carrier = vendors.get(family);
    if (!carrier) {
      missingVendors.add(family);
      continue;
    }
    recognized.push({ id: row.id, carrierId: carrier.id });
  }
  const page = recognized.slice(0, input.batchSize);
  // One money-locked set write for the page (`updateShipmentWhere`'s system
  // path per Shipment cost ~9 statements each).
  const applied = input.dryRun ? 0 : await applyRecognizedCarriers(db, page);
  return {
    ...step(page.length, applied, recognized.length),
    missingVendors: [...missingVendors].sort(),
  };
}

/**
 * Recent `unsettled` Emails return to discovery with a fresh admission budget:
 * the faults that stranded them (transient coordinator ends, proof failures)
 * are fixed, so the same evidence deserves another import.
 */
export async function requeueRecentUnsettled(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  if (input.requeueDays === 0) return step(0, 0, 0);
  const recent = and(
    notDeleted(email),
    eq(email.status, "unsettled"),
    sql`${email.receivedAt} >= now() - make_interval(days => ${input.requeueDays})`,
    // A Run still working the Email keeps it.
    sql`NOT EXISTS (SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
      AND holder.status IN (${"running"}, ${"paused"}, ${"paused_auth"}, ${"paused_offline"})
      AND ${notDeleted("holder")})`,
  );
  const rows = await getDb(db)
    .select({ id: email.id, total: backlogTotal })
    .from(email)
    .where(recent)
    .orderBy(email.id)
    .limit(input.batchSize);
  const total = rows[0]?.total ?? 0;
  if (input.dryRun || !rows.length) return step(rows.length, 0, total);
  const released = await getDb(db)
    .update(email)
    .set({
      runId: null,
      status: "pending",
      importAttempts: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        recent,
        sql`${email.id} = ANY(${uuidArrayParam(rows.map((row) => row.id))})`,
      ),
    )
    .returning({
      id: email.id,
      ledgerPartyId: email.ledgerPartyId,
      messageId: email.messageId,
      checksum: email.checksum,
    });
  if (released.length) {
    await releaseNonPendingMailAttempts(db, released);
    await recordChange(db, { kind: "source", categories: ["email"] });
  }
  for (const row of released) await reconcileEmail(db, row.id);
  return step(rows.length, released.length, total);
}

export async function countProofRetryEligible(db: Database) {
  const { rows } = await getDb(db).execute<{ total: number }>(sql`
    SELECT count(*)::int AS total FROM (${retainedClassificationRoster()}) roster
    WHERE roster.classification = ${"uncertain"}
      AND roster."classificationReason" IN (${retainedMailClassificationWait.invalid_evidence}, ${QUOTE_PROOF_EXCEPTION})
  `);
  return rows[0]?.total ?? 0;
}

const shopParcelRow = z.object({
  sourceCode: z.string(),
  total: z.number(),
  shipmentCode: z.string(),
  trackingNumber: z.string(),
  purchaseId: z.string().nullable(),
  rawPayload: z.unknown(),
});

/**
 * Shipments a Shop order reported with no ShipmentItem yet take the parcel
 * lines Shop lists for their tracking number (`attachShopParcelItems`), matched
 * to the linked Purchase's lines or by Shopify variant.
 */
export async function backfillShopParcelItems(
  db: Database,
  actor: ActorContext,
  input: RecoverMailTrackingInput,
) {
  const rows = z.array(shopParcelRow).parse(
    await getDb(db).execute(
      sql`SELECT page."shipmentCode",page."trackingNumber",page."purchaseId",page.total,so.shortcode AS "sourceCode",so."rawPayload" FROM (
        SELECT candidates.*, (count(*) over ())::int AS total FROM (
          SELECT DISTINCT ON (s.shortcode) s.shortcode AS "shipmentCode", s."trackingNumber",
            s."purchaseId"::text AS "purchaseId", so.id AS source
          FROM "Shipment" s
          JOIN "ShipmentObservation" o ON o."shipmentId" = s.id AND o."supersededById" IS NULL
          JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
          JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
          WHERE ${notDeleted("s")} AND s."trackingNumber" IS NOT NULL
            AND (so."linkedPurchaseId" IS NULL OR so."linkedPurchaseId" = s."purchaseId")
            AND s.shortcode > ${input.afterShopShipment ?? ""}
            AND NOT EXISTS (SELECT FROM "ShipmentItem" i WHERE i."shipmentId" = s.id)
          ORDER BY s.shortcode, so."lastSyncedAt" DESC, so.id
        ) candidates ORDER BY "shipmentCode" LIMIT ${input.batchSize}
      ) page JOIN "ShopOrder" so ON so.id=page.source ORDER BY page."shipmentCode"`,
      "objects",
    ),
  );
  const parcels = rows.flatMap((row) => {
    const record = z
      .record(z.string(), z.json())
      .safeParse(row.rawPayload).data;
    if (!record) return [];
    const key = trackingIdentityNumber(row.trackingNumber);
    const items = [...shopShipmentLineItems(record)].find(
      ([tracking]) => trackingIdentityNumber(tracking) === key,
    )?.[1];
    return items?.length ? [{ ...row, items }] : [];
  });
  const remaining = Math.max(0, (rows[0]?.total ?? 0) - rows.length);
  const nextAfterShipment = remaining
    ? parseShortcodeFor("shipment", rows.at(-1)!.shipmentCode)
    : null;
  const result = {
    matched: parcels.length,
    applied: 0,
    remaining,
    nextAfterShipment,
  };
  const preview = {
    eligible: 0,
    protected: 0,
    repeatedProduct: 0,
    ambiguous: 0,
    unresolved: 0,
    quantityConflict: 0,
  };
  let applied = 0;
  for (const parcel of parcels) {
    const candidate = {
      shipmentCode: parcel.shipmentCode,
      purchaseId: parcel.purchaseId
        ? parseEntityId("purchase", parcel.purchaseId)
        : null,
      items: parcel.items,
    };
    if (input.dryRun) preview[await previewShopParcelItems(db, candidate)]++;
    else if (
      (await attachShopParcelItems(db, candidate, actor, parcel.sourceCode)) > 0
    )
      applied++;
  }
  if (input.dryRun) return { ...result, preview };
  if (applied)
    await recordChange(db, { kind: "source", categories: ["shipment"] });
  return { ...result, applied };
}

/**
 * Shipments whose event summary or quality snapshot is missing or older than
 * their latest observation or edit are queued for the same targeted refresh a
 * write requests.
 */
export async function refreshStaleShipmentSnapshots(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const stale = sql`${notDeleted("s")} AND (
    r."eventSummaryComputedAt" IS NULL OR q."computedAt" IS NULL
    OR r."eventSummaryComputedAt" < greatest(s."updatedAt", seen.at)
    OR q."computedAt" < greatest(s."updatedAt", seen.at))`;
  const from = sql`FROM "Shipment" s
    LEFT JOIN "ShipmentReadSnapshot" r ON r."entityId" = s.id
    LEFT JOIN "QualitySnapshot" q ON q."entityId" = s.id
    LEFT JOIN LATERAL (SELECT max(o."lastSeenAt") AS at FROM "ShipmentObservation" o WHERE o."shipmentId" = s.id) seen ON true`;
  const [{ total } = { total: 0 }] = z
    .array(z.object({ total: z.number() }))
    .parse(
      await getDb(db).execute(
        sql`SELECT count(*)::int AS total ${from} WHERE ${stale}`,
        "objects",
      ),
    );
  const ids = z
    .array(z.object({ id: z.string() }))
    .parse(
      await getDb(db).execute(
        sql`SELECT s.id::text AS id ${from} WHERE ${stale} ORDER BY s.id LIMIT ${input.batchSize}`,
        "objects",
      ),
    )
    .map((row) => row.id);
  if (input.dryRun || !ids.length) return step(ids.length, 0, total);
  await requestDerivedRefresh(db, { table: "Shipment", ids });
  return step(ids.length, ids.length, total);
}

/** Carrier-direct feed senders: USPS Informed Delivery and tracking, UPS, FedEx, DHL. */
const CARRIER_FEED_SENDER =
  "^uspsinformeddelivery@usps\\.gov$|@([a-z0-9-]+\\.)*(informeddelivery\\.usps\\.com|tracking\\.usps\\.com|ups\\.com|fedex\\.com|dhl\\.com)$";

const DEFAULT_FEED_DAYS = 14;

const CARRIER_FEED_REASON = "A carrier feed lists the household's packages.";

/**
 * Recent carrier-feed Emails the feed rules still owe evidence: ones holding
 * no structured signals (digests an earlier rule closed `unrelated` or that
 * sat `pending` before the feed parser read them), and ones whose packages
 * were recorded before but fell short: never released `related` by this
 * recovery at their checksum, or a forecast parcel whose Shipment holds no
 * estimate. The recovery's own write clears each condition, so a page never
 * returns an Email it settled.
 */
export async function carrierFeedEmailPage(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const days = input.requeueDays > 0 ? input.requeueDays : DEFAULT_FEED_DAYS;
  const parcels = sql`jsonb_array_elements(
    CASE WHEN jsonb_typeof(${email.structuredSignals}->'parcels') = 'array'
      THEN ${email.structuredSignals}->'parcels' ELSE '[]'::jsonb END
  )`;
  const owed = sql`(
    ${email.structuredSignals} IS NULL
    OR (
      ${email.structuredSignals}->>'carrierFeed' IS NOT NULL
      AND coalesce((${email.structuredSignals}->>'letterOnly')::boolean, false) = false
      AND EXISTS (
        SELECT 1 FROM "ShipmentSourceCapture" capture
        WHERE capture."emailId" = ${email.id}
      )
      AND (
        (${email.classification} IS DISTINCT FROM ${"related"}
          AND NOT EXISTS (
            SELECT 1 FROM "EmailClassificationObservation" released
            WHERE released."emailId" = ${email.id}
              AND released.checksum = ${email.checksum}
              AND released.stage = ${"rule"}
              AND released.reason = ${CARRIER_FEED_REASON}
          ))
        -- A forecast the feed rule keeps (not delivered, on or after the
        -- notice's day) on a recorded parcel no Shipment holds an estimate for.
        OR EXISTS (
          SELECT 1 FROM ${parcels} parcel(entry)
          WHERE parcel.entry->>'expectedArrivalUntil' >= ((${email.receivedAt} AT TIME ZONE 'UTC') AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date::text
            AND parcel.entry->>'status' IS DISTINCT FROM ${"delivered"}
            AND EXISTS (
              SELECT 1 FROM "Shipment" s
              WHERE s."trackingNumber" = parcel.entry->>'trackingNumber' AND ${notDeleted("s")}
            )
            AND NOT EXISTS (
              SELECT 1 FROM "Shipment" s
              JOIN "ShipmentObservation" o ON o."shipmentId" = s.id
              WHERE s."trackingNumber" = parcel.entry->>'trackingNumber' AND ${notDeleted("s")}
                AND o.event->>'timeBasis' = ${"estimate"}
            )
        )
      )
    )
  )`;
  const candidate = and(
    notDeleted(email),
    owed,
    sql`${email.orderMailId} IS NOT NULL`,
    sql`${email.contentClearedAt} IS NULL`,
    sql`${email.receivedAt} >= now() - make_interval(days => ${days})`,
    sql`lower(trim(coalesce(substring(${email.sender} from '<([^>]+)>'), ${email.sender}))) ~ ${CARRIER_FEED_SENDER}`,
  );
  const [{ total } = { total: 0 }] = await getDb(db)
    .select({ total: sql<number>`count(*)::int` })
    .from(email)
    .where(candidate);
  const rows = await getDb(db)
    .select({
      id: email.id,
      shortcode: email.shortcode,
      checksum: email.checksum,
      ledgerPartyId: email.ledgerPartyId,
      orderMailId: email.orderMailId,
      classification: email.classification,
    })
    .from(email)
    .where(candidate)
    .orderBy(email.id)
    .limit(input.batchSize);
  return { total, rows };
}

export type CarrierFeedEmail = Awaited<
  ReturnType<typeof carrierFeedEmailPage>
>["rows"][number];

/**
 * The retained original of a carrier-feed Email as the notice rules read it,
 * storing its structured signals on the way; null once its content is gone.
 */
export async function readCarrierFeedMail(db: Database, row: CarrierFeedEmail) {
  if (!row.orderMailId) return null;
  const [mail] = await readRetainedMail(db, {
    ledgerPartyIds: [row.ledgerPartyId],
    orderMailIds: [row.orderMailId],
  });
  if (!mail) return null;
  await readEmailMailKeys(db, mail);
  const content = mailReadContent(mail.content, {});
  return {
    sender: mail.sender,
    subject: mail.subject,
    text: [content.preheader, content.bodyText].filter(Boolean).join("\n"),
    links: content.links.map((link) => link.href),
    notificationDay: mail.receivedAt
      ? householdLocalDate(mail.receivedAt)
      : null,
  };
}

/**
 * Records the parcels a carrier-feed Email lists through evidence intake and
 * returns it to discovery as related mail, which settles it on the carrier
 * rule; the `related` rule classification is an applied observation, so
 * reconciliation keeps it. A letter-only digest keeps its classification.
 */
export async function recordCarrierFeedParcels(
  db: Database,
  actor: ActorContext,
  row: CarrierFeedEmail,
  packets: RecordShipmentEvidenceInput["shipments"],
) {
  if (!packets.length) return 0;
  const recorded = await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", row.shortcode),
        checksum: row.checksum,
      },
      purchaseId: null,
      shipments: packets,
    },
    actor,
  );
  // Classification is observation-backed: the applied rule observation is
  // what reconciliation reads, so the release survives it.
  const released = await updateEmailStateWhere(
    db,
    {
      classification: "related",
      classificationStage: "rule",
      classificationReason: CARRIER_FEED_REASON,
      status: "pending",
      runId: null,
      importAttempts: null,
      updatedAt: new Date(),
    },
    and(
      eq(email.id, row.id),
      sql`NOT EXISTS (SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
        AND holder.status IN (${"running"}, ${"paused"}, ${"paused_auth"}, ${"paused_offline"})
        AND ${notDeleted("holder")})`,
    ),
  );
  if (released.length)
    await recordChange(db, { kind: "source", categories: ["email"] });
  return recorded.shipmentIds.length;
}
