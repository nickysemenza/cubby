import type { CompiledEntityAnalyticsMeasure } from "@cubby/schemas/plot";
import {
  shipmentEventKind,
  shipmentTimeBasis,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { shipmentObservationDaySql } from "~/domains/shipment/server/repo/delivery-state";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  purchase,
  shipment,
  shipmentObservation,
  vendor,
} from "~/server/db/schema";

import type { TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";
import { runEntityPlotSource } from "./entity-measures";
import {
  buildShipmentTimingSeries,
  evaluateShipmentTiming,
  parseTimingMetric,
  UNKNOWN_CARRIER_KEY,
  UNKNOWN_CARRIER_LABEL,
  type EvaluatedShipmentTiming,
} from "./shipment-timing";

/**
 * Load incoming shipments whose actual non-estimate delivery event day falls
 * inside `[dateFrom, dateTo]` in the household timezone, together with their
 * live (non-superseded) observations and linked purchase dates.
 *
 * Uses event dates rather than `createdAt` / `firstSeenAt` so late-imported
 * historical shipments remain in their delivery-date cohort.
 */
export async function queryShipmentTimingFacts(
  db: Database,
  dateFrom: string,
  dateTo: string,
  carrierFilter?: string,
): Promise<EvaluatedShipmentTiming[]> {
  const carrierVendor = alias(vendor, "carrier");

  const rows = await getDb(db)
    .select({
      id: shipment.id,
      createdAt: shipment.createdAt,
      carrierCode: carrierVendor.shortcode,
      carrierName: carrierVendor.name,
      purchaseDate: purchase.date,
      purpose: shipment.purpose,
      shortcode: shipment.shortcode,
      name: shipment.name,
      trackingNumber: shipment.trackingNumber,
      purchaseShortcode: purchase.shortcode,
      extraOrderDates: sql<string[] | null>`(
        SELECT array_agg(DISTINCT p2.date)
        FROM "ShipmentItem" si
        JOIN "Expense" ex ON ex.id = si."expenseId" AND ${notDeleted("ex")}
        JOIN "Purchase" p2 ON p2.id = ex."purchaseId" AND ${notDeleted("p2")}
        WHERE si."shipmentId" = ${shipment.id}
          AND p2.date IS NOT NULL
      )`,
    })
    .from(shipment)
    .leftJoin(
      carrierVendor,
      and(eq(shipment.carrierId, carrierVendor.id), notDeleted(carrierVendor)),
    )
    .leftJoin(
      purchase,
      and(eq(shipment.purchaseId, purchase.id), notDeleted(purchase)),
    )
    .where(
      and(
        notDeleted(shipment),
        eq(shipment.purpose, shipmentPurpose.enum.incoming),
        carrierFilter ? eq(carrierVendor.shortcode, carrierFilter) : undefined,
        sql`EXISTS (
          SELECT 1 FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id}
            AND o."supersededById" IS NULL
            AND o.event->>'kind' = ${shipmentEventKind.enum.delivered}
            AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
            AND (${shipmentObservationDaySql}) >= ${dateFrom}::date
            AND (${shipmentObservationDaySql}) <= ${dateTo}::date
        )`,
      ),
    );

  if (rows.length === 0) return [];

  const shipmentIds = rows.map((r) => r.id);
  const obsRows = await getDb(db)
    .select({
      id: shipmentObservation.id,
      shipmentId: shipmentObservation.shipmentId,
      event: shipmentObservation.event,
    })
    .from(shipmentObservation)
    .where(
      and(
        inArray(shipmentObservation.shipmentId, shipmentIds),
        isNull(shipmentObservation.supersededById),
      ),
    );

  const obsByShipment = new Map<
    string,
    Array<{ id: string; event: ShipmentObservationInput; superseded: boolean }>
  >();
  for (const obs of obsRows) {
    let list = obsByShipment.get(obs.shipmentId);
    if (!list) {
      list = [];
      obsByShipment.set(obs.shipmentId, list);
    }
    list.push({ id: obs.id, event: obs.event, superseded: false });
  }

  return rows.map((r) =>
    evaluateShipmentTiming(
      {
        id: r.id,
        shortcode: r.shortcode ?? r.id,
        name: r.name ?? null,
        trackingNumber: r.trackingNumber ?? null,
        purpose: r.purpose ?? shipmentPurpose.enum.incoming,
        createdAt:
          r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
        carrierKey: r.carrierCode ?? UNKNOWN_CARRIER_KEY,
        carrierLabel: r.carrierName ?? UNKNOWN_CARRIER_LABEL,
        carrierShortcode: r.carrierCode ?? null,
        carrierLogoUrl: null,
        merchantShortcode: null,
        merchantName: null,
        merchantLogoUrl: null,
        merchantCount: 0,
        purchaseShortcode: r.purchaseShortcode ?? null,
        purchaseDate: r.purchaseDate ?? null,
        distinctOrderDates: Array.isArray(r.extraOrderDates)
          ? r.extraOrderDates
          : undefined,
        observations: obsByShipment.get(r.id) ?? [],
      },
      { dateFrom, dateTo },
    ),
  );
}

const shipmentCount: CompiledEntityAnalyticsMeasure = {
  id: "shipment.count",
  entity: "shipment",
  localId: "count",
  label: "Shipments",
  shortLabel: "Shipments",
  domain: "shipments",
  description: "Shipments by activity date.",
  dateField: "activityDate",
  dateKind: "date",
  dateFilterId: "activityDate",
  value: "count",
  defaultChart: "stacked_bar",
  countNoun: ["shipment", "shipments"],
  dimensions: [
    { groupBy: "carrier", field: "carrierId", filterId: "carrierId" },
    { groupBy: "vendor", field: "vendorId", filterId: "vendorId" },
    {
      groupBy: "shipmentStatus",
      field: "shipmentStatus",
      filterId: "shipmentStatus",
    },
  ],
  filters: [{ key: "carrier", filterId: "carrierId" }],
  supportsCompare: true,
};

export async function runShipmentPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  if (ctx.request.metric === "shipment.count") {
    return runEntityPlotSource(ctx, shipmentCount);
  }

  const timing = parseTimingMetric(ctx.request.metric);
  if (!timing) {
    return {
      series: [],
      warnings: [`Unsupported shipment metric: ${ctx.request.metric}.`],
    };
  }

  const load = (spine: TimeSpine) => {
    const carrier = ctx.request.filters?.carrier ?? null;
    const { effectiveDateFrom: from, effectiveDateTo: to } = spine;
    return memoizePlotQuery(
      ctx,
      JSON.stringify(["shipment.timing", from, to, carrier]),
      () =>
        queryShipmentTimingFacts(
          ctx.operationContext.db,
          from,
          to,
          carrier ?? undefined,
        ),
    );
  };

  const facts = await load(ctx.spine);
  return {
    series: buildShipmentTimingSeries(
      ctx,
      facts,
      timing.basis,
      timing.quantile,
    ),
    warnings: [],
  };
}
