import { emailProvider } from "@cubby/schemas/email-fields";
import { entityRefKey } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { nutrientKey } from "@cubby/schemas/nutrition";
import { householdPulseData } from "@cubby/schemas/observability";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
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
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import { purchaseAssociatedEmailsSql } from "~/server/domains/email/repo/email-sql";
import {
  reportRows,
  reportRow,
} from "~/server/domains/observability/repo/query";
import { readPhotoRunProgress } from "~/server/domains/photo-import/repo/run/lifecycle";
import {
  hostedRunLive,
  runStalledSql,
} from "~/server/domains/run/repo/run-rollup";
import { resolveEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { askStuckSql } from "~/server/kernel/ask-rejection";
import { isoText } from "~/server/kernel/sql-time";
import { passWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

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
  stalledLiveCandidates: z.array(z.string()),
  retryingCount: z.int(),
  photo: z.string().nullable(),
});
async function readMachineryRetryingState(): Promise<{
  passes: ScheduledPassEntry[];
  runs: ActiveRunSummary[];
}> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return { passes: [], runs: [] };
  try {
    const [passes, runs] = await Promise.all([
      retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
        maxAttempts: 2,
      }),
      retryDoCall<ActiveRunSummary[]>(
        () => stub.listRuns({ includeFinished: false, limit: 200 }),
        {
          maxAttempts: 2,
        },
      ),
    ]);
    return { passes, runs };
  } catch {
    return { passes: [], runs: [] };
  }
}

export async function pulseFacts(
  db: Database,
  member: LedgerPartyId | null,
  now: Date,
) {
  const billing = aiCostEvidenceSchema.shape.billingReason.enum;
  const [row, machinery] = await Promise.all([
    reportRow(
      db,
      facts,
      sql`WITH active_runs AS MATERIALIZED (
      SELECT id, purpose, status, "failureCode", routine, "heartbeatAt", "updatedAt"
      FROM "Run"
      WHERE ${notDeleted("Run")} AND "retiredAt" IS NULL AND status=${runStatus.enum.running}
        AND ("ledgerPartyId" IS NULL OR "ledgerPartyId"=${member}::uuid)
      ),
      run_ask_flags AS MATERIALIZED (
      SELECT s."runId",
        coalesce(bool_or(${askStuckSql(sql`a`)}), false) AS "hasStuckAsk",
        coalesce(bool_or(NOT ${askStuckSql(sql`a`)}), false) AS "hasActiveNonStuckAsk"
      FROM active_runs r
      JOIN "AskScope" s ON s."runId" = r.id AND s."cancelledAt" IS NULL
      JOIN "Ask" a ON a.id = s."askId"
        AND ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
      GROUP BY s."runId"
      ),
      runs AS (
      SELECT "Run".id::text AS id,
        ${runStalledSql({
          now,
          hasStuckAsk: sql<boolean>`coalesce(f."hasStuckAsk", false)`,
          hasActiveNonStuckAsk: sql<boolean>`coalesce(f."hasActiveNonStuckAsk", false)`,
        })} AS stalled,
        coalesce(f."hasStuckAsk", false) AS "stuckAsk"
      FROM active_runs "Run"
      LEFT JOIN run_ask_flags f ON f."runId" = "Run".id
      )
      SELECT (SELECT ${isoText(sql`max("lastPolledAt")`)} FROM "MailboxCursor" WHERE provider=${emailProvider.enum.gmail} AND "ledgerPartyId"=${member}::uuid) AS gmail,
      (SELECT ${isoText(sql`max("createdAt")`)} FROM "Email" e WHERE ${notDeleted("e")} AND provider=${emailProvider.enum.inbound} AND "ledgerPartyId"=${member}::uuid) AS inbound,
      (SELECT ${isoText(sql`max("completedAt") AT TIME ZONE 'UTC'`)} FROM "ShopSyncWindowReceipt" WHERE "ledgerPartyId"=${member}::uuid) AS shop,
      (SELECT ${isoText(sql`max("completedAt")`)} FROM "TransactionImport" i WHERE ${notDeleted("i")}) AS bank,
      (SELECT round(100*coalesce(sum("chargedCost"::numeric),0))::float8 FROM "AiUsage"
       WHERE "createdAt">=${now.toISOString()}::timestamp-interval '7 days' AND "createdAt"<=${now.toISOString()}::timestamp
       AND coalesce("costEvidence"->>'billingReason','') NOT IN (${billing.subscriber_credit},${billing.plan},${billing.included},${billing.cache},${billing.local})) AS "paidAiWeekCents",
      (SELECT count(*)::int FROM runs) AS "activeRuns",(SELECT count(*)::int FROM runs WHERE stalled) AS "stalledRuns",
      (SELECT coalesce(array_agg(id),'{}') FROM runs WHERE stalled AND NOT "stuckAsk") AS "stalledLiveCandidates",
      0::int AS "retryingCount",
      (SELECT shortcode FROM "Run" r WHERE ${notDeleted("r")} AND purpose=${runPurpose.enum.photo_inventory} AND "retiredAt" IS NULL AND ("ledgerPartyId" IS NULL OR "ledgerPartyId"=${member}::uuid) ORDER BY "updatedAt" DESC,shortcode LIMIT 1) AS photo`,
    ),
    readMachineryRetryingState(),
  ]);

  const retryingPasses = machinery.passes.filter(passWork.retrying).length;
  const retryingRunIds = machinery.runs
    .filter(
      (entry) =>
        entry.finishedAt === null &&
        entry.status === "waiting" &&
        !entry.yieldedToDaylight &&
        entry.waitingCause !== kernelWaitCause.enum.quiet_hours &&
        (entry.retryAt !== null ||
          entry.waitingCause === kernelWaitCause.enum.provider_capacity ||
          entry.waitingCause === kernelWaitCause.enum.rate_limit ||
          entry.waitingCause === kernelWaitCause.enum.rate_limited ||
          entry.waitingCause === kernelWaitCause.enum.gate_contention ||
          entry.waitingCause === kernelWaitCause.enum.coordinator_slots_full),
    )
    .map((entry) => entry.runId);
  // A summary the Run's actor never settled outlives the Run it describes.
  const retryingRuns = retryingRunIds.length
    ? (
        await reportRow(
          db,
          z.object({ count: z.int() }),
          sql`SELECT count(*)::int AS count FROM "Run" r
            WHERE r.id = ANY(${textArrayParam(retryingRunIds)}::uuid[])
              AND ${notDeleted("r")} AND r."retiredAt" IS NULL
              AND NOT (r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)}))`,
        )
      ).count
    : 0;

  // Match readRunRollups: an actor that is explicitly waiting or freshly
  // running clears a stale Neon heartbeat unless a stuck Ask holds the Run.
  const liveRuns = new Map(machinery.runs.map((entry) => [entry.runId, entry]));
  const { stalledLiveCandidates, ...rest } = row;
  const clearedStalled = stalledLiveCandidates.filter((id) => {
    const live = liveRuns.get(id);
    return live !== undefined && hostedRunLive(live, now);
  }).length;

  return {
    ...rest,
    stalledRuns: rest.stalledRuns - clearedStalled,
    retryingCount: retryingPasses + retryingRuns,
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
const lineKind = expenseLineKindSchema.enum;
const arrivalRow = shape.arriving.element
  .omit({ itemSummary: true, imageUrl: true })
  .extend({
    shipmentId: z.string(),
    topItem: z.string().nullable(),
    purchaseLabel: z.string().nullable(),
  });

function summarizeItems(
  topItem: string | null,
  itemCount: number,
  purchaseLabel: string | null,
  vendorName: string,
): string | null {
  const lead = topItem?.trim();
  if (lead) {
    return itemCount > 1 ? `${lead} + ${itemCount - 1} more` : lead;
  }
  const label = purchaseLabel?.trim();
  if (label && label.toLowerCase() !== vendorName.trim().toLowerCase()) {
    return label;
  }
  return null;
}

export async function readArrivals(
  db: Database,
  member: LedgerPartyId | null,
  now: Date,
) {
  const today = sql`${householdLocalDate(now)}::date`;
  const rows = await reportRows(
    db,
    arrivalRow,
    // Tracking is aggregated per live Shipment through a LATERAL probe of its
    // own observations, and line items, labels and convergence are read only
    // for the 50 arrivals kept, never for every Expense or observation.
    sql`WITH arriving AS (
    SELECT s.id,s.shortcode,s.name,s."trackingNumber",s."purchaseId",s."carrierId",t.*,
      coalesce(t.status=${event.out_for_delivery} AND t."statusDay">=${today}-2,false) AS "outForDelivery"
    FROM "Shipment" s
    CROSS JOIN LATERAL (
      SELECT (array_agg(kind ORDER BY day DESC NULLS LAST,e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast IS NOT TRUE))[1] AS status,
        (array_agg(coalesce(day,(e."lastSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) ORDER BY day DESC NULLS LAST,e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast IS NOT TRUE))[1] AS "statusDay",
        (array_agg(day ORDER BY e."lastSeenAt" DESC,e.id) FILTER (WHERE forecast AND kind=${event.delivered} AND day IS NOT NULL))[1] AS eta,
        bool_or(forecast IS NOT TRUE AND kind IN (${event.delivered},${event.cancelled},${event.returned})) AS terminal,
        bool_or(c."emailId" IS NOT NULL AND mail."ledgerPartyId"=${member}::uuid) AS mail,
        bool_or(c."shopOrderId" IS NOT NULL AND so."ledgerPartyId"=${member}::uuid) AS shop
      FROM (
        SELECT o.id,o."lastSeenAt",o."sourceCaptureId",o.event->>'kind' AS kind,o.event->>'timeBasis'=${shipmentTimeBasis.enum.estimate} AS forecast,
          CASE WHEN o.event->'time'->>'kind'=${"instant"} THEN ((o.event->'time'->>'value')::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
          WHEN o.event->'time'->>'kind'=${"date"} THEN (o.event->'time'->>'value')::date
          WHEN o.event->'time'->>'kind'=${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp::date END AS day
        FROM "ShipmentObservation" o WHERE o."shipmentId"=s.id AND o."supersededById" IS NULL) e
      LEFT JOIN "ShipmentSourceCapture" c ON c.id=e."sourceCaptureId" LEFT JOIN "Email" mail ON mail.id=c."emailId" AND ${notDeleted("mail")}
      LEFT JOIN "ShopOrder" so ON so.id=c."shopOrderId" AND ${notDeleted("so")}) t
    WHERE ${notDeleted("s")} AND s.purpose<>${shipmentPurpose.enum.outgoing} AND NOT t.terminal
      AND ((t.status IN (${event.vendor_shipped},${event.carrier_possession},${event.in_transit},${event.out_for_delivery},${event.label_created},${event.delivery_attempt}) AND t."statusDay">=${today}-30)
        OR (t.eta IS NOT NULL AND t.eta>=${today}-3))
    ORDER BY "outForDelivery" DESC,t.eta NULLS LAST,t."statusDay" DESC NULLS LAST,s.shortcode
    LIMIT 50)
    SELECT a.id::text AS "shipmentId",a.shortcode AS "shipmentShortcode",p.shortcode AS "purchaseShortcode",coalesce(v.name,a.name,${"Unknown seller"}) AS "vendorName",
      carrier.name AS carrier,a."trackingNumber" AS "trackingNumber",coalesce(a.status,${event.unknown}) AS status,a."statusDay"::text AS "statusDay",a."outForDelivery",a.eta::text AS "etaDate",
      coalesce(it."itemCount",0)::int AS "itemCount",it."topItem",p."displayLabel" AS "purchaseLabel",
      jsonb_build_object('hasEmail',coalesce(a.mail,false) OR EXISTS(SELECT FROM (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member}::uuid),
        'hasShop',coalesce(a.shop,false) OR EXISTS(SELECT FROM "ShopOrder" so WHERE so."linkedPurchaseId"=p.id AND so."ledgerPartyId"=${member}::uuid AND so.source<>${shopOrderSource.enum.shipment} AND ${notDeleted("so")}),
        'hasCharge',EXISTS(SELECT FROM "FinancialTransactionAllocation" fa JOIN "FinancialTransaction" f ON f.id=fa."transactionId" AND ${notDeleted("f")} WHERE fa."purchaseId"=p.id AND ${notDeleted("fa")}), 'delivered',false) AS convergence
    FROM arriving a LEFT JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS "itemCount",
        (array_agg(coalesce(nullif(btrim(pr.name),''),nullif(btrim(e.name),'')) ORDER BY e."costMinor" DESC NULLS LAST,e.id))[1] AS "topItem"
      FROM "Expense" e LEFT JOIN "Product" pr ON pr.id=e."productId" AND ${notDeleted("pr")}
      WHERE e."purchaseId"=p.id AND ${notDeleted("e")} AND e."lineKind" IN (${lineKind.principal},${lineKind.unclassified})
    ) it ON true
    LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")} LEFT JOIN "Vendor" carrier ON carrier.id=a."carrierId" AND ${notDeleted("carrier")}
    ORDER BY a."outForDelivery" DESC,a.eta NULLS LAST,a."statusDay" DESC NULLS LAST,a.shortcode`,
  );
  const covers = rows.length
    ? await resolveEntityDisplayCovers(
        db,
        rows.map((row) => ({
          entityKind: "shipment" as const,
          entityId: row.shipmentId,
        })),
      )
    : null;
  return rows.map(({ shipmentId, topItem, purchaseLabel, ...rest }) => {
    const cover = covers?.displayCovers.get(
      entityRefKey("shipment", shipmentId),
    )?.image;
    return {
      ...rest,
      itemSummary: summarizeItems(
        topItem,
        rest.itemCount,
        purchaseLabel,
        rest.vendorName,
      ),
      imageUrl: cover?.representations?.preferred ?? cover?.url ?? null,
    };
  });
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
