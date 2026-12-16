import { plainDateDaysBetween } from "~/lib/household-date";
import { summarizeAiUsage } from "~/server/ai/repo/ai-usage";

import { foldSeries, type BucketedFactGroup } from "../fold";
import { bucketKeyForDate } from "../spine";
import {
  memoizePlotQuery,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

const GROUP_COLUMNS = {
  aiFeature: "feature",
  aiModel: "model",
  aiProvider: "provider",
  aiTransport: "transport",
} as const;

export async function runAiPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const { dateFrom, dateTo, granularity, spine, request } = ctx;
  const days = plainDateDaysBetween(dateFrom, dateTo) + 1;
  const rows = await memoizePlotQuery(
    ctx,
    JSON.stringify(["ai", dateFrom, dateTo]),
    () => summarizeAiUsage(ctx.operationContext.db, days, "by_feature", dateTo),
  );

  const { metric, groupBy } = request;
  const bucketTotals = Array<number>(spine.buckets.length).fill(0);
  const groups = new Map<string, BucketedFactGroup & { count: number }>();
  let count = 0;
  for (const row of rows) {
    if (row.day < dateFrom || row.day > dateTo) continue;
    const index = spine.indexByKey.get(bucketKeyForDate(row.day, granularity));
    if (index === undefined) continue;
    const value =
      metric === "ai.charged_cost"
        ? Number(row.chargedCost)
        : metric === "ai.standard_cost"
          ? Number(row.standardCost)
          : Number(row.count);
    bucketTotals[index]! += value;
    count += Number(row.count);
    const column = GROUP_COLUMNS[groupBy as keyof typeof GROUP_COLUMNS];
    if (!column) continue;

    const key = row[column];
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label: key,
        values: Array<number>(bucketTotals.length).fill(0),
        count: 0,
      };
      groups.set(key, group);
    }
    group.values[index]! += value;
    group.count += Number(row.count);
  }

  const roundCost = (value: number | null) =>
    value === null ? null : Math.round(value * 10_000) / 10_000;
  const series = foldSeries(
    ctx,
    { groups: [...groups.values()], bucketTotals, count },
    { emitRollup: true },
  );
  return {
    series:
      metric === "ai.calls_count"
        ? series
        : series.map((row) => ({
            ...row,
            values: row.values.map(roundCost),
            total: roundCost(row.total),
          })),
    warnings: [],
  };
}
