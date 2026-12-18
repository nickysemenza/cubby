import type { CompiledEntityAnalyticsMeasure } from "@cubby/schemas/plot";

import { queryShipmentTimingFacts } from "../shipment-rows";
import type { TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";
import { runEntityPlotSource } from "./entity-measures";
import {
  buildShipmentTimingSeries,
  parseTimingMetric,
} from "./shipment-timing";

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
