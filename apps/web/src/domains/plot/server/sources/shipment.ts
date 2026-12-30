import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import { SHIPMENT_TIMING_METRIC_BY_ID } from "@cubby/schemas/plot";

import { SHIPMENT_MULTIPLE_MERCHANTS_KEY } from "~/domains/shipment/server/repo/shipment-vendor";

import { OTHER_BUCKET } from "../fold";
import { queryShipmentTimingFacts } from "../shipment-rows";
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

    const isMultipleMerchants = segment.key === SHIPMENT_MULTIPLE_MERCHANTS_KEY;
    const isFoldedOtherWithMultiple =
      segment.key === OTHER_BUCKET &&
      segment.otherKeys?.includes(SHIPMENT_MULTIPLE_MERCHANTS_KEY);
    if (!isMultipleMerchants && !isFoldedOtherWithMultiple) return undefined;

    const foldedSet = isFoldedOtherWithMultiple
      ? new Set(segment.otherKeys)
      : null;
    const excludedSingleMerchantKeys = siblingKeys
      .filter(
        (key) =>
          key !== FILTER_NONE &&
          key !== SHIPMENT_MULTIPLE_MERCHANTS_KEY &&
          !foldedSet?.has(key),
      )
      .sort((a, b) => a.localeCompare(b));
    if (excludedSingleMerchantKeys.length > maxDrillOtherKeys) return null;
    return {
      id: "merchantGroupId",
      value: [
        FILTER_ANY,
        ...excludedSingleMerchantKeys.map(
          (key) => `${FILTER_NOT_PREFIX}${key}`,
        ),
      ],
    };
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

  const carrier = ctx.request.filters?.carrier ?? null;
  const { effectiveDateFrom: from, effectiveDateTo: to } = ctx.spine;
  const facts = await memoizePlotQuery(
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
