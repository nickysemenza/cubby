import { emailProvider } from "@cubby/schemas/email-fields";
import { entityRefKey } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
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
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { purchaseAssociatedEmailsSql } from "~/domains/email/server/repo/email-sql";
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
import { readCronGate } from "~/domains/work/server/repo/read-cron-gate";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  type EntityDisplayImageRef,
  resolveEntityDisplayCovers,
} from "~/server/entity-kernel/repo/entity-display-image";

const shape = householdPulseData.shape;
const stamp = z.iso.datetime().nullable();
const facts = z.object({
  gmail: stamp,
  shop: stamp,
  bank: stamp,
  paidAiWeekCents: z.int(),
  activeRuns: z.int(),
  stalledRuns: z.int(),
  pausedWorkCount: z.int(),
  photo: z.string().nullable(),
});

/** A `timestamp` as ISO text with `Z`; raw driver strings carry no zone. */
const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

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
  const [row, blockedProviders] = await Promise.all([
    reportRow(
      db,
      facts,
      // A running Run is stalled on its own heartbeat; no Ask holds it.
      sql`WITH runs AS (
      SELECT ${runStalledSql({ now, hasStuckAsk: sql<boolean>`false`, hasActiveNonStuckAsk: sql<boolean>`false` })} AS stalled
      FROM "Run"
      WHERE ${notDeleted("Run")} AND "retiredAt" IS NULL AND status=${runStatus.enum.running} AND ${memberRun}
      )
      SELECT (SELECT ${isoText(sql`max("lastPolledAt")`)} FROM "MailboxCursor" WHERE provider=${emailProvider.enum.gmail} AND "ledgerPartyId"=${member}::uuid) AS gmail,
      (SELECT ${isoText(sql`max("completedAt") AT TIME ZONE 'UTC'`)} FROM "ShopSyncWindowReceipt" WHERE "ledgerPartyId"=${member}::uuid) AS shop,
      (SELECT ${isoText(sql`max("completedAt")`)} FROM "TransactionImport" i WHERE ${notDeleted("i")}) AS bank,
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
const lineKind = expenseLineKindSchema.enum;
const arrivalRow = shape.arriving.element
  .omit({
    vendorName: true,
    itemSummary: true,
    etaWindow: true,
    etaFrom: true,
    etaBounds: true,
    imageUrl: true,
    imageIsBrandMark: true,
    carrierImageUrl: true,
    items: true,
  })
  .extend({
    shipmentId: z.string(),
    carrierId: z.string().nullable(),
    sellerName: z.string().nullable(),
    shipmentName: z.string().nullable(),
    topItem: z.string().nullable(),
    purchaseLabel: z.string().nullable(),
    etaCandidates: z.array(etaCandidateSchema).nullable().optional(),
    boxItems: shape.arriving.element.shape.items.nullable(),
    boxItemCount: z.int(),
  });
/** How many of a box's items the Pulse names. */
const BOX_ITEMS_SHOWN = 4;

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
    // Tracking is aggregated once across live observations, joined to live
    // Shipments, and narrowed to the 50 arrivals kept before probing
    // Email, ShopOrder, line items, labels, and convergence.
    sql`WITH obs AS (
      SELECT e."shipmentId",
        (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS status,
        (array_agg(coalesce(e.day,(e."lastSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) ORDER BY e.day DESC NULLS LAST,${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,e."lastSeenAt" DESC,e.id) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS "statusDay",
        ${shipmentObservationEtaDaySql} AS eta,
        ${shipmentObservationEtaCandidatesSql} AS "etaCandidates",
        bool_or(e.forecast IS NOT TRUE AND e.kind IN (${event.delivered},${event.cancelled},${event.returned})) AS terminal
      FROM (
        SELECT o."shipmentId",o.id,o."firstSeenAt",o."lastSeenAt",o.event->>'kind' AS kind,
          c.source->>'kind' = ${"carrier_api"} AS carrier,
          o.event->'estimateBounds' AS bounds,
          o.event->>'rawStatus' AS "rawStatus",
          o.event->'time'->>'kind' AS "timeKind",
          o.event->'time'->>'value' AS "timeValue",
          o.event->>'timeBasis'=${shipmentTimeBasis.enum.estimate} AS forecast,
          ${shipmentObservationDaySql} AS day
        FROM "ShipmentObservation" o
        LEFT JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
          AND o.event->>'timeBasis' = ${shipmentTimeBasis.enum.estimate}
        WHERE o."supersededById" IS NULL) e
      GROUP BY e."shipmentId"),
    arriving AS (
    SELECT s.id,s.shortcode,s.name,s."trackingNumber",s."purchaseId",s."carrierId",
      t.status,t."statusDay",t.eta,t."etaCandidates",t.terminal,
      coalesce(t.status=${event.out_for_delivery} AND t."statusDay">=${today}-2,false) AS "outForDelivery"
    FROM obs t
    JOIN "Shipment" s ON s.id=t."shipmentId"
    WHERE ${notDeleted("s")} AND s.purpose NOT IN (${shipmentPurpose.enum.outgoing},${shipmentPurpose.enum.return})
      AND ((NOT t.terminal
        AND ((t.status IN (${event.vendor_shipped},${event.carrier_possession},${event.in_transit},${event.out_for_delivery},${event.label_created},${event.delivery_attempt},${event.delayed}) AND t."statusDay">=${today}-30)
          OR (t.eta IS NOT NULL AND t.eta>=${today}-3)))
        -- Delivered since yesterday stays on the Pulse so the box can be received.
        OR (t.status=${event.delivered} AND t."statusDay">=${today}-1))
    ORDER BY "outForDelivery" DESC,(t.status=${event.delivered}) DESC,t.eta NULLS LAST,t."statusDay" DESC NULLS LAST,s.shortcode
    LIMIT 50)
    SELECT a.id::text AS "shipmentId",carrier.id::text AS "carrierId",a.shortcode AS "shipmentShortcode",p.shortcode AS "purchaseShortcode",v.name AS "sellerName",a.name AS "shipmentName",
      carrier.name AS carrier,a."trackingNumber" AS "trackingNumber",coalesce(a.status,${event.unknown}) AS status,a."statusDay"::text AS "statusDay",a."outForDelivery",
      coalesce(a.status=${event.delayed},false) AS delayed,a.eta::text AS "etaDate",
      a."etaCandidates",
      coalesce(it."itemCount",0)::int AS "itemCount",it."topItem",p."displayLabel" AS "purchaseLabel",
      coalesce(box."itemCount",0)::int AS "boxItemCount",box.items AS "boxItems",coalesce(box.receivable,'[]'::jsonb) AS receivable,
      jsonb_build_object('hasEmail',coalesce(src.mail,false) OR EXISTS(SELECT FROM (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member}::uuid),
        'hasShop',coalesce(src.shop,false) OR EXISTS(SELECT FROM "ShopOrder" so WHERE so."linkedPurchaseId"=p.id AND so."ledgerPartyId"=${member}::uuid AND so.source<>${shopOrderSource.enum.shipment} AND ${notDeleted("so")}),
        'hasCharge',EXISTS(SELECT FROM "FinancialTransactionAllocation" fa JOIN "FinancialTransaction" f ON f.id=fa."transactionId" AND ${notDeleted("f")} WHERE fa."purchaseId"=p.id AND ${notDeleted("fa")}),
        'delivered',coalesce(a.status=${event.delivered},false)) AS convergence
    FROM arriving a
    LEFT JOIN LATERAL (
      SELECT
        bool_or(c."emailId" IS NOT NULL AND mail."ledgerPartyId"=${member}::uuid) AS mail,
        bool_or(c."shopOrderId" IS NOT NULL AND so."ledgerPartyId"=${member}::uuid) AS shop
      FROM "ShipmentObservation" o
      JOIN "ShipmentSourceCapture" c ON c.id=o."sourceCaptureId"
      LEFT JOIN "Email" mail ON mail.id=c."emailId" AND ${notDeleted("mail")}
      LEFT JOIN "ShopOrder" so ON so.id=c."shopOrderId" AND ${notDeleted("so")}
      WHERE o."shipmentId"=a.id AND o."supersededById" IS NULL
    ) src ON true
    LEFT JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS "itemCount",
        (array_agg(coalesce(nullif(btrim(pr.name),''),nullif(btrim(e.name),'')) ORDER BY e."costMinor" DESC NULLS LAST,e.id))[1] AS "topItem"
      FROM "Expense" e LEFT JOIN "Product" pr ON pr.id=e."productId" AND ${notDeleted("pr")}
      WHERE e."purchaseId"=p.id AND ${notDeleted("e")} AND e."lineKind" IN (${lineKind.principal},${lineKind.unclassified})
    ) it ON true
    -- A box's own items (ShipmentItem) beat the whole Purchase: a split order shows each box's share.
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS "itemCount",
        (jsonb_agg(jsonb_build_object('productShortcode',pr.shortcode,'name',pr.name,'quantity',si.quantity) ORDER BY si."createdAt",si.id)
          FILTER (WHERE pr.id IS NOT NULL)) AS items,
        jsonb_agg(jsonb_build_object('expenseShortcode',x.shortcode,'expenseName',x.name,'productShortcode',pr.shortcode,'productName',pr.name) ORDER BY si."createdAt",si.id)
          FILTER (WHERE x.id IS NOT NULL AND pr."stockTracked" AND NOT EXISTS (
            SELECT FROM "InventoryEntry" ie WHERE ie."sourceExpenseId"=x.id AND ${notDeleted("ie")})) AS receivable
      FROM "ShipmentItem" si JOIN "Product" pr ON pr.id=si."productId" AND ${notDeleted("pr")}
      LEFT JOIN "Expense" x ON x.id=si."expenseId" AND ${notDeleted("x")}
      WHERE si."shipmentId"=a.id
    ) box ON true
    LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")} LEFT JOIN "Vendor" carrier ON carrier.id=a."carrierId" AND ${notDeleted("carrier")}
    ORDER BY a."outForDelivery" DESC,a.eta NULLS LAST,a."statusDay" DESC NULLS LAST,a.shortcode`,
  );
  const coverRefs: EntityDisplayImageRef[] = rows.map((row) => ({
    entityKind: "shipment" as const,
    entityId: row.shipmentId,
  }));
  const seenCarrierIds = new Set<string>();
  for (const row of rows) {
    if (row.carrierId && !seenCarrierIds.has(row.carrierId)) {
      seenCarrierIds.add(row.carrierId);
      coverRefs.push({
        entityKind: "vendor" as const,
        entityId: row.carrierId,
      });
    }
  }
  const covers = coverRefs.length
    ? await resolveEntityDisplayCovers(db, coverRefs)
    : null;
  return rows.map(
    ({
      shipmentId,
      carrierId,
      sellerName,
      shipmentName,
      topItem,
      purchaseLabel,
      etaCandidates,
      boxItems,
      boxItemCount,
      ...rest
    }) => {
      const cover = covers?.displayCovers.get(
        entityRefKey("shipment", shipmentId),
      )?.image;
      const carrierCover = carrierId
        ? covers?.displayCovers.get(entityRefKey("vendor", carrierId))?.image
        : null;
      const items = boxItems ?? [];
      // A box with known contents names its own items; otherwise the order's lead line.
      const itemCount = boxItemCount > 0 ? boxItemCount : rest.itemCount;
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
      return {
        ...rest,
        vendorName,
        etaFrom:
          eta.bounds?.from &&
          eta.bounds.until &&
          eta.bounds.from < eta.bounds.until
            ? eta.bounds.from
            : null,
        etaBounds: eta.bounds,
        etaWindow: eta.window,
        itemCount,
        items: items.slice(0, BOX_ITEMS_SHOWN),
        itemSummary: summarizeItems(
          items[0]?.name ?? topItem,
          itemCount,
          purchaseLabel,
          vendorName,
        ),
        imageUrl: cover?.representations?.preferred ?? cover?.url ?? null,
        imageIsBrandMark: cover?.sourceClass === "brand-mark",
        carrierImageUrl:
          carrierCover?.representations?.preferred ?? carrierCover?.url ?? null,
      };
    },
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
