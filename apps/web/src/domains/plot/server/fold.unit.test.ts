import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { foldSeries, type BucketedFactGroup, type BucketedFacts } from "./fold";
import type { PlotSourceContext } from "./types";

function group(
  key: string,
  values: number[],
  extra: Partial<BucketedFactGroup> = {},
): BucketedFactGroup {
  return { key, label: key, values, count: 2, ...extra };
}

function period(
  bucketTotals: number[],
  groups: BucketedFactGroup[],
): BucketedFacts {
  return { bucketTotals, groups, count: 12 };
}

const ctx = {
  requestId: "test",
  descriptor: PLOT_METRIC_BY_ID.get("expense.spending_net")!,
  request: {
    metric: "expense.spending_net",
    groupBy: "spendingCategory",
    topN: 1,
  },
  seriesIndex: 4,
} satisfies Partial<PlotSourceContext> as PlotSourceContext;

describe("foldSeries", () => {
  it("ranks signed totals once, preserves reserved groups, and reconciles current and prior cents", () => {
    const current = period(
      [713, -200],
      [
        group("b", [500, 0]),
        group("a", [-200, -300]),
        group("c", [40, 0]),
        group("parent", [60, 0], { directParent: true }),
        group("unknown", [310, 100], { resolution: "unresolved" }),
      ],
    );
    current.meta = { grossCents: 810, creditsCents: 300, unpricedCount: 2 };
    const previous = period(
      [150, 200],
      [
        group("a", [40, 10]),
        group("prior-only", [80, 50]),
        group("previous gap", [30, 140], { resolution: "unresolved" }),
      ],
    );
    const series = foldSeries(ctx, current, {
      previous,
      reconcile: "exact",
      emitRollup: true,
      semanticTone: "positive",
    });
    expect(
      series.map(({ role, rank, breakdownKey }) => [role, rank, breakdownKey]),
    ).toEqual([
      ["named", 0, "a"],
      ["named", 1, "parent"],
      ["other", 0, "__other__"],
      ["unresolved", 0, "unknown"],
      ["unresolved", 0, "previous gap"],
      ["rollup", 0, "__rollup__"],
    ]);
    expect(series[2]).toMatchObject({
      values: [543, 0],
      compareValues: [80, 50],
      count: null,
    });
    expect(series.at(-1)).toMatchObject({
      id: "test:__rollup__",
      breakdownLabel: "Total",
      values: current.bucketTotals,
      total: 513,
      compareValues: previous.bucketTotals,
      compareTotal: 350,
      count: 12,
      additive: true,
      semanticTone: "positive",
      meta: { ...current.meta, positiveShareDenominatorCents: 1013 },
    });
    for (const [index, total] of current.bucketTotals.entries()) {
      expect(
        series
          .slice(0, -1)
          .reduce((sum, row) => sum + (row.values[index] ?? 0), 0),
      ).toBe(total);
      expect(
        series
          .slice(0, -1)
          .reduce((sum, row) => sum + (row.compareValues?.[index] ?? 0), 0),
      ).toBe(previous.bucketTotals[index]);
    }
  });

  it("sums omitted counts and keeps the full comparison totals when spines differ", () => {
    const series = foldSeries(
      ctx,
      period(
        [5, 2],
        [group("first", [5, 0]), group("second", [0, 2], { count: 3 })],
      ),
      {
        previous: period(
          [3, 7, 9],
          [group("first", [3, 2, 1]), group("previous", [0, 5, 8])],
        ),
        emitRollup: true,
      },
    );
    expect(series[0]).toMatchObject({ compareTotal: 6, compareValues: null });
    expect(series[1]).toMatchObject({
      role: "other",
      values: [0, 2],
      count: 3,
      compareTotal: 13,
      compareValues: null,
    });
    expect(series[2]).toMatchObject({
      role: "rollup",
      compareTotal: 19,
      compareValues: null,
    });
  });
});
