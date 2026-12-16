import type {
  CoachingDailyStateOut,
  CoachingOverviewOut,
  GetCoachingOverviewInput,
} from "@cubby/schemas/coaching";
import type { ActorContext } from "@cubby/schemas/context";
import type { PlotSeriesOut } from "@cubby/schemas/plot";

import { kgToLb } from "~/lib/body-weight";
import { plainDateDaysBetween } from "~/lib/household-date";

import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "../spine";
import {
  paletteTokenAt,
  round2,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

export type LoadCoachingOverview = (
  actor: ActorContext,
  input: GetCoachingOverviewInput,
) => Promise<CoachingOverviewOut>;

type CoachingMetricId =
  | "coaching_trend_weight"
  | "coaching_scale_weight"
  | "coaching_expenditure"
  | "coaching_intake"
  | "coaching_protein"
  | "coaching_carbs"
  | "coaching_fat"
  | "coaching_fiber";

function extractDailyValue(
  metric: CoachingMetricId,
  day: CoachingDailyStateOut,
): number | null {
  switch (metric) {
    case "coaching_trend_weight":
      return day.trendWeightKg == null ? null : kgToLb(day.trendWeightKg);
    case "coaching_scale_weight":
      return day.scaleWeightKg == null ? null : kgToLb(day.scaleWeightKg);
    case "coaching_expenditure":
      return day.expenditureKcal;
    case "coaching_intake":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeKcal
        : null;
    case "coaching_protein":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeProteinG
        : null;
    case "coaching_carbs":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeCarbsG
        : null;
    case "coaching_fat":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeFatG
        : null;
    case "coaching_fiber":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeFiberG
        : null;
  }
}

function projectToSpine(
  states: readonly CoachingDailyStateOut[],
  metric: CoachingMetricId,
  dateFrom: string,
  dateTo: string,
  spine: TimeSpine,
  granularity: PlotSourceContext["granularity"],
): {
  values: (number | null)[];
  sampleCount: number;
  periodMean: number | null;
} {
  const sums = Array<number>(spine.buckets.length).fill(0);
  const counts = Array<number>(spine.buckets.length).fill(0);
  let sampleCount = 0;
  let totalRawSum = 0;

  for (const state of states) {
    // Strictly clamp to the requested window so the 7-day minimum coaching
    // replay never leaks earlier days into the first week/month bucket.
    if (state.date < dateFrom || state.date > dateTo) continue;
    const val = extractDailyValue(metric, state);
    if (val === null || !Number.isFinite(val)) continue;
    const key = bucketKeyForDate(state.date, granularity);
    const idx = spine.indexByKey.get(key);
    if (idx === undefined) continue;
    sums[idx] = (sums[idx] ?? 0) + val;
    counts[idx] = (counts[idx] ?? 0) + 1;
    totalRawSum += val;
    sampleCount += 1;
  }

  const values = sums.map((sum, i) => {
    const c = counts[i] ?? 0;
    return c > 0 ? round2(sum / c) : null;
  });

  return {
    values,
    sampleCount,
    periodMean: sampleCount > 0 ? round2(totalRawSum / sampleCount) : null,
  };
}

const MAX_COACHING_PLOT_DAYS = 3650;

export async function runCoachingPlotSource(
  ctx: PlotSourceContext,
  loadOverview: LoadCoachingOverview,
): Promise<PlotSourceResult> {
  const metric = ctx.request.metric as CoachingMetricId;
  const warnings: string[] = [];

  const requestedDays = Math.max(
    7,
    plainDateDaysBetween(ctx.dateFrom, ctx.dateTo) + 1,
  );
  const clampedDays = Math.min(MAX_COACHING_PLOT_DAYS, requestedDays);
  if (requestedDays > MAX_COACHING_PLOT_DAYS) {
    warnings.push(
      `Coaching replay window capped to ${MAX_COACHING_PLOT_DAYS} days ending ${ctx.dateTo}.`,
    );
  }

  const overview = await loadOverview(ctx.operationContext.actorContext, {
    memberId: ctx.request.filters?.member,
    asOfDate: ctx.dateTo,
    rangeDays: clampedDays,
  });

  const currentProjected = projectToSpine(
    overview.series,
    metric,
    ctx.dateFrom,
    ctx.dateTo,
    ctx.spine,
    ctx.granularity,
  );

  let compareValues: (number | null)[] | null = null;
  let compareTotal: number | null = null;

  if (ctx.compareRange && ctx.compareSpine && ctx.descriptor.supportsCompare) {
    const compareDays = Math.min(
      MAX_COACHING_PLOT_DAYS,
      Math.max(
        7,
        plainDateDaysBetween(
          ctx.compareRange.dateFrom,
          ctx.compareRange.dateTo,
        ) + 1,
      ),
    );
    const compareOverview = await loadOverview(
      ctx.operationContext.actorContext,
      {
        memberId: ctx.request.filters?.member,
        asOfDate: ctx.compareRange.dateTo,
        rangeDays: compareDays,
      },
    );
    const prevProjected = projectToSpine(
      compareOverview.series,
      metric,
      ctx.compareRange.dateFrom,
      ctx.compareRange.dateTo,
      ctx.compareSpine,
      ctx.granularity,
    );
    compareValues = pairCompareValues(
      prevProjected.values,
      ctx.spine.buckets.length,
    );
    compareTotal = prevProjected.periodMean;
  }

  const series: PlotSeriesOut = {
    id: ctx.requestId,
    requestId: ctx.requestId,
    metric,
    label: ctx.descriptor.label,
    unit: ctx.descriptor.unit,
    missingPolicy: "gap",
    aggregation: "avg",
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    colorToken: paletteTokenAt(ctx.seriesIndex),
    pattern: null,
    isRemainder: false,
    values: currentProjected.values,
    compareValues,
    total: currentProjected.periodMean,
    compareTotal,
    count: currentProjected.sampleCount,
    drillFilter: null,
    meta: {
      sampleCount: currentProjected.sampleCount,
    },
  };

  return { series: [series], warnings };
}
