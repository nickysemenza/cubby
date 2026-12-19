import type {
  CoachingDailyStateOut,
  CoachingOverviewOut,
  GetCoachingOverviewInput,
} from "@cubby/schemas/coaching";
import type { ActorContext } from "@cubby/schemas/context";

import { kgToLb } from "~/lib/body-weight";
import { plainDateDaysBetween } from "~/lib/household-date";

import { bucketDaily, pairCompareValues, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

export type LoadCoachingOverview = (
  actor: ActorContext,
  input: GetCoachingOverviewInput,
) => Promise<CoachingOverviewOut>;

type CoachingMetricId =
  | "coaching.trend_weight"
  | "coaching.scale_weight"
  | "coaching.expenditure"
  | "coaching.intake"
  | "coaching.protein"
  | "coaching.carbs"
  | "coaching.fat"
  | "coaching.fiber";

function extractDailyValue(
  metric: CoachingMetricId,
  day: CoachingDailyStateOut,
): number | null {
  switch (metric) {
    case "coaching.trend_weight":
      return day.trendWeightKg == null ? null : kgToLb(day.trendWeightKg);
    case "coaching.scale_weight":
      return day.scaleWeightKg == null ? null : kgToLb(day.scaleWeightKg);
    case "coaching.expenditure":
      return day.expenditureKcal;
    case "coaching.intake":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeKcal
        : null;
    case "coaching.protein":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeProteinG
        : null;
    case "coaching.carbs":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeCarbsG
        : null;
    case "coaching.fat":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeFatG
        : null;
    case "coaching.fiber":
      return day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting"
        ? day.intakeFiberG
        : null;
  }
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

  const memberId = ctx.request.filters?.member;
  const project = async (spine: TimeSpine, rangeDays: number) => {
    const asOfDate = spine.effectiveDateTo;
    const overview = await memoizePlotQuery(
      ctx,
      JSON.stringify(["coaching", memberId, asOfDate, rangeDays]),
      () =>
        loadOverview(ctx.operationContext.actorContext, {
          memberId,
          asOfDate,
          rangeDays,
        }),
    );
    const daily = new Map(
      overview.series.map((state) => [
        state.date,
        extractDailyValue(metric, state),
      ]),
    );
    return bucketDaily(daily, spine, ctx.granularity, "avg");
  };
  const currentProjected = await project(ctx.spine, clampedDays);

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
    const prevProjected = await project(ctx.compareSpine, compareDays);
    compareValues = pairCompareValues(
      prevProjected.values,
      ctx.spine.buckets.length,
    );
    compareTotal = prevProjected.total;
  }

  const series = plotSeries(ctx, {
    values: currentProjected.values,
    compareValues,
    total: currentProjected.total,
    compareTotal,
    count: currentProjected.sampleCount,
    meta: {
      sampleCount: currentProjected.sampleCount,
      sampleCounts: currentProjected.sampleCounts,
      ...(currentProjected.dayMasks
        ? { dayMasks: currentProjected.dayMasks }
        : {}),
    },
  });

  return { series: [series], warnings };
}
