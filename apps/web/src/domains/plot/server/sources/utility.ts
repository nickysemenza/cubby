import type { PlotMetricId } from "@cubby/schemas/plot";
import {
  SEWER_SHARE_OF_WATER,
  type UtilityStream,
} from "@cubby/schemas/utility";

import { readUtilityDays } from "~/domains/utility/server/repo/utility";

import { bucketDaily, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type UtilityMetric = Extract<PlotMetricId, `utility.${string}`>;
type Load = (stream: UtilityStream) => Promise<Map<string, number>>;

/** A day is present only when every reading it is made from is. */
const DAYS: Record<
  UtilityMetric,
  (load: Load) => Promise<Map<string, number>>
> = {
  "utility.electricity": (load) => load("electricity"),
  "utility.electricity_peak": (load) => load("electricity_peak"),
  "utility.electricity_off_peak": async (load) => {
    const total = await load("electricity");
    const peak = await load("electricity_peak");
    return new Map(
      [...peak].flatMap(([date, value]) => {
        const all = total.get(date);
        return all === undefined
          ? []
          : [[date, Math.max(0, all - value)] as const];
      }),
    );
  },
  "utility.gas": (load) => load("gas"),
  "utility.water": (load) => load("water"),
  "utility.sewer": async (load) =>
    new Map(
      [...(await load("water"))].map(([date, value]) => [
        date,
        value * SEWER_SHARE_OF_WATER,
      ]),
    ),
};

export async function runUtilityPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const metric = ctx.request.metric as UtilityMetric;
  const project = async (spine: TimeSpine) => {
    const { effectiveDateFrom: from, effectiveDateTo: to } = spine;
    const days = await DAYS[metric]((stream) =>
      memoizePlotQuery(ctx, JSON.stringify(["utility", stream, from, to]), () =>
        readUtilityDays(ctx.operationContext.db, stream, from, to),
      ),
    );
    return bucketDaily(days, spine, ctx.granularity, "sum");
  };
  const current = await project(ctx.spine);
  const previous = ctx.compareSpine ? await project(ctx.compareSpine) : null;
  const { values, total, sampleCount, sampleCounts, dayMasks } = current;
  return {
    series: [
      plotSeries(ctx, {
        values,
        total,
        count: sampleCount,
        compareValues: previous
          ? pairCompareValues(previous.values, values.length)
          : null,
        compareTotal: previous?.total ?? null,
        meta: { sampleCount, sampleCounts, ...(dayMasks ? { dayMasks } : {}) },
      }),
    ],
    warnings: [],
  };
}
