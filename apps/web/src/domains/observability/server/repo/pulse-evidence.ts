import { emailProvider } from "@cubby/schemas/email-fields";
import { entityRefKey } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type {
  LedgerPartyId,
  LedgerPartyShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import { nutrientKey } from "@cubby/schemas/nutrition";
import { householdPulseData } from "@cubby/schemas/observability";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { aiCostEvidenceSchema } from "@cubby/schemas/values/ai/pricing";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import { and, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { purchaseAssociatedEmailsSql } from "~/domains/email/server/repo/email-sql";
import type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  reportRows,
  reportRow,
} from "~/domains/observability/server/repo/query";
import { readPhotoRunProgress } from "~/domains/photo-import/server/repo/run/lifecycle";
import { runStalledSql } from "~/domains/run/server/repo/run-rollup";
import { parkedMailDiscoveryPredicate } from "~/domains/run/server/repo/work-attention";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import { shipmentDisplayName } from "~/domains/shipment/labels";
import {
  etaCandidateSchema,
  resolveDeliveryEstimate,
  shipmentEventKindPrecedenceSql,
  shipmentObservationDaySql,
  shipmentObservationEtaCandidatesSql,
  shipmentObservationEtaDaySql,
} from "~/domains/shipment/server/repo/delivery-state";
import { shipmentSellerIdSql } from "~/domains/shipment/server/repo/shipment-vendor";
import { readCronGate } from "~/domains/work/server/repo/read-cron-gate";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { ledgerParty } from "~/server/db/schema";
import {
  type EntityDisplayImageRef,
  resolveEntityDisplayCovers,
} from "~/server/entity-kernel/repo/entity-display-image";
import {
  isAlertForMember,
  resolveAlertOwners,
} from "~/server/generic/push/repo/alert-ownership";

const shape = householdPulseData.shape;
const stamp = z.iso.datetime().nullable();
const facts = z.object({
  gmail: stamp,
  shop: stamp,
  bank: stamp,
  paidAiWeekCents: z.int(),
  activeRuns: z.int(),
  stalledRuns: z.int(),
  runsByHour: z.array(z.int()).length(24),
  pausedWorkCount: z.int(),
  photo: z.string().nullable(),
});

async function blockedProviderCount(nowMs: number): Promise<number | null> {
  try {
    const gate = await readCronGate();
    return (
      gate?.gates.filter(
        (entry) =>
          entry.status !== "open" &&
          entry.blockedUntilMs !== null &&
          entry.blockedUntilMs > nowMs,
      ).length ?? null
    );
  } catch {
    return null;
  }
}

export async function pulseFacts(
  db: Database,
  member: LedgerPartyId | null,
  user: UserId,
  now: Date,
) {
  const billing = aiCostEvidenceSchema.shape.billingReason.enum;
  const memberRun = sql`("ledgerPartyId" IS NULL OR "ledgerPartyId"=${member}::uuid)`;
  const until = sql`${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'`;
  const [row, blockedProviders] = await Promise.all([
    reportRow(
      db,
      facts,
      // A running Run is stalled on its own heartbeat; no Ask holds it.
      sql`WITH runs AS (
      SELECT ${runStalledSql({ now })} AS stalled
      FROM "Run"
      WHERE ${notDeleted("Run")} AND "retiredAt" IS NULL AND status=${runStatus.enum.running} AND ${memberRun}
      ), hourly AS (
        SELECT floor(extract(epoch FROM ((${until}) - "createdAt")) / 3600)::int AS age, count(*)::int AS volume
        FROM "Run" r WHERE ${notDeleted("r")} AND "retiredAt" IS NULL AND ${memberRun}
          AND "createdAt" > (${until}) - interval '24 hours' AND "createdAt" <= (${until})
        GROUP BY 1
      )
      SELECT (SELECT json_agg(coalesce(volume,0) ORDER BY age DESC)
        FROM generate_series(0,23) AS slots(age) LEFT JOIN hourly USING(age)) AS "runsByHour",
        (SELECT ${isoTimestampSql(sql`max("lastPolledAt")`)} FROM "MailboxCursor" WHERE provider=${emailProvider.enum.gmail} AND "ledgerPartyId"=${member}::uuid) AS gmail,
      (SELECT ${isoTimestampSql(sql`max("completedAt") AT TIME ZONE 'UTC'`)} FROM "ShopSyncWindowReceipt" WHERE "ledgerPartyId"=${member}::uuid) AS shop,
      (SELECT ${isoTimestampSql(sql`max("completedAt")`)} FROM "TransactionImport" i WHERE ${notDeleted("i")}) AS bank,
      (SELECT round(100*coalesce(sum("chargedCost"::numeric),0))::float8 FROM "AiUsage"
       WHERE "createdAt">=${now.toISOString()}::timestamp-interval '7 days' AND "createdAt"<=${now.toISOString()}::timestamp
       AND coalesce("costEvidence"->>'billingReason','') NOT IN (${billing.subscriber_credit},${billing.plan},${billing.included},${billing.cache},${billing.local})) AS "paidAiWeekCents",
      (SELECT count(*)::int FROM runs) AS "activeRuns",(SELECT count(*)::int FROM runs WHERE stalled) AS "stalledRuns",
      (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
        AND r.status IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline})
        AND ${workRunVisibleTo(sql`r`, user)}
        AND NOT coalesce(${parkedMailDiscoveryPredicate({ purpose: sql`r.purpose`, status: sql`r.status`, failureCode: sql`r."failureCode"` })}, false)) AS "pausedWorkCount",
      (SELECT shortcode FROM "Run" r WHERE ${notDeleted("r")} AND purpose=${runPurpose.enum.photo_inventory} AND "retiredAt" IS NULL AND ${memberRun} ORDER BY "updatedAt" DESC,shortcode LIMIT 1) AS photo`,
    ),
    blockedProviderCount(now.getTime()),
  ]);

  // Run waitingUntil is written before scheduling succeeds. This read has no
  // confirmation from the queue or account alarm for those proposed wakes.
  return {
    ...row,
    blockedProviderCount: blockedProviders,
    retryingCount: null,
  };
}
export function readVitals(db: Database, now: Date) {
  const day = sql`${householdLocalDate(now)}::date`;
  return reportRow(
    db,
    shape.vitals,
    sql`SELECT
    (SELECT ${day}-max((l."lastBulkInventory" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) FROM "Location" l
      WHERE ${notDeleted("l")} AND (l.name ILIKE '%pantry%' OR EXISTS (SELECT FROM unnest(l.aliases) a WHERE a ILIKE '%pantry%'))) AS "pantryRecountAgeDays",
    (SELECT count(*)::int FROM "Recipe" r WHERE ${notDeleted("r")} AND EXISTS (
      SELECT FROM unnest(${textArrayParam(nutrientKey.options)}) AS expected(nutrient)
      WHERE r.totals->'nutrition'->expected.nutrient->>'status' IS DISTINCT FROM ${"complete"})) AS "recipesMissingNutritionCount",
    (SELECT ${day}-max("observedOn") FROM "GardenEntry" g WHERE ${notDeleted("g")} AND "observedOn"<=${day}) AS "gardenLogAgeDays",
    (SELECT count(*)::int FROM "Task" t JOIN "Project" p ON p.id=t."projectId" AND ${notDeleted("p")}
      WHERE ${notDeleted("t")} AND p.name ILIKE '%maintenance%' AND t.status<>${taskStatusSchema.enum.done} AND t."dueDate"<${day}) AS "overdueMaintenanceTasksCount",
    greatest((SELECT max(i.coverage->>'to') FROM "TransactionImport" i WHERE ${notDeleted("i")} AND i."completedAt" IS NOT NULL),
    (SELECT max(r."statementDate")::text FROM "SourceTransactionRecord" r JOIN "TransactionImport" i ON i.id=r."batchId" AND ${notDeleted("i")}
      WHERE ${notDeleted("r")} AND i."completedAt" IS NOT NULL)) AS "moneyImportedThroughDate"`,
  );
}

const event = shipmentEventKind.enum;
const arrivalRow = shape.arriving.element
  .omit({
    vendorName: true,
    itemSummary: true,
    etaWindow: true,
    etaWindowStart: true,
    etaWindowEnd: true,
    etaFrom: true,
    etaBounds: true,
    latestLocation: true,
    delayReason: true,
    deliveredAt: true,
    mine: true,
    imageUrl: true,
    imageIsBrandMark: true,
    carrierImageUrl: true,
    items: true,
  })
  .extend({
    shipmentId: z.string(),
    carrierId: z.string().nullable(),
    resolvedSellerId: z.string().nullable(),
    sellerName: z.string().nullable(),
    shipmentName: z.string().nullable(),
    purchaseDisplayLabel: z.string().nullable(),
    fallbackItemName: z.string().nullable(),
    fallbackItemCount: z.int().nonnegative(),
    latestLocationRaw: z.string().nullable(),
    latestRawStatus: z.string().nullable(),
    deliveredAt: z.iso.datetime().nullable(),
    etaCandidates: z.array(etaCandidateSchema).nullable().optional(),
    boxItems: shape.arriving.element.shape.items.nullable(),
  });
/** How many of a box's items the Pulse names. */
const BOX_ITEMS_SHOWN = 4;

const recipientListFormat = new Intl.ListFormat("en", {
  style: "long",
  type: "conjunction",
});

function opaqueHouseholdDeliveryId(shipmentId: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(`household:${shipmentId}`)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `household-${hash.toString(16)}`;
}

function summarizeItems(
  topItem: string | null,
  itemCount: number,
): string | null {
  const lead = topItem?.trim();
  if (lead) {
    return itemCount > 1 ? `${lead} + ${itemCount - 1} more` : lead;
  }
  return null;
}

function compactLocation(raw: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/,\s*(?:United States|USA|US)$/iu, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 60) : null;
}

function extractDelayReason(
  delayed: boolean,
  status: string,
  rawStatus: string | null,
): string | null {
  if (!delayed) return null;
  const text = rawStatus?.trim() ?? "";
  if (/weather|storm|snow|flood/iu.test(text)) return "Weather delay";
  if (
    status === event.delivery_attempt ||
    /attempt|unable to deliver/iu.test(text)
  )
    return "Delivery attempt";
  if (/customs|clearance/iu.test(text)) return "Customs delay";
  if (/address|incorrect/iu.test(text)) return "Address issue";
  if (/mechanical|train|flight|operational|late/iu.test(text))
    return "Transit delay";
  return null;
}

function resolveArrivalCovers(
  covers: Awaited<ReturnType<typeof resolveEntityDisplayCovers>> | null,
  shipmentId: string,
  resolvedSellerId: string | null,
  carrierId: string | null,
) {
  const rawCover = covers?.displayCovers.get(
    entityRefKey("shipment", shipmentId),
  )?.image;
  const sellerCover = resolvedSellerId
    ? covers?.displayCovers.get(entityRefKey("vendor", resolvedSellerId))?.image
    : null;
  const carrierCover = carrierId
    ? covers?.displayCovers.get(entityRefKey("vendor", carrierId))?.image
    : null;
  const coverIsCarrierOnly =
    rawCover?.id != null &&
    carrierCover?.id != null &&
    rawCover.id === carrierCover.id;
  const preferredCover =
    rawCover && !coverIsCarrierOnly
      ? rawCover
      : (sellerCover ?? rawCover ?? null);
  const imageIsBrandMark =
    preferredCover === sellerCover
      ? true
      : preferredCover?.sourceClass === "brand-mark";
  return {
    imageUrl:
      preferredCover?.representations?.preferred ?? preferredCover?.url ?? null,
    imageIsBrandMark,
    carrierImageUrl:
      carrierCover?.representations?.preferred ?? carrierCover?.url ?? null,
  };
}

function resolveArrivalItemSummary(
  items: NonNullable<z.infer<typeof arrivalRow>["boxItems"]>,
  itemCount: number,
  fallbackItemName: string | null,
  fallbackItemCount: number,
  sellerName: string | null,
  purchaseDisplayLabel: string | null,
  vendorName: string,
): string | null {
  const cleanFallbackItem =
    fallbackItemName &&
    fallbackItemName.trim().toLowerCase() !==
      (sellerName?.trim().toLowerCase() ?? "")
      ? fallbackItemName.trim()
      : null;
  const cleanLabel =
    purchaseDisplayLabel?.trim() &&
    purchaseDisplayLabel.trim().toLowerCase() !==
      vendorName.trim().toLowerCase()
      ? purchaseDisplayLabel.trim()
      : null;
  return (
    summarizeItems(items[0]?.name ?? null, itemCount) ??
    summarizeItems(cleanFallbackItem, fallbackItemCount) ??
    cleanLabel
  );
}

export async function readArrivals(
  db: Database,
  member: Pick<CurrentParty, "id" | "shortcode"> | null,
  now: Date,
) {
  const todayStr = householdLocalDate(now);
  const today = sql`${todayStr}::date`;
  const rows = await reportRows(
    db,
    arrivalRow,
    // Tracking is aggregated once across live observations, joined to live
    // Shipments, and narrowed to the 50 arrivals kept before probing
    // Email, ShopOrder, line items, labels, and convergence.
    sql`WITH obs AS (
      SELECT e."shipmentId",
        (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,e."isTerminal" DESC,e.clock DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS status,
        (array_agg(coalesce(e.day,(e."lastSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) ORDER BY e.day DESC NULLS LAST,e."isTerminal" DESC,e.clock DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS "statusDay",
        (array_agg(e."rawStatus" ORDER BY e.day DESC NULLS LAST,e."isTerminal" DESC,e.clock DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS "latestRawStatus",
        (array_agg(nullif(btrim(e.location),'') ORDER BY e.day DESC NULLS LAST,e."isTerminal" DESC,e.clock DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE AND nullif(btrim(e.location),'') IS NOT NULL))[1] AS "latestLocationRaw",
        (array_agg(e."deliveredIso" ORDER BY e.day DESC NULLS LAST,e."isTerminal" DESC,e.clock DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS "deliveredAt",
        ${shipmentObservationEtaDaySql} AS eta,
        ${shipmentObservationEtaCandidatesSql} AS "etaCandidates",
        bool_or(e.forecast IS NOT TRUE AND e."isTerminal") AS terminal
      FROM (
        SELECT o."shipmentId",o.id,o."firstSeenAt",o."lastSeenAt",o.event->>'kind' AS kind,
          o.event->>'kind' IN (${event.delivered},${event.cancelled},${event.returned}) AS "isTerminal",
          c.source->>'kind' = ${"carrier_api"} AS carrier,
          o.event->'estimateBounds' AS bounds,
          o.event->>'rawStatus' AS "rawStatus",
          o.event->>'location' AS location,
          o.event->'time'->>'kind' AS "timeKind",
          o.event->'time'->>'value' AS "timeValue",
          o.event->>'timeBasis'=${shipmentTimeBasis.enum.estimate} AS forecast,
          CASE
            WHEN o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN (((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
            ELSE ${shipmentObservationDaySql}
          END AS day,
          CASE
            WHEN o.event->'time'->>'kind' = ${"instant"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamptz"}) THEN (o.event->'time'->>'value')::timestamptz
            WHEN o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN ((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz
            WHEN o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp AT TIME ZONE ${HOUSEHOLD_TIMEZONE}
          END AS clock,
          CASE
            WHEN o.event->>'kind' = ${event.delivered} AND o.event->'time'->>'kind' = ${"instant"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamptz"}) THEN ${isoTimestampSql(sql`(o.event->'time'->>'value')::timestamptz AT TIME ZONE 'UTC'`)}
            WHEN o.event->>'kind' = ${event.delivered} AND o.event->'time'->>'kind' = ${"local"} AND nullif(btrim(o.event->'time'->>'timezone'), '') IS NOT NULL AND pg_input_is_valid((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'), ${"timestamptz"}) THEN ${isoTimestampSql(sql`((o.event->'time'->>'value') || ' ' || btrim(o.event->'time'->>'timezone'))::timestamptz AT TIME ZONE 'UTC'`)}
            WHEN o.event->>'kind' = ${event.delivered} AND o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN ${isoTimestampSql(sql`((o.event->'time'->>'value')::timestamp AT TIME ZONE ${HOUSEHOLD_TIMEZONE}) AT TIME ZONE 'UTC'`)}
          END AS "deliveredIso"
        FROM "ShipmentObservation" o
        LEFT JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
          AND o.event->>'timeBasis' = ${shipmentTimeBasis.enum.estimate}
        WHERE o."supersededById" IS NULL) e
      GROUP BY e."shipmentId"),
    arriving AS (
    SELECT "Shipment".id,"Shipment".shortcode,"Shipment".name,"Shipment"."trackingNumber","Shipment"."purchaseId","Shipment"."carrierId",
      (${shipmentSellerIdSql})::uuid AS "resolvedSellerId",
      t.status,t."statusDay",t."latestRawStatus",t."latestLocationRaw",t."deliveredAt",t.eta,t."etaCandidates",t.terminal,
      coalesce(t.status=${event.out_for_delivery} AND t."statusDay">=${today}-2,false) AS "outForDelivery"
    FROM obs t
    JOIN "Shipment" ON "Shipment".id=t."shipmentId"
    WHERE ${notDeleted("Shipment")} AND "Shipment".purpose NOT IN (${shipmentPurpose.enum.outgoing},${shipmentPurpose.enum.return})
      AND ((NOT t.terminal
        AND ((t.status IN (${event.vendor_shipped},${event.carrier_possession},${event.in_transit},${event.out_for_delivery},${event.label_created},${event.delivery_attempt},${event.delayed}) AND t."statusDay">=${today}-30)
          OR (t.eta IS NOT NULL AND t.eta>=${today}-3)))
        -- Delivered since yesterday stays on the Pulse so the box can be received.
        OR (t.status=${event.delivered} AND t."statusDay">=${today}-1))
    ORDER BY "outForDelivery" DESC,(t.status=${event.delivered}) DESC,t.eta NULLS LAST,t."statusDay" DESC NULLS LAST,"Shipment".shortcode
    LIMIT 50)
    SELECT a.id::text AS "shipmentId",carrier.id::text AS "carrierId",a."resolvedSellerId"::text AS "resolvedSellerId",
      a.shortcode AS "shipmentShortcode",p.shortcode AS "purchaseShortcode",
      coalesce(v.name,rv.name) AS "sellerName",a.name AS "shipmentName",
      p."displayLabel" AS "purchaseDisplayLabel",
      carrier.name AS carrier,a."trackingNumber" AS "trackingNumber",coalesce(a.status,${event.unknown}) AS status,a."statusDay"::text AS "statusDay",a."outForDelivery",
      coalesce(a.status IN (${event.delayed},${event.delivery_attempt}),false) AS delayed,
      a."latestLocationRaw",a."latestRawStatus",a."deliveredAt",a.eta::text AS "etaDate",
      a."etaCandidates",
      coalesce(box."itemCount",0)::int AS "itemCount",box.items AS "boxItems",coalesce(box.receivable,'[]'::jsonb) AS receivable,
      buy.top AS "fallbackItemName",coalesce(buy.count,0)::int AS "fallbackItemCount",
      jsonb_build_object('hasEmail',coalesce(src.mail,false) OR EXISTS(SELECT FROM (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member?.id ?? null}::uuid),
        'hasShop',coalesce(src.shop,false) OR EXISTS(SELECT FROM "ShopOrder" so WHERE so."linkedPurchaseId"=p.id AND so."ledgerPartyId"=${member?.id ?? null}::uuid AND so.source<>${shopOrderSource.enum.shipment} AND ${notDeleted("so")}),
        'hasCharge',EXISTS(SELECT FROM "FinancialTransactionAllocation" fa JOIN "FinancialTransaction" f ON f.id=fa."transactionId" AND ${notDeleted("f")} WHERE fa."purchaseId"=p.id AND ${notDeleted("fa")}),
        'delivered',coalesce(a.status=${event.delivered},false)) AS convergence
    FROM arriving a
    LEFT JOIN LATERAL (
      SELECT
        bool_or(c."emailId" IS NOT NULL AND mail."ledgerPartyId"=${member?.id ?? null}::uuid) AS mail,
        bool_or(c."shopOrderId" IS NOT NULL AND so."ledgerPartyId"=${member?.id ?? null}::uuid) AS shop
      FROM "ShipmentObservation" o
      JOIN "ShipmentSourceCapture" c ON c.id=o."sourceCaptureId"
      LEFT JOIN "Email" mail ON mail.id=c."emailId" AND ${notDeleted("mail")}
      LEFT JOIN "ShopOrder" so ON so.id=c."shopOrderId" AND ${notDeleted("so")}
      WHERE o."shipmentId"=a.id AND o."supersededById" IS NULL
    ) src ON true
    LEFT JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS "itemCount",
        jsonb_agg(jsonb_build_object('productShortcode',pr.shortcode,'name',pr.name,'quantity',si.quantity) ORDER BY si."createdAt",si.id) AS items,
        jsonb_agg(jsonb_build_object('expenseShortcode',x.shortcode,'expenseName',x.name,'productShortcode',pr.shortcode,'productName',pr.name) ORDER BY si."createdAt",si.id)
          FILTER (WHERE x.id IS NOT NULL AND pr."stockTracked" AND NOT EXISTS (
            SELECT FROM "InventoryEntry" ie WHERE ie."sourceExpenseId"=x.id AND ${notDeleted("ie")})) AS receivable
      FROM "ShipmentItem" si JOIN "Product" pr ON pr.id=si."productId" AND ${notDeleted("pr")}
      LEFT JOIN "Expense" x ON x.id=si."expenseId" AND ${notDeleted("x")}
      WHERE si."shipmentId"=a.id
    ) box ON true
    LEFT JOIN LATERAL (
      -- Split-shipment guard: only fall back to Purchase expenses when this is the sole live incoming Shipment on its Purchase.
      SELECT count(*)::int AS count,
        (array_agg(coalesce(pr.name,e.name) ORDER BY (pr.id IS NOT NULL) DESC,e."costMinor" DESC NULLS LAST,e.id))[1] AS top
      FROM "Expense" e
      LEFT JOIN "Product" pr ON pr.id=e."productId" AND ${notDeleted("pr")}
      WHERE e."purchaseId"=p.id AND ${notDeleted("e")}
        AND coalesce(e."lineKind",${expenseLineKindSchema.enum.principal}) = ${expenseLineKindSchema.enum.principal}
        AND NOT EXISTS (
          SELECT 1 FROM "Shipment" s2
          WHERE s2."purchaseId"=p.id AND s2.id<>a.id AND ${notDeleted("s2")}
            AND s2.purpose NOT IN (${shipmentPurpose.enum.outgoing},${shipmentPurpose.enum.return})
        )
    ) buy ON true
    LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN "Vendor" rv ON rv.id=a."resolvedSellerId" AND ${notDeleted("rv")}
    LEFT JOIN "Vendor" carrier ON carrier.id=a."carrierId" AND ${notDeleted("carrier")}
    ORDER BY a."outForDelivery" DESC,a.eta NULLS LAST,a."statusDay" DESC NULLS LAST,a.shortcode`,
  );

  const ownersByKey = await resolveAlertOwners(
    db,
    rows.map((row) => ({ entityKind: "shipment", entityId: row.shipmentId })),
  );

  const coverRefs: EntityDisplayImageRef[] = rows.map((row) => ({
    entityKind: "shipment" as const,
    entityId: row.shipmentId,
  }));
  const seenVendorIds = new Set<string>();
  for (const row of rows) {
    for (const vendorId of [row.resolvedSellerId, row.carrierId]) {
      if (vendorId && !seenVendorIds.has(vendorId)) {
        seenVendorIds.add(vendorId);
        coverRefs.push({
          entityKind: "vendor" as const,
          entityId: vendorId,
        });
      }
    }
  }
  const covers = coverRefs.length
    ? await resolveEntityDisplayCovers(db, coverRefs)
    : null;

  const otherDeliveredOwnerCodes = new Set<LedgerPartyShortcode>();
  const rowOwners = rows.map((row) => {
    const owners = ownersByKey.get(entityRefKey("shipment", row.shipmentId));
    const mine = member ? isAlertForMember(owners, member.shortcode) : true;
    if (
      member &&
      !mine &&
      owners &&
      row.convergence.delivered &&
      row.statusDay === todayStr
    ) {
      for (const code of owners) otherDeliveredOwnerCodes.add(code);
    }
    return { owners, mine };
  });

  const firstNamesByShortcode = new Map<string, string>();
  if (otherDeliveredOwnerCodes.size > 0) {
    const parties = await getDb(db)
      .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
      .from(ledgerParty)
      .where(
        and(
          inArray(ledgerParty.shortcode, [...otherDeliveredOwnerCodes]),
          notDeleted(ledgerParty),
        ),
      );
    for (const party of parties) {
      const first = party.name.trim().split(/\s+/u)[0];
      if (first) firstNamesByShortcode.set(party.shortcode, first);
    }
  }

  const householdDeliveredToday: z.infer<typeof shape.householdDeliveredToday> =
    [];

  const arriving = rows.map(
    (
      {
        shipmentId,
        carrierId,
        resolvedSellerId,
        sellerName,
        shipmentName,
        purchaseDisplayLabel,
        fallbackItemName,
        fallbackItemCount,
        latestLocationRaw,
        latestRawStatus,
        deliveredAt,
        etaCandidates,
        boxItems,
        itemCount,
        ...rest
      },
      index,
    ) => {
      const { owners, mine } = rowOwners[index]!;
      if (
        member &&
        !mine &&
        owners &&
        rest.convergence.delivered &&
        rest.statusDay === todayStr
      ) {
        const names = [
          ...new Set(
            [...owners]
              .map((code) => firstNamesByShortcode.get(code))
              .filter((name): name is string => Boolean(name)),
          ),
        ].sort((a, b) => a.localeCompare(b));
        if (names.length > 0) {
          householdDeliveredToday.push({
            id: opaqueHouseholdDeliveryId(shipmentId),
            recipientFirstName: recipientListFormat.format(names),
            carrier: rest.carrier,
            deliveredAt: deliveredAt ?? null,
            statusDay: todayStr,
          });
        }
      }

      const cover = resolveArrivalCovers(
        covers,
        shipmentId,
        resolvedSellerId,
        carrierId,
      );
      const items = boxItems ?? [];
      const vendorName =
        sellerName?.trim() ||
        shipmentDisplayName({
          name: shipmentName,
          carrierName: rest.carrier,
          trackingNumber: rest.trackingNumber,
        });
      const eta = resolveDeliveryEstimate(
        rest.convergence.delivered ? null : rest.etaDate,
        etaCandidates,
      );
      const itemSummary = resolveArrivalItemSummary(
        items,
        itemCount,
        fallbackItemName,
        fallbackItemCount,
        sellerName,
        purchaseDisplayLabel,
        vendorName,
      );
      return {
        ...rest,
        mine,
        vendorName,
        etaFrom:
          eta.bounds?.from &&
          eta.bounds.until &&
          eta.bounds.from < eta.bounds.until
            ? eta.bounds.from
            : null,
        etaBounds: eta.bounds,
        etaWindow: eta.window,
        etaWindowStart: eta.windowStart,
        etaWindowEnd: eta.windowEnd,
        latestLocation: compactLocation(latestLocationRaw),
        delayReason: extractDelayReason(
          rest.delayed,
          rest.status,
          latestRawStatus,
        ),
        deliveredAt: deliveredAt ?? null,
        itemCount: itemCount > 0 ? itemCount : fallbackItemCount,
        items: items.slice(0, BOX_ITEMS_SHOWN),
        itemSummary,
        ...cover,
      };
    },
  );

  return { arriving, householdDeliveredToday };
}
const photoPhase = {
  waiting_for_upload: ["Waiting for photos", "Uploader"],
  describing: ["Describing photos", "Cubby"],
  needs_attention: ["Photos need attention", "Member"],
  grouping: ["Grouping photos", "Cubby"],
  ready_for_handoff: ["Ready for grouping", "Agent"],
  ready_for_review: ["Ready for review", "Member"],
  completed: ["Completed", "Nobody"],
} as const;
export async function readLatestPhoto(db: Database, shortcode: string | null) {
  if (!shortcode) return null;
  const { lifecycle, run } = await readPhotoRunProgress(db, shortcode);
  const [stateSummary, nextActor] = photoPhase[lifecycle.phase];
  return {
    shortcode,
    label: "Photo inventory",
    updatedAt: run.updatedAt.toISOString(),
    stateSummary,
    nextActor,
  };
}
