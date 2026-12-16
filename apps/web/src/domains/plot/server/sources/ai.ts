import type { PlotSeriesOut } from "@cubby/schemas/plot";

import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import { summarizeAiUsage } from "~/server/ai/repo/ai-usage";

import { bucketKeyForDate } from "../spine";
import {
  paletteTokenAt,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type AiMetricId = "ai_charged_cost" | "ai_standard_cost" | "ai_calls_count";

export async function runAiPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const metric = ctx.request.metric as AiMetricId;
  const today = householdLocalDate();
  const daysBack = Math.max(1, plainDateDaysBetween(ctx.dateFrom, today) + 2);
  const rows = await summarizeAiUsage(
    ctx.operationContext.db,
    daysBack,
    "by_feature",
  );

  const groupBy = ctx.request.groupBy ?? null;
  const bucketCount = ctx.spine.buckets.length;
  const totalValues = Array<number>(bucketCount).fill(0);
  const groups = new Map<
    string,
    { label: string; values: number[]; calls: number }
  >();
  let totalCalls = 0;

  for (const row of rows) {
    if (row.day < ctx.dateFrom || row.day > ctx.dateTo) continue;
    const idx = ctx.spine.indexByKey.get(
      bucketKeyForDate(row.day, ctx.granularity),
    );
    if (idx === undefined) continue;

    const val =
      metric === "ai_charged_cost"
        ? Number(row.chargedCost)
        : metric === "ai_standard_cost"
          ? Number(row.standardCost)
          : Number(row.count);

    totalValues[idx] = (totalValues[idx] ?? 0) + val;
    totalCalls += Number(row.count);

    if (groupBy) {
      const gKey =
        groupBy === "aiFeature"
          ? row.feature
          : groupBy === "aiModel"
            ? row.model
            : groupBy === "aiProvider"
              ? row.provider
              : row.transport;
      let entry = groups.get(gKey);
      if (!entry) {
        entry = {
          label: gKey,
          values: Array<number>(bucketCount).fill(0),
          calls: 0,
        };
        groups.set(gKey, entry);
      }
      entry.values[idx] = (entry.values[idx] ?? 0) + val;
      entry.calls += Number(row.count);
    }
  }

  const formatVal = (v: number) =>
    metric === "ai_calls_count"
      ? Math.round(v)
      : Math.round(v * 10_000) / 10_000;

  if (!groupBy) {
    const rounded = totalValues.map(formatVal);
    const total = formatVal(totalValues.reduce((s, v) => s + v, 0));
    return {
      series: [
        {
          id: ctx.requestId,
          requestId: ctx.requestId,
          metric,
          label: ctx.descriptor.label,
          unit: ctx.descriptor.unit,
          missingPolicy: "zero",
          aggregation: "sum",
          breakdownKey: null,
          breakdownLabel: null,
          emoji: null,
          colorToken: paletteTokenAt(ctx.seriesIndex),
          pattern: null,
          isRemainder: false,
          values: rounded,
          compareValues: null,
          total,
          compareTotal: null,
          count: totalCalls,
          drillFilter: null,
        },
      ],
      warnings: [],
    };
  }

  const topN = ctx.request.topN ?? 7;
  const ranked = [...groups.entries()]
    .map(([key, g]) => ({
      key,
      label: g.label,
      values: g.values,
      total: g.values.reduce((s, v) => s + v, 0),
      calls: g.calls,
    }))
    .filter((g) => g.total > 0)
    .sort((a, b) => b.total - a.total);

  const kept = ranked.slice(0, topN);
  const remainder = ranked.slice(topN);

  const out: PlotSeriesOut[] = kept.map((g, idx) => ({
    id: `${ctx.requestId}:${g.key}`,
    requestId: ctx.requestId,
    metric,
    label: g.label,
    unit: ctx.descriptor.unit,
    missingPolicy: "zero",
    aggregation: "sum",
    breakdownKey: g.key,
    breakdownLabel: g.label,
    emoji: null,
    colorToken: paletteTokenAt(ctx.seriesIndex + idx),
    pattern: null,
    isRemainder: false,
    values: g.values.map(formatVal),
    compareValues: null,
    total: formatVal(g.total),
    compareTotal: null,
    count: g.calls,
    drillFilter: null,
  }));

  if (remainder.length > 0) {
    const rawOtherVals = Array.from({ length: bucketCount }, (_, i) =>
      remainder.reduce((sum, g) => sum + (g.values[i] ?? 0), 0),
    );
    const otherVals = rawOtherVals.map(formatVal);
    out.push({
      id: `${ctx.requestId}:__other__`,
      requestId: ctx.requestId,
      metric,
      label: `Other (${remainder.length})`,
      unit: ctx.descriptor.unit,
      missingPolicy: "zero",
      aggregation: "sum",
      breakdownKey: "__other__",
      breakdownLabel: `Other (${remainder.length})`,
      emoji: null,
      colorToken: "var(--chart-remainder)",
      pattern: null,
      isRemainder: true,
      values: otherVals,
      compareValues: null,
      total: formatVal(rawOtherVals.reduce((s, v) => s + v, 0)),
      compareTotal: null,
      count: remainder.reduce((s, g) => s + g.calls, 0),
      drillFilter: null,
    });
  }

  return { series: out, warnings: [] };
}
