import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import type { CompiledEntityAnalyticsMeasure } from "@cubby/schemas/plot";
import { sql } from "drizzle-orm";

import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
  shipmentHasMultipleMerchantsSql,
  shipmentMerchantGroupKeySql,
} from "~/domains/shipment/server/repo/shipment-vendor";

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

const shipmentCountOptions: EntityPlotSourceOptions = {
  customizeGroup: (group) =>
    group.choice.key === "vendorId"
      ? {
          ...group,
          key: shipmentMerchantGroupKeySql,
          label: sql`CASE
            WHEN (${shipmentHasMultipleMerchantsSql}) THEN ${SHIPMENT_MULTIPLE_MERCHANTS_LABEL}::text
            ELSE (${group.label})
          END`,
        }
      : group,
  resolveSegmentFilter: ({ segment, siblingKeys, maxDrillOtherKeys }) => {
    if (segment.dimension.filterId !== "vendorId") return undefined;

    if (segment.key === SHIPMENT_MULTIPLE_MERCHANTS_KEY) {
      const singleMerchantKeys = siblingKeys
        .filter(
          (key) =>
            key !== FILTER_NONE && key !== SHIPMENT_MULTIPLE_MERCHANTS_KEY,
        )
        .sort((a, b) => a.localeCompare(b));
      if (singleMerchantKeys.length > maxDrillOtherKeys) return null;
      return {
        id: "vendorId",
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
        id: "vendorId",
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
    return runEntityPlotSource(ctx, shipmentCount, shipmentCountOptions);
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
