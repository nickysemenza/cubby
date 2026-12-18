import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  PLOT_METRIC_BY_ID,
  type PlotCompareMode,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotMetricDescriptor,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { AppError } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { OTHER_BUCKET, ROLLUP_BUCKET } from "../fold";
import { buildTimeSpine } from "../spine";
import type { PlotSourceContext } from "../types";
import {
  AI_UNTRUNCATED_PIVOT_TOP_N,
  type AiPlotDimension,
  type AiUsagePlotRow,
  buildAiPlotResult,
  runAiPlotSource,
} from "./ai";

type AiMetricId = "ai.charged_cost" | "ai.standard_cost" | "ai.calls_count";

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function makeCtx(params: {
  metric: AiMetricId;
  dateFrom?: string;
  dateTo?: string;
  granularity?: PlotGranularity;
  groupBy?: PlotGroupBy;
  dimensions?: PlotGroupBy[];
  topN?: number;
  compare?: PlotCompareMode;
  compareRange?: { dateFrom: string; dateTo: string } | null;
  supportsCompare?: boolean;
  queryCache?: Map<string, Promise<unknown>>;
}): PlotSourceContext {
  const dateFrom = params.dateFrom ?? "2026-01-01";
  const dateTo = params.dateTo ?? "2026-02-28";
  const granularity = params.granularity ?? "month";
  const compare = params.compare ?? "none";
  const compareRange = params.compareRange ?? null;
  const baseDescriptor = PLOT_METRIC_BY_ID.get(params.metric)!;
  const descriptor: PlotMetricDescriptor =
    params.supportsCompare === undefined
      ? baseDescriptor
      : { ...baseDescriptor, supportsCompare: params.supportsCompare };

  return {
    operationContext: {} as AuthenticatedOperationContext,
    dateFrom,
    dateTo,
    granularity,
    compare,
    compareRange,
    spine: buildTimeSpine(dateFrom, dateTo, granularity),
    compareSpine: compareRange
      ? buildTimeSpine(compareRange.dateFrom, compareRange.dateTo, granularity)
      : null,
    request: {
      metric: params.metric,
      groupBy: params.groupBy,
      dimensions: params.dimensions,
      topN: params.topN,
    },
    requestId: "s0",
    descriptor,
    seriesIndex: 0,
    queryCache: params.queryCache ?? new Map(),
  };
}

function makeRow(
  overrides: Partial<AiUsagePlotRow> & { day: string },
): AiUsagePlotRow {
  return {
    feature: "synth_chat",
    model: "synth_model_a",
    provider: "synth_provider_1",
    transport: "gateway",
    chargedCost: 0,
    standardCost: 0,
    count: 1,
    chargedUnpricedCount: 0,
    standardUnpricedCount: 0,
    ...overrides,
  };
}

function assertExactPivotReconciliation(
  series: readonly PlotSeriesOut[],
  bucketCount: number,
) {
  const grandTotals = series.filter(
    (s) => s.role === "rollup" && (!s.path || s.path.length === 0),
  );
  expect(grandTotals).toHaveLength(1);
  const grandTotal = grandTotals[0]!;
  expect(grandTotal.breakdownKey).toBe(ROLLUP_BUCKET);

  const leaves = series.filter((s) => s.role !== "rollup");
  expect(leaves.length).toBeGreaterThan(0);

  // Sum of plotted leaves must equal the unpathed grand total in every bucket and overall (no double count).
  const leafTotal = round4(
    leaves.reduce((sum, item) => sum + (item.total ?? 0), 0),
  );
  expect(leafTotal).toBe(round4(grandTotal.total ?? 0));

  for (let i = 0; i < bucketCount; i++) {
    const bucketSum = round4(
      leaves.reduce((sum, item) => sum + (item.values[i] ?? 0), 0),
    );
    expect(bucketSum).toBe(round4(grandTotal.values[i] ?? 0));
  }

  // Every pathed prefix subtotal must equal the sum of its direct children.
  const prefixSubtotals = series.filter(
    (s) => s.role === "rollup" && Boolean(s.path && s.path.length > 0),
  );
  for (const prefix of prefixSubtotals) {
    const prefixPath = prefix.path!;
    const directChildren = series.filter((candidate) => {
      const path = candidate.path;
      if (!path || path.length !== prefixPath.length + 1) return false;
      return prefixPath.every(
        (seg, idx) =>
          path[idx]?.dimension === seg.dimension && path[idx]?.key === seg.key,
      );
    });
    expect(directChildren.length).toBeGreaterThan(0);
    const childTotal = round4(
      directChildren.reduce((sum, child) => sum + (child.total ?? 0), 0),
    );
    expect(childTotal).toBe(round4(prefix.total ?? 0));

    for (let i = 0; i < bucketCount; i++) {
      const childBucketSum = round4(
        directChildren.reduce((sum, child) => sum + (child.values[i] ?? 0), 0),
      );
      expect(childBucketSum).toBe(round4(prefix.values[i] ?? 0));
    }
  }
}

const SYNTHETIC_PARITY_ROWS: AiUsagePlotRow[] = [
  makeRow({
    day: "2026-01-05",
    feature: "synth_triage",
    model: "synth_fast",
    provider: "synth_alpha",
    transport: "gateway",
    chargedCost: 1.25,
    standardCost: 2.5,
    count: 10,
  }),
  makeRow({
    day: "2026-01-12",
    feature: "synth_triage",
    model: "synth_pro",
    provider: "synth_alpha",
    transport: "direct",
    chargedCost: 3.125,
    standardCost: 3.125,
    count: 4,
  }),
  makeRow({
    day: "2026-01-19",
    feature: "synth_extract",
    model: "synth_fast",
    provider: "synth_beta",
    transport: "cache",
    chargedCost: 0.4,
    standardCost: 1.6,
    count: 8,
  }),
  makeRow({
    day: "2026-02-02",
    feature: "synth_extract",
    model: "synth_mini",
    provider: "synth_beta",
    transport: "unknown",
    chargedCost: 0.75,
    standardCost: 0.9,
    count: 5,
  }),
  makeRow({
    day: "2026-02-14",
    feature: "synth_rank",
    model: "synth_pro",
    provider: "synth_gamma",
    transport: "gateway",
    chargedCost: 2.0,
    standardCost: 2.2,
    count: 3,
  }),
  makeRow({
    day: "2026-02-20",
    feature: "",
    model: "synth_fast",
    provider: "synth_alpha",
    transport: "unknown",
    chargedCost: 0.5,
    standardCost: 0.6,
    count: 2,
  }),
  // Out-of-range row must be ignored.
  makeRow({
    day: "2025-12-31",
    feature: "synth_out_of_range",
    model: "synth_fast",
    provider: "synth_alpha",
    transport: "gateway",
    chargedCost: 99.0,
    standardCost: 99.0,
    count: 99,
  }),
];

describe("AI plot source multi-dimensional pivot", () => {
  it("supports ungrouped queries and single-dimension parity between groupBy and dimensions[]", () => {
    const ungrouped = buildAiPlotResult({
      ctx: makeCtx({ metric: "ai.charged_cost" }),
      currentRows: SYNTHETIC_PARITY_ROWS,
    });
    expect(ungrouped.warnings).toEqual([]);
    expect(ungrouped.series).toHaveLength(1);
    expect(ungrouped.series[0]).toMatchObject({
      id: "s0",
      role: "named",
      breakdownKey: null,
      values: [4.775, 3.25],
      total: 8.025,
      count: 32,
      meta: { sampleCounts: [22, 10] },
    });

    const viaGroupBy = buildAiPlotResult({
      ctx: makeCtx({
        metric: "ai.charged_cost",
        groupBy: "aiFeature",
        topN: 2,
      }),
      currentRows: SYNTHETIC_PARITY_ROWS,
    });
    const viaDimensions = buildAiPlotResult({
      ctx: makeCtx({
        metric: "ai.charged_cost",
        dimensions: ["aiFeature"],
        topN: 2,
      }),
      currentRows: SYNTHETIC_PARITY_ROWS,
    });
    expect(viaDimensions).toEqual(viaGroupBy);
    assertExactPivotReconciliation(viaGroupBy.series, 2);

    // Kept top-2 named + Other (1) + Unknown (preserved) + 1 unpathed grand total.
    expect(
      viaGroupBy.series.map((s) => [s.role, s.breakdownKey, s.total]),
    ).toEqual([
      ["named", "synth_triage", 4.375],
      ["named", "synth_rank", 2],
      ["other", OTHER_BUCKET, 1.15],
      ["unresolved", FILTER_NONE, 0.5],
      ["rollup", ROLLUP_BUCKET, 8.025],
    ]);
  });

  it("produces identical totals and zero double counts across all 3-dimension permutations for calls and costs", () => {
    const permutations: AiPlotDimension[][] = [
      ["aiFeature", "aiModel", "aiProvider"],
      ["aiFeature", "aiProvider", "aiModel"],
      ["aiModel", "aiFeature", "aiProvider"],
      ["aiModel", "aiProvider", "aiFeature"],
      ["aiProvider", "aiFeature", "aiModel"],
      ["aiProvider", "aiModel", "aiFeature"],
    ];

    const expectedByMetric: Record<
      AiMetricId,
      { total: number; buckets: number[]; count: number }
    > = {
      "ai.calls_count": { total: 32, buckets: [22, 10], count: 32 },
      "ai.charged_cost": { total: 8.025, buckets: [4.775, 3.25], count: 32 },
      "ai.standard_cost": { total: 10.925, buckets: [7.225, 3.7], count: 32 },
    };

    for (const metric of [
      "ai.calls_count",
      "ai.charged_cost",
      "ai.standard_cost",
    ] as const) {
      for (const dimensions of permutations) {
        const result = buildAiPlotResult({
          ctx: makeCtx({ metric, dimensions, topN: 2 }),
          currentRows: SYNTHETIC_PARITY_ROWS,
        });
        expect(result.warnings).toEqual([]);
        assertExactPivotReconciliation(result.series, 2);

        const grandTotal = result.series.find(
          (s) => s.role === "rollup" && (!s.path || s.path.length === 0),
        )!;
        expect(grandTotal.total).toBe(expectedByMetric[metric].total);
        expect(grandTotal.values).toEqual(expectedByMetric[metric].buckets);
        expect(grandTotal.count).toBe(expectedByMetric[metric].count);

        // Prefix subtotals exist at depth 1 and depth 2 with explicit dimension keys.
        const depth1Prefixes = result.series.filter(
          (s) => s.role === "rollup" && s.path?.length === 1,
        );
        const depth2Prefixes = result.series.filter(
          (s) => s.role === "rollup" && s.path?.length === 2,
        );
        expect(depth1Prefixes.length).toBeGreaterThan(0);
        expect(depth2Prefixes.length).toBeGreaterThan(0);
        for (const p of depth1Prefixes) {
          expect(p.path![0]!.dimension).toBe(dimensions[0]);
        }
        for (const p of depth2Prefixes) {
          expect(p.path![0]!.dimension).toBe(dimensions[0]);
          expect(p.path![1]!.dimension).toBe(dimensions[1]);
        }
      }
    }
  });

  it("handles unknown transport and nested Other/Unknown cleanly without recursing under Other", () => {
    const result = buildAiPlotResult({
      ctx: makeCtx({
        metric: "ai.charged_cost",
        dimensions: ["aiTransport", "aiFeature"],
        topN: 1,
      }),
      currentRows: SYNTHETIC_PARITY_ROWS,
    });

    assertExactPivotReconciliation(result.series, 2);

    // Top-1 transport is "gateway" ($3.25); "direct" ($3.125) and "cache" ($0.4) fold into Other (2);
    // "unknown" ($1.25) is preserved as unresolved prefix with its children expanded.
    const otherAtRoot = result.series.find(
      (s) =>
        s.role === "other" &&
        s.path?.length === 1 &&
        s.path[0]?.dimension === "aiTransport",
    );
    expect(otherAtRoot).toMatchObject({
      breakdownLabel: "Other (2)",
      values: [3.525, 0],
      total: 3.525,
      count: 12,
    });
    // Must not recurse under Other.
    expect(
      result.series.some(
        (s) => (s.path?.length ?? 0) > 1 && s.path?.[0]?.key === OTHER_BUCKET,
      ),
    ).toBe(false);

    // Unknown transport prefix subtotal + expanded children under Unknown.
    const unknownPrefix = result.series.find(
      (s) =>
        s.role === "rollup" &&
        s.path?.length === 1 &&
        s.path[0]?.key === FILTER_NONE,
    );
    expect(unknownPrefix).toMatchObject({
      breakdownLabel: "Unknown",
      values: [0, 1.25],
      total: 1.25,
      count: 7,
    });

    const unknownChildren = result.series.filter(
      (s) => s.path?.length === 2 && s.path[0]?.key === FILTER_NONE,
    );
    expect(
      unknownChildren.map((s) => [s.role, s.path?.[1]?.key, s.total]),
    ).toEqual([
      ["named", "synth_extract", 0.75],
      ["unresolved", FILTER_NONE, 0.5],
    ]);
  });

  it("respects catalog supportsCompare: skips compare when false, populates exact compare when true", async () => {
    const currentRange = { dateFrom: "2026-02-01", dateTo: "2026-02-28" };
    const priorRange = { dateFrom: "2026-01-01", dateTo: "2026-01-31" };

    const currentRows: AiUsagePlotRow[] = [
      makeRow({
        day: "2026-02-10",
        feature: "synth_alpha",
        model: "synth_m1",
        chargedCost: 2.0,
        count: 4,
      }),
      makeRow({
        day: "2026-02-12",
        feature: "synth_beta",
        model: "synth_m2",
        chargedCost: 1.0,
        count: 2,
      }),
    ];
    const priorRows: AiUsagePlotRow[] = [
      makeRow({
        day: "2026-01-10",
        feature: "synth_alpha",
        model: "synth_m1",
        chargedCost: 1.5,
        count: 3,
      }),
      makeRow({
        day: "2026-01-15",
        feature: "synth_prior_only",
        model: "synth_m3",
        chargedCost: 0.75,
        count: 1,
      }),
    ];

    // 1. Disabled descriptor (supportsCompare: false) must not query or populate compare.
    const cacheDisabled = new Map<string, Promise<unknown>>([
      [
        JSON.stringify(["ai", currentRange.dateFrom, currentRange.dateTo]),
        Promise.resolve(currentRows),
      ],
    ]);
    const disabledResult = await runAiPlotSource(
      makeCtx({
        metric: "ai.charged_cost",
        ...currentRange,
        granularity: "month",
        dimensions: ["aiFeature", "aiModel"],
        compare: "previous_period",
        compareRange: priorRange,
        supportsCompare: false,
        queryCache: cacheDisabled,
      }),
    );
    expect(
      disabledResult.series.every(
        (s) => s.compareValues === null && s.compareTotal === null,
      ),
    ).toBe(true);

    // 2. When catalog enables supportsCompare: true, compareValues and compareTotal reconcile.
    const cacheEnabled = new Map<string, Promise<unknown>>([
      [
        JSON.stringify(["ai", currentRange.dateFrom, currentRange.dateTo]),
        Promise.resolve(currentRows),
      ],
      [
        JSON.stringify(["ai", priorRange.dateFrom, priorRange.dateTo]),
        Promise.resolve(priorRows),
      ],
    ]);
    const enabledResult = await runAiPlotSource(
      makeCtx({
        metric: "ai.charged_cost",
        ...currentRange,
        granularity: "month",
        dimensions: ["aiFeature", "aiModel"],
        topN: 5,
        compare: "previous_period",
        compareRange: priorRange,
        queryCache: cacheEnabled,
      }),
    );
    assertExactPivotReconciliation(enabledResult.series, 1);

    const priorOnlyOther = enabledResult.series.find(
      (s) => s.role === "other" && s.path?.length === 1,
    );
    expect(priorOnlyOther).toMatchObject({
      breakdownLabel: "Other (prior only)",
      values: [0],
      total: 0,
      compareValues: [0.75],
      compareTotal: 0.75,
    });

    const grandTotal = enabledResult.series.find(
      (s) => s.role === "rollup" && !s.path?.length,
    )!;
    expect(grandTotal.total).toBe(3);
    expect(grandTotal.compareTotal).toBe(2.25);
    expect(grandTotal.compareValues).toEqual([2.25]);

    // Sum of non-rollup compareTotals equals grandTotal.compareTotal.
    const leaves = enabledResult.series.filter((s) => s.role !== "rollup");
    expect(
      round4(leaves.reduce((sum, s) => sum + (s.compareTotal ?? 0), 0)),
    ).toBe(2.25);
  });

  it("emits exact untruncated output for topN === 10000 and fails explicitly above 100000 cells", () => {
    // 25 distinct features across 2 months -> 26 series * 2 buckets = 52 cells (no Other).
    const rows25: AiUsagePlotRow[] = Array.from({ length: 25 }, (_, i) =>
      makeRow({
        day: i % 2 === 0 ? "2026-01-10" : "2026-02-10",
        feature: `synth_feat_${String(i).padStart(2, "0")}`,
        chargedCost: (i + 1) * 0.1,
        count: i + 1,
      }),
    );

    const untruncated = buildAiPlotResult({
      ctx: makeCtx({
        metric: "ai.charged_cost",
        dimensions: ["aiFeature"],
        topN: AI_UNTRUNCATED_PIVOT_TOP_N,
      }),
      currentRows: rows25,
    });
    expect(untruncated.series.some((s) => s.role === "other")).toBe(false);
    expect(untruncated.series.filter((s) => s.role === "named")).toHaveLength(
      25,
    );
    assertExactPivotReconciliation(untruncated.series, 2);

    // 100 daily buckets: 999 named + 1 grand total = 1000 series * 100 buckets = 100,000 cells (allowed).
    const dateFrom = "2026-01-01";
    const dateTo = "2026-04-10"; // 100 days inclusive
    const rows999: AiUsagePlotRow[] = Array.from({ length: 999 }, (_, i) =>
      makeRow({
        day: "2026-01-01",
        feature: `synth_cap_${String(i).padStart(4, "0")}`,
        count: 1,
      }),
    );
    const atCap = buildAiPlotResult({
      ctx: makeCtx({
        metric: "ai.calls_count",
        dateFrom,
        dateTo,
        granularity: "day",
        dimensions: ["aiFeature"],
        topN: AI_UNTRUNCATED_PIVOT_TOP_N,
      }),
      currentRows: rows999,
    });
    expect(atCap.series).toHaveLength(1000);

    // Adding 1 more distinct feature pushes it to 1001 series * 100 buckets = 100,100 cells -> explicit failure.
    const rows1000 = [
      ...rows999,
      makeRow({
        day: "2026-01-01",
        feature: "synth_cap_overflow",
        count: 1,
      }),
    ];
    let overflowError: unknown;
    try {
      buildAiPlotResult({
        ctx: makeCtx({
          metric: "ai.calls_count",
          dateFrom,
          dateTo,
          granularity: "day",
          dimensions: ["aiFeature"],
          topN: AI_UNTRUNCATED_PIVOT_TOP_N,
        }),
        currentRows: rows1000,
      });
    } catch (error) {
      overflowError = error;
    }
    expect(overflowError).toBeInstanceOf(AppError);
    expect(overflowError).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("100,000-cell limit"),
    });
  });
});
