import { emailProvider } from "@cubby/schemas/email-fields";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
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
import { aiCostEvidenceSchema } from "@cubby/shared/ai/pricing";
import { HOUSEHOLD_TIMEZONE } from "@cubby/shared/client-constants";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchaseAssociatedEmailsSql } from "~/server/domains/email/repo/email-sql";
import {
  reportRows,
  reportRow,
} from "~/server/domains/observability/repo/query";
import { readPhotoRunProgress } from "~/server/domains/photo-import/repo/run/lifecycle";
import { runStalledSql } from "~/server/domains/run/repo/run-rollup";
import { isoText } from "~/server/kernel/sql-time";

const shape = householdPulseData.shape;
const stamp = z.iso.datetime().nullable();
const facts = z.object({
  gmail: stamp,
  inbound: stamp,
  shop: stamp,
  bank: stamp,
  paidAiWeekCents: z.int(),
  activeRuns: z.int(),
  stalledRuns: z.int(),
  retryingCount: z.int(),
  photo: z.string().nullable(),
});
export async function pulseFacts(
  db: Database,
  member: LedgerPartyId | null,
  now: Date,
) {
  const billing = aiCostEvidenceSchema.shape.billingReason.enum;
  return reportRow(
    db,
    facts,
    sql`WITH runs AS (
    SELECT ${runStalledSql({ now, population: true })} AS stalled FROM "Run" WHERE ${notDeleted("Run")} AND "retiredAt" IS NULL AND status=${runStatus.enum.running}
    AND ("ledgerPartyId" IS NULL OR "ledgerPartyId"=${member}::uuid))
    SELECT (SELECT ${isoText(sql`max("lastPolledAt")`)} FROM "MailboxCursor" WHERE provider=${emailProvider.enum.gmail} AND "ledgerPartyId"=${member}::uuid) AS gmail,
    (SELECT ${isoText(sql`max("createdAt")`)} FROM "Email" e WHERE ${notDeleted("e")} AND provider=${emailProvider.enum.inbound} AND "ledgerPartyId"=${member}::uuid) AS inbound,
    (SELECT ${isoText(sql`max("completedAt") AT TIME ZONE 'UTC'`)} FROM "ShopSyncWindowReceipt" WHERE "ledgerPartyId"=${member}::uuid) AS shop,
    (SELECT ${isoText(sql`max("completedAt")`)} FROM "TransactionImport" i WHERE ${notDeleted("i")}) AS bank,
    (SELECT round(100*coalesce(sum("chargedCost"::numeric),0))::float8 FROM "AiUsage"
     WHERE "createdAt">=${now.toISOString()}::timestamp-interval '7 days' AND "createdAt"<=${now.toISOString()}::timestamp
     AND coalesce("costEvidence"->>'billingReason','') NOT IN (${billing.subscriber_credit},${billing.plan},${billing.included},${billing.cache},${billing.local})) AS "paidAiWeekCents",
    (SELECT count(*)::int FROM runs) AS "activeRuns",(SELECT count(*)::int FROM runs WHERE stalled) AS "stalledRuns",
    (SELECT count(*)::int FROM "Pass" WHERE "doneAt" IS NULL AND "cancelledAt" IS NULL AND "claimToken" IS NULL
      AND ("waitCause" IN (${"pass_retry"},${"attempt_limit_retrying"}) OR ("lastError" IS NOT NULL AND attempts>0 AND attempts<"maxAttempts" AND isfinite("availableAt"))) AND (name IN (${"purchase.discovery"},${"purchase.mailbox-discovery"},${"mail.admission-release"},${"shop.discovery"}) OR EXISTS (
      SELECT FROM "Run" r WHERE r.id::text="Pass".key AND r.purpose IN (${runPurpose.enum.account_sync},${runPurpose.enum.photo_inventory},${runPurpose.enum.mail_import},${runPurpose.enum.file_import}) AND ${notDeleted("r")}))) AS "retryingCount",
    (SELECT shortcode FROM "Run" r WHERE ${notDeleted("r")} AND purpose=${runPurpose.enum.photo_inventory} AND "retiredAt" IS NULL AND ("ledgerPartyId" IS NULL OR "ledgerPartyId"=${member}::uuid) ORDER BY "updatedAt" DESC,shortcode LIMIT 1) AS photo`,
  );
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
export function readArrivals(
  db: Database,
  member: LedgerPartyId | null,
  now: Date,
) {
  const today = sql`${householdLocalDate(now)}::date`;
  return reportRows(
    db,
    shape.arriving.element,
    sql`WITH events AS (
    SELECT o.*,o.event->>'kind' AS kind,o.event->>'timeBasis'=${shipmentTimeBasis.enum.estimate} AS forecast,
      CASE WHEN o.event->'time'->>'kind'=${"instant"} THEN ((o.event->'time'->>'value')::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
      WHEN o.event->'time'->>'kind'=${"date"} THEN (o.event->'time'->>'value')::date END AS day
    FROM "ShipmentObservation" o WHERE o."supersededById" IS NULL),
    tracking AS (SELECT "shipmentId",(array_agg(kind ORDER BY day DESC NULLS LAST,e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast IS NOT TRUE))[1] AS status,
      (array_agg(coalesce(day,(e."lastSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) ORDER BY day DESC NULLS LAST,e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast IS NOT TRUE))[1] AS "statusDay",
      (array_agg(day ORDER BY e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast AND kind=${event.delivered} AND day IS NOT NULL))[1] AS eta,
      bool_or(forecast IS NOT TRUE AND kind IN (${event.delivered},${event.cancelled},${event.returned})) AS terminal,
      bool_or(c."emailId" IS NOT NULL AND mail."ledgerPartyId"=${member}::uuid) AS mail,
      bool_or(c."shopOrderId" IS NOT NULL AND so."ledgerPartyId"=${member}::uuid) AS shop
      FROM events e LEFT JOIN "ShipmentSourceCapture" c ON c.id=e."sourceCaptureId" LEFT JOIN "Email" mail ON mail.id=c."emailId" AND ${notDeleted("mail")}
      LEFT JOIN "ShopOrder" so ON so.id=c."shopOrderId" AND ${notDeleted("so")} GROUP BY "shipmentId")
    SELECT s.shortcode AS "shipmentShortcode",p.shortcode AS "purchaseShortcode",coalesce(v.name,s.name,${"Unknown seller"}) AS "vendorName",
      carrier.name AS carrier,coalesce(t.status,${event.unknown}) AS status,coalesce(t.status=${event.out_for_delivery} AND t."statusDay">=${today}-2,false) AS "outForDelivery",t.eta::text AS "etaDate",
      jsonb_build_object('hasEmail',coalesce(t.mail,false) OR EXISTS(SELECT FROM (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member}::uuid),
        'hasShop',coalesce(t.shop,false) OR EXISTS(SELECT FROM "ShopOrder" so WHERE so."linkedPurchaseId"=p.id AND so."ledgerPartyId"=${member}::uuid AND so.source<>${shopOrderSource.enum.shipment} AND ${notDeleted("so")}),
        'hasCharge',EXISTS(SELECT FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" f ON f.id=a."transactionId" AND ${notDeleted("f")} WHERE a."purchaseId"=p.id AND ${notDeleted("a")}), 'delivered',false) AS convergence
    FROM tracking t JOIN "Shipment" s ON s.id=t."shipmentId" AND ${notDeleted("s")} LEFT JOIN "Purchase" p ON p.id=s."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")} LEFT JOIN "Vendor" carrier ON carrier.id=s."carrierId" AND ${notDeleted("carrier")}
    WHERE NOT t.terminal AND s.purpose<>${shipmentPurpose.enum.outgoing}
      AND ((t.status IN (${event.vendor_shipped},${event.carrier_possession},${event.in_transit},${event.out_for_delivery},${event.label_created},${event.delivery_attempt}) AND t."statusDay">=${today}-30)
        OR (t.eta IS NOT NULL AND t.eta>=${today}-3))
    ORDER BY "outForDelivery" DESC,t.eta NULLS LAST,t."statusDay" DESC NULLS LAST,s.shortcode
    LIMIT 50`,
  );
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
