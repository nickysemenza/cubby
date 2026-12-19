import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import { SHIPMENT_TIMING_METRIC_BY_ID } from "@cubby/schemas/plot";

import { SHIPMENT_MULTIPLE_MERCHANTS_KEY } from "~/domains/shipment/server/repo/shipment-vendor";

import { OTHER_BUCKET } from "../fold";
import { queryShipmentTimingFacts } from "../shipment-rows";
import type { TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";
import {
  runEntityPlotSource,
  type EntityPlotSourceOptions,
} from "./entity-measures";
import { buildShipmentTimingSeries } from "./shipment-timing";

const shipmentCountOptions: EntityPlotSourceOptions = {
  resolveSegmentFilter: ({ segment, siblingKeys, maxDrillOtherKeys }) => {
    if (segment.dimension.filterId !== "merchantGroupId") return undefined;

    if (segment.key === SHIPMENT_MULTIPLE_MERCHANTS_KEY) {
      const singleMerchantKeys = siblingKeys
        .filter(
          (key) =>
            key !== FILTER_NONE && key !== SHIPMENT_MULTIPLE_MERCHANTS_KEY,
        )
        .sort((a, b) => a.localeCompare(b));
      if (singleMerchantKeys.length > maxDrillOtherKeys) return null;
      return {
        id: "merchantGroupId",
        value: [
          FILTER_ANY,
          ...singleMerchantKeys.map((key) => `${FILTER_NOT_PREFIX}${key}`),
        ],
      };
    }

    if (
      segment.key === OTHER_BUCKET &&
      segment.otherKeys?.includes(SHIPMENT_MULTIPLE_MERCHANTS_KEY)
    ) {
      const foldedSet = new Set(segment.otherKeys);
      const keptSingleMerchantKeys = siblingKeys
        .filter(
          (key) =>
            key !== FILTER_NONE &&
            key !== SHIPMENT_MULTIPLE_MERCHANTS_KEY &&
            !foldedSet.has(key),
        )
        .sort((a, b) => a.localeCompare(b));
      if (keptSingleMerchantKeys.length > maxDrillOtherKeys) return null;
      return {
        id: "merchantGroupId",
        value: [
          FILTER_ANY,
          ...keptSingleMerchantKeys.map((key) => `${FILTER_NOT_PREFIX}${key}`),
        ],
      };
    }

    return undefined;
  },
};

export async function runShipmentPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  if (ctx.request.metric === "shipment.count") {
    return runEntityPlotSource(ctx, undefined, shipmentCountOptions);
  }

  const timing = SHIPMENT_TIMING_METRIC_BY_ID.get(ctx.request.metric);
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
