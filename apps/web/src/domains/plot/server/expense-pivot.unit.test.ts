import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

import {
  EXPENSE_GROUP_FILTER_IDS,
  type ExpensePlotDimension,
  type ExpensePlotMetricId,
} from "./expense-drill";
import {
  encodeInternalPathKey,
  materializeExpensePivotSeries,
  planExpensePivotTree,
  type ExpenseOtherCountResult,
  type ExpensePivotAggRow,
} from "./expense-pivot";
import { OTHER_BUCKET, ROLLUP_BUCKET } from "./fold";
import { DIRECT_PARENT_BUCKET } from "./money-reconcile";
import { buildTimeSpine, type TimeSpine } from "./spine";
import type { PlotSourceContext } from "./types";

interface SyntheticShare {
  expenseId: string;
  bucketKey: string;
  attributedCents: number;
  unpriced?: boolean;
  dims: Record<ExpensePlotDimension, { key: string; label: string }>;
}

/**
 * Pure reference evaluator simulating PostgreSQL `GROUP BY GROUPING SETS`
 * over synthetic allocation shares — proves distinct counts at every prefix
 * level and across arbitrary dimension permutations.
 */
function aggregateSyntheticShares(
  shares: readonly SyntheticShare[],
  dimensions: readonly ExpensePlotDimension[],
): ExpensePivotAggRow[] {
  const buckets = new Map<
    string,
    {
      depth: number;
      bucketKey: string | null;
      keys: string[];
      labels: string[];
      grossCents: number;
      creditsCents: number;
      netCents: number;
      grossIds: Set<string>;
      creditsIds: Set<string>;
      netIds: Set<string>;
      unpricedIds: Set<string>;
    }
  >();

  const addToGroup = (
    depth: number,
    bucketKey: string | null,
    keys: string[],
    labels: string[],
    share: SyntheticShare,
  ) => {
    const mapKey = `${depth}|${bucketKey ?? "*"}|${keys.join("/")}`;
    let entry = buckets.get(mapKey);
    if (!entry) {
      entry = {
        depth,
        bucketKey,
        keys,
        labels,
        grossCents: 0,
        creditsCents: 0,
        netCents: 0,
        grossIds: new Set(),
        creditsIds: new Set(),
        netIds: new Set(),
        unpricedIds: new Set(),
      };
      buckets.set(mapKey, entry);
    }
    entry.netCents += share.attributedCents;
    entry.netIds.add(share.expenseId);
    if (share.attributedCents > 0) {
      entry.grossCents += share.attributedCents;
      entry.grossIds.add(share.expenseId);
    } else if (share.attributedCents < 0) {
      entry.creditsCents += -share.attributedCents;
      entry.creditsIds.add(share.expenseId);
    }
    if (share.unpriced) {
      entry.unpricedIds.add(share.expenseId);
    }
  };

  for (const share of shares) {
    for (let depth = 0; depth <= dimensions.length; depth++) {
      const keys = dimensions.slice(0, depth).map((d) => share.dims[d].key);
      const labels = dimensions.slice(0, depth).map((d) => share.dims[d].label);
      addToGroup(depth, share.bucketKey, keys, labels, share);
      addToGroup(depth, null, keys, labels, share);
    }
  }

  return [...buckets.values()].map((entry) => ({
    depth: entry.depth,
    bucketKey: entry.bucketKey,
    keys: entry.keys,
    labels: entry.labels,
    grossCents: entry.grossCents,
    creditsCents: entry.creditsCents,
    netCents: entry.netCents,
    grossCount: entry.grossIds.size,
    creditsCount: entry.creditsIds.size,
    netCount: entry.netIds.size,
    unpricedCount: entry.unpricedIds.size,
  }));
}

function makeCtx(params: {
  metric: ExpensePlotMetricId;
  dimensions?: ExpensePlotDimension[];
  topN?: number;
  spine: TimeSpine;
  compareSpine?: TimeSpine | null;
  filters?: PlotSourceContext["request"]["filters"];
}): PlotSourceContext {
  const dimensions = params.dimensions ?? [];
  return {
    requestId: "s0",
    descriptor: PLOT_METRIC_BY_ID.get(params.metric)!,
    request: {
      metric: params.metric,
      groupBy: dimensions.length === 1 ? dimensions[0] : undefined,
      dimensions: dimensions.length > 1 ? dimensions : undefined,
      topN: params.topN,
      filters: params.filters,
    },
    seriesIndex: 0,
    spine: params.spine,
    compareSpine: params.compareSpine ?? null,
    granularity: "month",
    compare: params.compareSpine ? "previous_period" : "none",
    compareRange: null,
    dateFrom: params.spine.effectiveDateFrom,
    dateTo: params.spine.effectiveDateTo,
    queryCache: new Map(),
  } as PlotSourceContext;
}

function share(
  expenseId: string,
  bucketKey: string,
  attributedCents: number,
  cat: [string, string],
  vendor: [string, string],
  project: [string, string],
  costType: [string, string] = ["opex", "opex"],
  trade: [string, string] = ["__unallocated__", "Unallocated"],
): SyntheticShare {
  return {
    expenseId,
    bucketKey,
    attributedCents,
    dims: {
      spendingCategory: { key: cat[0], label: cat[1] },
      vendor: { key: vendor[0], label: vendor[1] },
      project: { key: project[0], label: project[1] },
      costType: { key: costType[0], label: costType[1] },
      trade: { key: trade[0], label: trade[1] },
    },
  };
}

describe("expense pivot engine", () => {
  const spine = buildTimeSpine("2025-01-01", "2025-02-28", "month");
  const priorSpine = buildTimeSpine("2024-11-01", "2024-12-31", "month");

  it("computes 3-dimension + time pivots with exact prefix rollups, non-summed distinct counts, and permutation invariance", () => {
    // E1 ($100) is split across two projects under the same category & vendor.
    // E2 ($40) is in the same category & vendor, one project, next month.
    // E3 (-$25 refund) is in a second category & vendor.
    const shares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        6000,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-1", "Alpha"],
      ),
      share(
        "E1",
        "2025-01",
        4000,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-2", "Beta"],
      ),
      share(
        "E2",
        "2025-02",
        4000,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-1", "Alpha"],
      ),
      share(
        "E3",
        "2025-01",
        -2500,
        ["CAT-B", "Tools"],
        ["VND-2", "Beacon"],
        ["PRJ-1", "Alpha"],
      ),
    ];

    const run = (dimensions: ExpensePlotDimension[]) => {
      const rows = aggregateSyntheticShares(shares, dimensions);
      const plan = planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 10,
        spine,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
      });
      return materializeExpensePivotSeries({
        plan,
        ctx: makeCtx({ metric: "expense.spending_net", dimensions, spine }),
      });
    };

    const orderA = run(["spendingCategory", "vendor", "project"]);
    const orderB = run(["project", "spendingCategory", "vendor"]);

    const grandA = orderA.find((s) => s.breakdownKey === ROLLUP_BUCKET)!;
    const grandB = orderB.find((s) => s.breakdownKey === ROLLUP_BUCKET)!;

    // Grand totals are identical across dimension permutations.
    expect(grandA.values).toEqual([7500, 4000]);
    expect(grandA.total).toBe(11500);
    expect(grandA.count).toBe(3);
    expect(grandA.meta?.sampleCounts).toEqual([2, 1]);
    expect(grandB.values).toEqual(grandA.values);
    expect(grandB.total).toBe(grandA.total);
    expect(grandB.count).toBe(grandA.count);
    expect(grandB.meta?.sampleCounts).toEqual(grandA.meta?.sampleCounts);

    // Prefix rollup (CAT-A) has distinct count 2 (E1 + E2), NOT 2 + 1 = 3!
    const catARollup = orderA.find(
      (s) =>
        s.role === "rollup" &&
        s.path?.length === 1 &&
        s.path[0]!.key === "CAT-A",
    )!;
    expect(catARollup.values).toEqual([10000, 4000]);
    expect(catARollup.total).toBe(14000);
    expect(catARollup.count).toBe(2);
    expect(catARollup.meta?.sampleCounts).toEqual([1, 1]);

    // Depth-2 prefix rollup (CAT-A, VND-1) also has distinct count 2.
    const catAVnd1Rollup = orderA.find(
      (s) =>
        s.role === "rollup" &&
        s.path?.length === 2 &&
        s.path[0]!.key === "CAT-A" &&
        s.path[1]!.key === "VND-1",
    )!;
    expect(catAVnd1Rollup.count).toBe(2);
    expect(catAVnd1Rollup.meta?.sampleCounts).toEqual([1, 1]);

    // Leaf (CAT-A, VND-1, PRJ-1) matches permuted leaf (PRJ-1, CAT-A, VND-1).
    const leafA = orderA.find(
      (s) =>
        s.role !== "rollup" &&
        s.path?.map((p) => p.key).join("/") === "CAT-A/VND-1/PRJ-1",
    )!;
    const leafB = orderB.find(
      (s) =>
        s.role !== "rollup" &&
        s.path?.map((p) => p.key).join("/") === "PRJ-1/CAT-A/VND-1",
    )!;
    expect(leafA.values).toEqual([6000, 4000]);
    expect(leafA.count).toBe(2);
    expect(leafB.values).toEqual(leafA.values);
    expect(leafB.count).toBe(leafA.count);

    // All non-rollup leaves sum exactly to grand total in every bucket.
    const leavesA = orderA.filter((s) => s.role !== "rollup");
    for (let i = 0; i < spine.buckets.length; i++) {
      expect(leavesA.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)).toBe(
        grandA.values[i],
      );
    }
  });

  it("freezes membership across comparison periods, preserves reserved groups, and computes exact Other complements with distinct counts", () => {
    const currentShares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        5000,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      // E2 is split across two folded categories (CAT-2 and CAT-3) -> Other distinct count is 1, NOT 2!
      share(
        "E2",
        "2025-01",
        1200,
        ["CAT-2", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E2",
        "2025-01",
        800,
        ["CAT-3", "Gamma"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E3",
        "2025-02",
        600,
        [DIRECT_PARENT_BUCKET, "Direct Root"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E4",
        "2025-02",
        300,
        [UNCATEGORIZED_BUCKET, "Uncategorized"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E5",
        "2025-01",
        100,
        [UNCLASSIFIED_BUCKET, "Unclassified"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];

    const previousShares: SyntheticShare[] = [
      share(
        "P1",
        "2024-11",
        3000,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "P2",
        "2024-12",
        900,
        ["CAT-PRIOR", "PriorOnly"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];

    const dimensions: ExpensePlotDimension[] = ["spendingCategory"];
    const plan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_net",
      topN: 1,
      spine,
      compareSpine: priorSpine,
      currentRows: aggregateSyntheticShares(currentShares, dimensions),
      previousRows: aggregateSyntheticShares(previousShares, dimensions),
    });

    // Because 2 categories (CAT-2, CAT-3) fold into Other, an exact Other count spec is emitted.
    expect(plan.otherCountSpecs).toHaveLength(1);
    expect(plan.otherCountSpecs[0]!.excludedKeys).toEqual(
      expect.arrayContaining([
        "CAT-1",
        DIRECT_PARENT_BUCKET,
        UNCATEGORIZED_BUCKET,
        UNCLASSIFIED_BUCKET,
      ]),
    );

    const otherCounts = new Map<string, ExpenseOtherCountResult>([
      [
        plan.otherCountSpecs[0]!.otherId,
        {
          totalCount: 1,
          bucketCounts: [1, 0],
          grossCents: 2000,
          creditsCents: 0,
          unpricedCount: 0,
        },
      ],
    ]);

    const series = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_net",
        dimensions,
        topN: 1,
        spine,
        compareSpine: priorSpine,
      }),
      otherCounts,
    });

    expect(series.map((s) => [s.role, s.breakdownKey])).toEqual([
      ["named", "CAT-1"],
      ["named", DIRECT_PARENT_BUCKET],
      ["other", OTHER_BUCKET],
      ["unresolved", UNCATEGORIZED_BUCKET],
      ["unresolved", UNCLASSIFIED_BUCKET],
      ["rollup", ROLLUP_BUCKET],
    ]);

    const other = series.find((s) => s.role === "other")!;
    expect(other.values).toEqual([2000, 0]);
    expect(other.total).toBe(2000);
    // Exact distinct count for split E2 across CAT-2 & CAT-3 is 1, not 2!
    expect(other.count).toBe(1);
    expect(other.meta?.sampleCounts).toEqual([1, 0]);
    // Prior-only CAT-PRIOR folds into Other in comparison period.
    expect(other.compareValues).toEqual([0, 900]);
    expect(other.compareTotal).toBe(900);
    // Plain list cannot express Other complement.
    expect(other.drill).toBeNull();

    // Exact integer cents reconciliation across current and prior buckets.
    const grand = series.find((s) => s.role === "rollup")!;
    const nonRollup = series.filter((s) => s.role !== "rollup");
    for (let i = 0; i < spine.buckets.length; i++) {
      expect(nonRollup.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)).toBe(
        grand.values[i],
      );
      expect(
        nonRollup.reduce((sum, s) => sum + (s.compareValues?.[i] ?? 0), 0),
      ).toBe(grand.compareValues?.[i]);
    }
  });

  it("tracks sign-specific distinct counts for gross and credits metrics", () => {
    const shares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        5000,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E2",
        "2025-01",
        -1200,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E3",
        "2025-02",
        -800,
        ["CAT-A", "Supplies"],
        ["VND-1", "Acme"],
        ["PRJ-1", "P1"],
      ),
    ];

    const dimensions: ExpensePlotDimension[] = ["spendingCategory"];
    const rows = aggregateSyntheticShares(shares, dimensions);

    const grossSeries = materializeExpensePivotSeries({
      plan: planExpensePivotTree({
        dimensions,
        metric: "expense.spending_gross",
        topN: 5,
        spine,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
      }),
      ctx: makeCtx({ metric: "expense.spending_gross", dimensions, spine }),
    });
    const grossCatA = grossSeries.find((s) => s.breakdownKey === "CAT-A")!;
    expect(grossCatA.values).toEqual([5000, 0]);
    expect(grossCatA.count).toBe(1);
    expect(grossCatA.meta?.sampleCounts).toEqual([1, 0]);

    const creditSeries = materializeExpensePivotSeries({
      plan: planExpensePivotTree({
        dimensions,
        metric: "expense.spending_credits",
        topN: 5,
        spine,
        compareSpine: null,
        currentRows: rows,
        previousRows: null,
      }),
      ctx: makeCtx({ metric: "expense.spending_credits", dimensions, spine }),
    });
    const creditCatA = creditSeries.find((s) => s.breakdownKey === "CAT-A")!;
    expect(creditCatA.values).toEqual([1200, 800]);
    expect(creditCatA.total).toBe(2000);
    expect(creditCatA.count).toBe(2);
    expect(creditCatA.meta?.sampleCounts).toEqual([1, 1]);
    expect(creditCatA.semanticTone).toBe("positive");
  });

  it("reuses single folded group count without emitting an extra Other SQL spec", () => {
    const shares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        5000,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E2",
        "2025-01",
        1000,
        ["CAT-2", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];
    const dimensions: ExpensePlotDimension[] = ["spendingCategory"];
    const plan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_net",
      topN: 1,
      spine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(shares, dimensions),
      previousRows: null,
    });

    expect(plan.otherCountSpecs).toHaveLength(0);
    const series = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_net",
        dimensions,
        topN: 1,
        spine,
      }),
    });
    const other = series.find((s) => s.role === "other")!;
    expect(other.count).toBe(1);
    expect(other.meta?.sampleCounts).toEqual([1, 0]);
    const isExpensePlotDimension = (
      value: string,
    ): value is ExpensePlotDimension =>
      Object.hasOwn(EXPENSE_GROUP_FILTER_IDS, value);
    const otherPath = (other.path ?? []).map((segment) => {
      if (!isExpensePlotDimension(segment.dimension)) {
        throw new Error(`Unexpected expense dimension: ${segment.dimension}`);
      }
      return {
        dimension: segment.dimension,
        key: segment.key,
      };
    });
    expect(encodeInternalPathKey(otherPath)).toBe(
      `spendingCategory=${OTHER_BUCKET}`,
    );
  });

  it("marks partial buckets in meta.quality and computes cumulative 0D series", () => {
    const partialSpine: TimeSpine = {
      ...spine,
      buckets: spine.buckets.map((b, i) => ({ ...b, isPartial: i === 1 })),
    };
    const shares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        1000,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E2",
        "2025-02",
        2500,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];
    const plan = planExpensePivotTree({
      dimensions: [],
      metric: "expense.spending_cumulative",
      topN: 7,
      spine: partialSpine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(shares, []),
      previousRows: null,
    });
    const [series] = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_cumulative",
        dimensions: [],
        spine: partialSpine,
      }),
    });
    expect(series!.values).toEqual([1000, 3500]);
    expect(series!.total).toBe(3500);
    expect(series!.count).toBe(2);
    expect(series!.meta?.sampleCounts).toEqual([1, 1]);
    expect(series!.meta?.quality).toEqual(["observed", "partial"]);
  });
});
