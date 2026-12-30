import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  apportionExpenseSharesForParties,
  apportionSharesAcrossParties,
} from "~/domains/expense/server/repo/flow-sankey";
import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";
import { AppError } from "~/server/errors/app-error";

import type {
  ExpensePlotDimension,
  ExpensePlotMetricId,
} from "./expense-drill";
import {
  EXACT_PIVOT_TOP_N,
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
  future?: boolean;
  suggested?: boolean;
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
      futureIds: Set<string>;
      suggested?: { grossCents: number; creditsCents: number };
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
        futureIds: new Set(),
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
    if (share.suggested) {
      entry.suggested ??= { grossCents: 0, creditsCents: 0 };
      entry.suggested.grossCents += Math.max(share.attributedCents, 0);
      entry.suggested.creditsCents += Math.max(-share.attributedCents, 0);
    }
    if (share.unpriced) {
      entry.unpricedIds.add(share.expenseId);
    }
    if (share.future) {
      entry.futureIds.add(share.expenseId);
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
    futureCount: entry.futureIds.size,
    suggested: entry.suggested,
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
  beneficiary: [string, string] = ["LPY-HH", "Household"],
  funder: [string, string] = ["LPY-M1", "Alex"],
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
      beneficiary: { key: beneficiary[0], label: beneficiary[1] },
      funder: { key: funder[0], label: funder[1] },
    },
  };
}

describe("expense pivot engine", () => {
  const spine = buildTimeSpine("2025-01-01", "2025-02-28", "month");
  const priorSpine = buildTimeSpine("2024-11-01", "2024-12-31", "month");

  it("carries suggested cents into category totals, their Other and the grand total", () => {
    const line = (
      id: string,
      cents: number,
      cat: string,
      suggested = false,
    ) => ({
      ...share(
        id,
        "2025-01",
        cents,
        [cat, cat],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      suggested,
    });
    const shares = [
      line("E1", 9000, "CAT-1", true),
      line("E2", 1000, "CAT-1"),
      line("E3", 2000, "CAT-2", true),
      line("E4", -500, "CAT-2", true),
      line("E5", 1000, "CAT-3"),
    ];
    const run = (
      dimensions: ExpensePlotDimension[],
      metric: ExpensePlotMetricId,
      topN = 1,
    ) =>
      new Map(
        materializeExpensePivotSeries({
          plan: planExpensePivotTree({
            dimensions,
            metric,
            topN,
            spine,
            compareSpine: null,
            currentRows: aggregateSyntheticShares(shares, dimensions),
            previousRows: null,
          }),
          ctx: makeCtx({ metric, dimensions, topN, spine }),
          otherCounts: new Map(),
        }).map((series) => [series.breakdownKey, series.meta?.suggestedCents]),
      );

    const net = run(["spendingCategory"], "expense.spending_net");
    expect(net.get("CAT-1")).toBe(9000);
    expect(net.get(OTHER_BUCKET)).toBe(1500);
    expect(net.get(ROLLUP_BUCKET)).toBe(10500);
    const all = run(["spendingCategory"], "expense.spending_net", 10);
    expect(all.has("CAT-3")).toBe(true);
    expect(all.get("CAT-3")).toBeUndefined();
    const credits = run(["spendingCategory"], "expense.spending_credits", 10);
    expect(credits.get("CAT-2")).toBe(500);
    expect(credits.get(ROLLUP_BUCKET)).toBe(500);
  });

  it("flags a comparison total that includes suggestions the current one lacks", () => {
    const line = (
      id: string,
      month: string,
      cat: string,
      suggested = false,
    ) => ({
      ...share(id, month, 1000, [cat, cat], ["VND-1", "V1"], ["PRJ-1", "P1"]),
      suggested,
    });
    const flags = (
      dimensions: ExpensePlotDimension[],
      prior: SyntheticShare[],
    ) =>
      materializeExpensePivotSeries({
        plan: planExpensePivotTree({
          dimensions,
          metric: "expense.spending_net",
          topN: 1,
          spine,
          compareSpine: priorSpine,
          currentRows: aggregateSyntheticShares(
            [
              line("E1", "2025-01", "CAT-1"),
              line("E2", "2025-01", "CAT-1"),
              line("E3", "2025-01", "CAT-2"),
            ],
            dimensions,
          ),
          previousRows: aggregateSyntheticShares(prior, dimensions),
        }),
        ctx: makeCtx({
          metric: "expense.spending_net",
          dimensions,
          topN: 1,
          spine,
          compareSpine: priorSpine,
        }),
        otherCounts: new Map(),
      }).flatMap(({ breakdownKey, meta }) => {
        expect(meta?.suggestedCents).toBeUndefined();
        return meta?.compareSuggested ? [breakdownKey] : [];
      });

    const kept = [
      line("P1", "2024-11", "CAT-1", true),
      line("P2", "2024-11", "CAT-2"),
    ];
    expect(flags(["spendingCategory"], kept)).toEqual(["CAT-1", ROLLUP_BUCKET]);
    // The subtotal, its leaf and the grand total.
    expect(flags(["spendingCategory", "vendor"], kept)).toEqual([
      "spendingCategory=CAT-1",
      "spendingCategory=CAT-1|vendor=VND-1",
      ROLLUP_BUCKET,
    ]);
    // A folded category, and one the current period does not have at all.
    for (const cat of ["CAT-2", "CAT-9"])
      expect(
        flags(["spendingCategory"], [line("P1", "2024-11", cat, true)]),
      ).toEqual([OTHER_BUCKET, ROLLUP_BUCKET]);
    expect(
      flags(["spendingCategory"], [line("P1", "2024-11", "CAT-1")]),
    ).toEqual([]);
  });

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
    expect(other.path).toEqual([
      {
        dimension: "spendingCategory",
        key: OTHER_BUCKET,
        label: "Other (1)",
      },
    ]);
  });

  it("emits exact Other for non-zero root bucket residuals even without named children", () => {
    const plan = planExpensePivotTree({
      dimensions: ["spendingCategory"],
      metric: "expense.spending_net",
      topN: 7,
      spine,
      compareSpine: null,
      currentRows: [
        {
          depth: 0,
          bucketKey: "2025-01",
          keys: [],
          labels: [],
          grossCents: 1,
          creditsCents: 0,
          netCents: 1,
          grossCount: 1,
          creditsCount: 0,
          netCount: 1,
          unpricedCount: 0,
        },
        {
          depth: 0,
          bucketKey: "2025-02",
          keys: [],
          labels: [],
          grossCents: 0,
          creditsCents: -1,
          netCents: -1,
          grossCount: 0,
          creditsCount: 1,
          netCount: 1,
          unpricedCount: 0,
        },
        {
          depth: 0,
          bucketKey: null,
          keys: [],
          labels: [],
          grossCents: 1,
          creditsCents: -1,
          netCents: 0,
          grossCount: 1,
          creditsCount: 1,
          netCount: 2,
          unpricedCount: 0,
        },
      ],
      previousRows: null,
    });

    const series = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_net",
        dimensions: ["spendingCategory"],
        topN: 7,
        spine,
      }),
    });
    const other = series.find((s) => s.role === "other");
    const rollup = series.find((s) => s.role === "rollup");
    expect(other).toMatchObject({
      breakdownKey: OTHER_BUCKET,
      values: [1, -1],
      total: 0,
    });
    expect(rollup?.values).toEqual([1, -1]);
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

  it("includes zero-netting groups in Other and emits an exact Other lookup (#7)", () => {
    const shares: SyntheticShare[] = [
      share(
        "E1",
        "2025-01",
        10000,
        ["CAT-A", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E2",
        "2025-01",
        5000,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      // CAT-C nets to zero (+$10 / -$10) in the same month.
      share(
        "E3",
        "2025-01",
        1000,
        ["CAT-C", "Gamma"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E4",
        "2025-01",
        -1000,
        ["CAT-C", "Gamma"],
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

    // Both CAT-B and zero-netting CAT-C fold into Other, requiring an exact lookup.
    expect(plan.otherCountSpecs).toHaveLength(1);
    expect(plan.otherCountSpecs[0]!.excludedKeys).toEqual(["CAT-A"]);

    const otherCounts = new Map<string, ExpenseOtherCountResult>([
      [
        plan.otherCountSpecs[0]!.otherId,
        {
          totalCount: 3,
          bucketCounts: [3, 0],
          grossCents: 6000,
          creditsCents: 1000,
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
      }),
      otherCounts,
      today: "2025-06-01",
    });

    const other = series.find((s) => s.role === "other")!;
    expect(other.breakdownLabel).toBe("Other (2)");
    expect(other.total).toBe(5000);
    expect(other.count).toBe(3);
    expect(other.meta?.grossCents).toBe(6000);
    expect(other.meta?.creditsCents).toBe(1000);

    // When only a zero-netting group is folded, Other still appears without extra SQL.
    const soloZeroPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_net",
      topN: 1,
      spine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(
        [shares[0]!, shares[2]!, shares[3]!],
        dimensions,
      ),
      previousRows: null,
    });
    expect(soloZeroPlan.otherCountSpecs).toHaveLength(0);
    const soloZeroSeries = materializeExpensePivotSeries({
      plan: soloZeroPlan,
      ctx: makeCtx({
        metric: "expense.spending_net",
        dimensions,
        topN: 1,
        spine,
      }),
      today: "2025-06-01",
    });
    const soloOther = soloZeroSeries.find((s) => s.role === "other")!;
    expect(soloOther.breakdownLabel).toBe("Other (1)");
    expect(soloOther.total).toBe(0);
    expect(soloOther.count).toBe(2);
    expect(soloOther.meta?.grossCents).toBe(1000);
    expect(soloOther.meta?.creditsCents).toBe(1000);

    // Gross metric ignores credit-only groups with zero gross activity.
    const grossPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_gross",
      topN: 1,
      spine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(
        [shares[0]!, shares[1]!, shares[3]!],
        dimensions,
      ),
      previousRows: null,
    });
    expect(grossPlan.otherCountSpecs).toHaveLength(0);
    const grossSeries = materializeExpensePivotSeries({
      plan: grossPlan,
      ctx: makeCtx({
        metric: "expense.spending_gross",
        dimensions,
        topN: 1,
        spine,
      }),
      today: "2025-06-01",
    });
    const grossOther = grossSeries.find((s) => s.role === "other")!;
    expect(grossOther.breakdownLabel).toBe("Other (1)");
    expect(grossOther.total).toBe(5000);
    expect(grossOther.count).toBe(1);
  });

  it("preserves prior-only groups in expense.spending_count comparisons (#8)", () => {
    const dimensions: ExpensePlotDimension[] = ["spendingCategory"];
    const currentShares: SyntheticShare[] = [
      share(
        "C1",
        "2025-01",
        2000,
        ["CAT-A", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];
    const singlePriorShares: SyntheticShare[] = [
      share(
        "P1",
        "2024-11",
        1000,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "P2",
        "2024-11",
        1000,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "P3",
        "2024-12",
        1000,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];

    // Single prior-only group resolves directly without an extra compare SQL lookup.
    const singlePlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_count",
      topN: 7,
      spine,
      compareSpine: priorSpine,
      currentRows: aggregateSyntheticShares(currentShares, dimensions),
      previousRows: aggregateSyntheticShares(singlePriorShares, dimensions),
    });
    expect(singlePlan.compareOtherCountSpecs).toHaveLength(0);

    const singleSeries = materializeExpensePivotSeries({
      plan: singlePlan,
      ctx: makeCtx({
        metric: "expense.spending_count",
        dimensions,
        topN: 7,
        spine,
        compareSpine: priorSpine,
      }),
      today: "2025-06-01",
    });
    const singleOther = singleSeries.find((s) => s.role === "other")!;
    expect(singleOther.breakdownLabel).toBe("Other (prior only)");
    expect(singleOther.total).toBe(0);
    expect(singleOther.compareTotal).toBe(3);
    expect(singleOther.compareValues).toEqual([2, 1]);

    // Multiple prior-only groups emit a compareOtherCountSpecs lookup for exact distinct count.
    const multiPriorShares: SyntheticShare[] = [
      share(
        "P1",
        "2024-11",
        1000,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      // P2 spans CAT-B and CAT-C -> distinct prior Other count is 2, not 3.
      share(
        "P2",
        "2024-11",
        500,
        ["CAT-B", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "P2",
        "2024-11",
        500,
        ["CAT-C", "Gamma"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];

    const multiPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_count",
      topN: 7,
      spine,
      compareSpine: priorSpine,
      currentRows: aggregateSyntheticShares(currentShares, dimensions),
      previousRows: aggregateSyntheticShares(multiPriorShares, dimensions),
    });
    expect(multiPlan.compareOtherCountSpecs).toHaveLength(1);
    expect(multiPlan.compareOtherCountSpecs[0]!.excludedKeys).toEqual([
      "CAT-A",
    ]);

    const compareOtherCounts = new Map<string, ExpenseOtherCountResult>([
      [
        multiPlan.compareOtherCountSpecs[0]!.otherId,
        {
          totalCount: 2,
          bucketCounts: [2, 0],
          grossCents: 2000,
          creditsCents: 0,
          unpricedCount: 0,
        },
      ],
    ]);

    const multiSeries = materializeExpensePivotSeries({
      plan: multiPlan,
      ctx: makeCtx({
        metric: "expense.spending_count",
        dimensions,
        topN: 7,
        spine,
        compareSpine: priorSpine,
      }),
      compareOtherCounts,
      today: "2025-06-01",
    });
    const multiOther = multiSeries.find((s) => s.role === "other")!;
    expect(multiOther.breakdownLabel).toBe("Other (prior only)");
    expect(multiOther.compareTotal).toBe(2);
    expect(multiOther.compareValues).toEqual([2, 0]);

    // When current period is completely empty, prior parent count is exact with 0 SQL lookups.
    const emptyCurrentPlan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_count",
      topN: 7,
      spine,
      compareSpine: priorSpine,
      currentRows: [],
      previousRows: aggregateSyntheticShares(multiPriorShares, dimensions),
    });
    expect(emptyCurrentPlan.compareOtherCountSpecs).toHaveLength(0);
    const emptyCurrentSeries = materializeExpensePivotSeries({
      plan: emptyCurrentPlan,
      ctx: makeCtx({
        metric: "expense.spending_count",
        dimensions,
        topN: 7,
        spine,
        compareSpine: priorSpine,
      }),
      today: "2025-06-01",
    });
    expect(
      emptyCurrentSeries.find((s) => s.role === "other")?.compareTotal,
    ).toBe(2);
  });

  it("budgets depth before extra SQL and tree materialization, caps cells and Other lookups, and honors exactPivot without folding (#5)", () => {
    const dimensions: ExpensePlotDimension[] = [
      "spendingCategory",
      "vendor",
      "project",
    ];
    const denseShares: SyntheticShare[] = [];
    for (let c = 0; c < 10; c++) {
      for (let v = 0; v < 10; v++) {
        for (let p = 0; p < 10; p++) {
          denseShares.push(
            share(
              `E-${c}-${v}-${p}`,
              "2025-01",
              100 + c * 10 + v + p,
              [`CAT-${c}`, `Cat ${c}`],
              [`VND-${v}`, `Vendor ${v}`],
              [`PRJ-${p}`, `Project ${p}`],
            ),
          );
        }
      }
    }
    const denseRows = aggregateSyntheticShares(denseShares, dimensions);

    // 1. Exceeds an explicitly bounded Other lookups (topN=7 -> 1 + 7 + 49 = 57 > 50).
    let otherErr: unknown;
    try {
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 7,
        spine,
        compareSpine: null,
        bounds: { maxOtherLookups: 50 },
        currentRows: denseRows,
        previousRows: null,
      });
    } catch (err) {
      otherErr = err;
    }
    expect(otherErr).toBeInstanceOf(AppError);
    expect((otherErr as AppError).reason).toBe("CONSTRAINT_VIOLATION");
    expect((otherErr as AppError).message).toMatch(/Other-group lookups/i);
    expect((otherErr as AppError).message).toMatch(/Lower topN/i);

    // 2. Exceeds 100,000-cell cap across a wide spine (topN=10 -> 0 Other lookups, 1,111 series x 240 buckets > 100,000; never silently truncates).
    const wideSpine = buildTimeSpine("2010-01-01", "2029-12-31", "month");
    expect(wideSpine.buckets.length).toBe(240);
    let cellErr: unknown;
    try {
      planExpensePivotTree({
        dimensions,
        metric: "expense.spending_net",
        topN: 10,
        spine: wideSpine,
        compareSpine: null,
        currentRows: denseRows,
        previousRows: null,
      });
    } catch (err) {
      cellErr = err;
    }
    expect(cellErr).toBeInstanceOf(AppError);
    expect((cellErr as AppError).reason).toBe("CONSTRAINT_VIOLATION");
    expect((cellErr as AppError).message).toMatch(/100,000-cell limit/i);

    // 3. Exact pivot mode (topN = 10000) avoids folding when within cell cap.
    const exactShares: SyntheticShare[] = Array.from({ length: 30 }, (_, i) =>
      share(
        `EX-${i}`,
        "2025-01",
        (30 - i) * 100,
        [`CAT-${String(i).padStart(2, "0")}`, `Category ${i}`],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    );
    const exactPlan = planExpensePivotTree({
      dimensions: ["spendingCategory"],
      metric: "expense.spending_net",
      topN: EXACT_PIVOT_TOP_N,
      spine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(exactShares, ["spendingCategory"]),
      previousRows: null,
    });
    expect(exactPlan.otherCountSpecs).toHaveLength(0);
    expect(exactPlan.entries.filter((e) => e.role === "other")).toHaveLength(0);
    expect(exactPlan.entries.filter((e) => e.role === "named")).toHaveLength(
      30,
    );

    // 4. Exact pivot mode refuses with explicit remedy if it exceeds cell cap (never folds or truncates).
    let exactErr: unknown;
    try {
      planExpensePivotTree({
        dimensions: ["spendingCategory"],
        metric: "expense.spending_net",
        topN: EXACT_PIVOT_TOP_N,
        spine,
        compareSpine: null,
        currentRows: aggregateSyntheticShares(exactShares, [
          "spendingCategory",
        ]),
        previousRows: null,
        bounds: { maxCells: 20 },
      });
    } catch (err) {
      exactErr = err;
    }
    expect(exactErr).toBeInstanceOf(AppError);
    expect((exactErr as AppError).reason).toBe("CONSTRAINT_VIOLATION");
    expect((exactErr as AppError).message).toMatch(/Turn off exact pivot/i);
  });

  it("derives meta.quality from future buckets, included commitments, unpriced expenses, and clamped ranges (#12)", () => {
    // Clamped mid-month range: Jan 15 .. May 10, with today = Apr 15.
    // Buckets: Jan (clamped -> partial), Feb (observed unless unpriced/future), Mar (observed), Apr (isPartial -> partial), May (future -> projected).
    const clampedSpine = buildTimeSpine(
      "2025-01-15",
      "2025-05-10",
      "month",
      "2025-04-15",
    );
    const shares: SyntheticShare[] = [
      // Jan: normal expense in clamped month
      share(
        "E1",
        "2025-01",
        1000,
        ["CAT-1", "Alpha"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      // Feb: unpriced expense -> partial
      {
        ...share(
          "E2",
          "2025-02",
          0,
          ["CAT-1", "Alpha"],
          ["VND-1", "V1"],
          ["PRJ-1", "P1"],
        ),
        unpriced: true,
      },
      // Mar: included future commitment -> projected
      {
        ...share(
          "E3",
          "2025-03",
          2500,
          ["CAT-1", "Alpha"],
          ["VND-1", "V1"],
          ["PRJ-1", "P1"],
        ),
        future: true,
      },
      // Clean category in Feb and Mar only -> observed in Feb and Mar
      share(
        "E4",
        "2025-02",
        500,
        ["CAT-2", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
      share(
        "E5",
        "2025-03",
        500,
        ["CAT-2", "Beta"],
        ["VND-1", "V1"],
        ["PRJ-1", "P1"],
      ),
    ];

    const dimensions: ExpensePlotDimension[] = ["spendingCategory"];
    const plan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_net",
      topN: 7,
      spine: clampedSpine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(shares, dimensions),
      previousRows: null,
    });
    const series = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_net",
        dimensions,
        spine: clampedSpine,
      }),
      today: "2025-04-15",
    });

    const cat1 = series.find((s) => s.breakdownKey === "CAT-1")!;
    const cat2 = series.find((s) => s.breakdownKey === "CAT-2")!;
    const grand = series.find((s) => s.role === "rollup")!;

    expect(cat1.meta?.quality).toEqual([
      "partial", // Jan clamped by dateFrom=2025-01-15
      "partial", // Feb has unpriced expense
      "projected", // Mar has included future commitment
      "partial", // Apr is current in-progress month
      "projected", // May starts after today (2025-04-15)
    ]);
    expect(cat2.meta?.quality).toEqual([
      "partial", // Jan clamped
      "observed", // Feb clean
      "observed", // Mar clean
      "partial", // Apr in-progress
      "projected", // May future
    ]);
    expect(grand.meta?.quality).toEqual([
      "partial",
      "partial",
      "projected",
      "partial",
      "projected",
    ]);

    // Cumulative series carries uncertainty forward.
    const cumPlan = planExpensePivotTree({
      dimensions: [],
      metric: "expense.spending_cumulative",
      topN: 7,
      spine: clampedSpine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares([shares[3]!, shares[4]!], []),
      previousRows: null,
    });
    const [cumSeries] = materializeExpensePivotSeries({
      plan: cumPlan,
      ctx: makeCtx({
        metric: "expense.spending_cumulative",
        dimensions: [],
        spine: clampedSpine,
      }),
      today: "2025-04-15",
    });
    expect(cumSeries!.meta?.quality).toEqual([
      "partial", // Jan clamped
      "partial", // carries forward Jan clamped partial
      "partial", // carries forward
      "partial",
      "projected",
    ]);
  });

  it("accumulates running cumulative values for grouped expense.spending_cumulative series", () => {
    const cumSpine = buildTimeSpine("2025-01-01", "2025-03-31", "month");
    const makePartyShare = (
      expenseId: string,
      bucketKey: string,
      attributedCents: number,
      partyKey: string,
      partyLabel: string,
    ): SyntheticShare =>
      share(
        expenseId,
        bucketKey,
        attributedCents,
        ["CAT-1", "Food"],
        ["VND-1", "Market"],
        ["PRJ-1", "Home"],
        ["opex", "opex"],
        ["__unallocated__", "Unallocated"],
        [partyKey, partyLabel],
        [partyKey, partyLabel],
      );
    const shares: SyntheticShare[] = [
      makePartyShare("E1", "2025-01", 100, "LPY-A", "Alex"),
      makePartyShare("E2", "2025-02", 200, "LPY-A", "Alex"),
      makePartyShare("E3", "2025-01", 50, "LPY-B", "Blair"),
      makePartyShare("E4", "2025-03", 75, "LPY-B", "Blair"),
      makePartyShare("E5", "2025-01", 20, "LPY-C", "Casey"),
      makePartyShare("E6", "2025-02", 30, "LPY-C", "Casey"),
    ];

    const dimensions: ExpensePlotDimension[] = ["beneficiary"];
    const plan = planExpensePivotTree({
      dimensions,
      metric: "expense.spending_cumulative",
      topN: 1,
      spine: cumSpine,
      compareSpine: null,
      currentRows: aggregateSyntheticShares(shares, dimensions),
      previousRows: null,
    });
    const series = materializeExpensePivotSeries({
      plan,
      ctx: makeCtx({
        metric: "expense.spending_cumulative",
        dimensions,
        spine: cumSpine,
        topN: 1,
      }),
      today: "2025-06-01",
    });

    const alex = series.find((s) => s.breakdownKey === "LPY-A")!;
    const other = series.find((s) => s.role === "other")!;

    expect(alex.values).toEqual([100, 300, 300]);
    expect(alex.total).toBe(300);
    // Blair (50, 0, 75) + Casey (20, 30, 0) -> monthly [70, 30, 75] -> cumulative [70, 100, 175]
    expect(other.values).toEqual([70, 100, 175]);
    expect(other.total).toBe(175);
  });

  it("apportions multi-share expenses across parties with sign preservation and exact marginals", () => {
    // Alabama-paradox counterexample: 3¢ + 1¢ with weights [3, 3, 1].
    // Whole-expense largest-remainder is [2, 2, 0]; no share may manufacture negative cents.
    const pos = apportionSharesAcrossParties([3n, 1n], [3n, 3n, 1n]);
    expect(pos).toEqual([
      [2n, 1n, 0n],
      [0n, 1n, 0n],
    ]);

    // Negative credit mirror: -3¢ + -1¢ never manufactures positive cents.
    const neg = apportionSharesAcrossParties([-3n, -1n], [3n, 3n, 1n]);
    expect(neg).toEqual([
      [-2n, -1n, 0n],
      [0n, -1n, 0n],
    ]);

    // Two 1¢ shares with weights [1, 2]: exact party totals [1, 1] and share totals [1, 1].
    expect(apportionSharesAcrossParties([1n, 1n], [1n, 2n])).toEqual([
      [1n, 0n],
      [0n, 1n],
    ]);

    // Zero-cent share alongside positive share stays 0.
    expect(apportionSharesAcrossParties([5n, 0n], [1n, 1n])).toEqual([
      [3n, 2n],
      [0n, 0n],
    ]);
  });

  it("redistributes only Household's awarded share cells on effective split without shifting guest cents across categories", () => {
    const members = [
      { key: "LPY-A", label: "Alex" },
      { key: "LPY-B", label: "Blair" },
    ];

    // 3¢ split 8:7 awards Guest 2¢ and Household 1¢.
    const rawParties3 = [
      { key: "LPY-GUEST", label: "Guest", kind: "guest", weight: 8n },
      { key: "LPY-HH", label: "Household", kind: "household", weight: 7n },
    ];
    const sumVisible = (
      res: ReturnType<typeof apportionExpenseSharesForParties>,
    ) =>
      res.parts.map((row) =>
        row.reduce(
          (sum, cents, idx) =>
            res.parties[idx]?.kind === "guest" ? sum : sum + cents,
          0n,
        ),
      );
    expect(
      sumVisible(apportionExpenseSharesForParties([3n], rawParties3, [])),
    ).toEqual([1n]);
    expect(
      sumVisible(apportionExpenseSharesForParties([3n], rawParties3, members)),
    ).toEqual([1n]);

    // 2¢ with two 1¢ shares and equal Guest/Household weights: expanding Household
    // across members sorting before Guest must keep visible per-share cents [0, 1].
    const rawParties2 = [
      { key: "LPY-GUEST", label: "Guest", kind: "guest", weight: 1n },
      { key: "LPY-HH", label: "Household", kind: "household", weight: 1n },
    ];
    expect(
      sumVisible(apportionExpenseSharesForParties([1n, 1n], rawParties2, [])),
    ).toEqual([0n, 1n]);
    expect(
      sumVisible(
        apportionExpenseSharesForParties([1n, 1n], rawParties2, members),
      ),
    ).toEqual([0n, 1n]);
    // Symmetric for refunds.
    expect(
      sumVisible(
        apportionExpenseSharesForParties([-1n, -1n], rawParties2, members),
      ),
    ).toEqual([0n, -1n]);
  });
});
