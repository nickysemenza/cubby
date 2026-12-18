import { describe, expect, it } from "vite-plus/test";

import { PLOT_METRICS } from "./plot";
import {
  PLOT_FORMULA_MAX_DEPTH,
  PLOT_FORMULA_MAX_NODES,
  formatFormulaExpression,
  plotFormulaExpressionSchema,
  plotFormulaSeriesOutSchema,
  type PlotFormulaRequest,
} from "./plot-formula";
import {
  evaluatePlotFormula,
  validateFormulaRequest,
  type PlotFormulaSeriesDescriptor,
  type PlotFormulaSourceSeries,
} from "./plot-formula-eval";
import {
  PLOT_FORMULA_STARTERS,
  SHIPPED_PLOT_STARTERS,
  decodeStarterUrlState,
  encodeStarterUrlState,
  filterPlotStarters,
  validateStartersAgainstMetrics,
} from "./plot-formula-starters";

function makeSeries(
  overrides: Partial<PlotFormulaSourceSeries> & {
    requestId: string;
    values: (number | null)[];
  },
): PlotFormulaSourceSeries {
  return {
    id: overrides.id ?? `${overrides.requestId}:series`,
    requestId: overrides.requestId,
    metric: overrides.metric ?? "expense.spending_net",
    label: overrides.label ?? "Net spending",
    unit: overrides.unit ?? "currency_cents",
    missingPolicy: overrides.missingPolicy ?? "zero",
    aggregation: overrides.aggregation ?? "sum",
    role: overrides.role ?? "named",
    additive: overrides.additive ?? true,
    countNoun: overrides.countNoun ?? ["expense", "expenses"],
    breakdownKey: overrides.breakdownKey ?? null,
    breakdownLabel: overrides.breakdownLabel ?? null,
    path: overrides.path,
    values: overrides.values,
    compareValues: overrides.compareValues ?? null,
    total:
      overrides.total !== undefined
        ? overrides.total
        : overrides.values.reduce<number>((acc, v) => acc + (v ?? 0), 0),
    compareTotal: overrides.compareTotal ?? null,
    count: overrides.count ?? overrides.values.filter((v) => v !== null).length,
  };
}

describe("plotFormulaExpressionSchema", () => {
  it("accepts a valid bounded flat expression referencing earlier nodes", () => {
    const parsed = plotFormulaExpressionSchema.parse({
      nodes: [
        { op: "ref", requestId: "credits", label: "Credits" },
        { op: "abs", input: 0 },
        { op: "ref", requestId: "gross", label: "Gross spend" },
        {
          op: "ratio",
          numerator: 1,
          denominator: 2,
          mode: "ratio_of_sums",
          scale: "percent",
        },
      ],
      root: 3,
    });
    expect(formatFormulaExpression(parsed)).toBe(
      "(|Credits| ÷ Gross spend%, ratio of sums)",
    );
  });

  it("rejects self-references and forward node indexes", () => {
    const selfRef = plotFormulaExpressionSchema.safeParse({
      nodes: [{ op: "abs", input: 0 }],
    });
    expect(selfRef.success).toBe(false);

    const forwardRef = plotFormulaExpressionSchema.safeParse({
      nodes: [
        { op: "add", left: 1, right: 2 },
        { op: "const", value: 1 },
        { op: "const", value: 2 },
      ],
    });
    expect(forwardRef.success).toBe(false);
  });

  it("rejects expressions exceeding max depth or max node count", () => {
    // Build a chain of depth PLOT_FORMULA_MAX_DEPTH + 1 (leaf + MAX_DEPTH unary ops).
    const deepNodes = [
      { op: "const" as const, value: 1 },
      ...Array.from({ length: PLOT_FORMULA_MAX_DEPTH }, (_, i) => ({
        op: "abs" as const,
        input: i,
      })),
    ];
    expect(
      plotFormulaExpressionSchema.safeParse({ nodes: deepNodes }).success,
    ).toBe(false);

    const tooManyNodes = Array.from(
      { length: PLOT_FORMULA_MAX_NODES + 1 },
      () => ({ op: "const" as const, value: 1 }),
    );
    expect(
      plotFormulaExpressionSchema.safeParse({ nodes: tooManyNodes }).success,
    ).toBe(false);
  });

  it("rejects duplicate grouping dimensions in groupPath", () => {
    const res = plotFormulaExpressionSchema.safeParse({
      nodes: [
        {
          op: "ref",
          requestId: "shipments",
          groupPath: [
            { dimension: "carrier", key: "carrier-a" },
            { dimension: "carrier", key: "carrier-b" },
          ],
        },
      ],
    });
    expect(res.success).toBe(false);
  });
});

describe("evaluatePlotFormula", () => {
  it("distinguishes ratio_of_sums from average_of_ratios and identifies numerator/denominator drills", () => {
    // Bucket 0: 10 / 100 = 10%, Bucket 1: 90 / 900 = 10%, Bucket 2: 50 / 100 = 50%
    // Ratio of sums: (10 + 90 + 50) / (100 + 900 + 100) = 150 / 1100 = 13.6363...%
    // Average of ratios: (10 + 10 + 50) / 3 = 23.3333...%
    const num = makeSeries({
      requestId: "credits",
      metric: "expense.spending_credits",
      label: "Credits",
      values: [-10, -90, -50],
    });
    const den = makeSeries({
      requestId: "gross",
      metric: "expense.spending_gross",
      label: "Gross spend",
      values: [100, 900, 100],
    });

    const ratioOfSumsReq: PlotFormulaRequest = {
      id: "refund-rate-sums",
      label: "Refund rate",
      expression: {
        nodes: [
          { op: "ref", requestId: "credits" },
          { op: "abs", input: 0 },
          { op: "ref", requestId: "gross" },
          {
            op: "ratio",
            numerator: 1,
            denominator: 2,
            mode: "ratio_of_sums",
            scale: "percent",
          },
        ],
        root: 3,
      },
    };
    const sumsOut = evaluatePlotFormula(ratioOfSumsReq, {
      bucketCount: 3,
      granularity: "month",
      series: [num, den],
    });
    expect(plotFormulaSeriesOutSchema.safeParse(sumsOut).success).toBe(true);
    expect(sumsOut.unit).toBe("percent");
    expect(sumsOut.values).toEqual([10, 10, 50]);
    expect(sumsOut.total).toBeCloseTo((150 / 1100) * 100, 5);
    expect(sumsOut.formula.status).toBe("ok");
    expect(sumsOut.formula.dependencies).toEqual([
      expect.objectContaining({
        requestId: "credits",
        role: "numerator",
        status: "ok",
      }),
      expect.objectContaining({
        requestId: "gross",
        role: "denominator",
        status: "ok",
      }),
    ]);

    const avgOfRatiosOut = evaluatePlotFormula(
      {
        ...ratioOfSumsReq,
        id: "refund-rate-avg",
        expression: {
          nodes: [
            { op: "ref", requestId: "credits" },
            { op: "abs", input: 0 },
            { op: "ref", requestId: "gross" },
            {
              op: "ratio",
              numerator: 1,
              denominator: 2,
              mode: "average_of_ratios",
              scale: "percent",
            },
          ],
          root: 3,
        },
      },
      { bucketCount: 3, granularity: "month", series: [num, den] },
    );
    expect(avgOfRatiosOut.total).toBeCloseTo(70 / 3, 5);
    expect(avgOfRatiosOut.formula.warnings.length).toBeGreaterThan(0);
  });

  it("propagates denied dependencies as unavailable without leaking data", () => {
    const denied = new Map([["weight", "Health data access is not granted."]]);
    const out = evaluatePlotFormula(
      {
        id: "wt-delta",
        label: "Weight change",
        expression: {
          nodes: [
            { op: "ref", requestId: "weight", label: "Scale weight" },
            { op: "change", input: 0, offset: 7, mode: "absolute" },
          ],
          root: 1,
        },
      },
      {
        bucketCount: 4,
        granularity: "day",
        series: [],
        deniedRequestIds: denied,
      },
    );
    expect(out.formula.status).toBe("unavailable");
    expect(out.formula.reasonCode).toBe("denied_dependency");
    expect(out.values).toEqual([null, null, null, null]);
    expect(out.total).toBeNull();
    expect(out.formula.dependencies[0]).toMatchObject({
      requestId: "weight",
      status: "denied",
    });
  });

  it("returns unavailable bucket with division_by_zero when denominator is zero", () => {
    const cost = makeSeries({
      requestId: "cost",
      metric: "ai.charged_cost",
      label: "AI cost",
      unit: "usd",
      values: [2.5, 4.0, 1.5],
    });
    const calls = makeSeries({
      requestId: "calls",
      metric: "ai.calls_count",
      label: "AI calls",
      unit: "count",
      values: [5, 0, 3],
    });
    const out = evaluatePlotFormula(
      {
        id: "cost-per-call",
        label: "Cost per call",
        expression: {
          nodes: [
            { op: "ref", requestId: "cost" },
            { op: "ref", requestId: "calls" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "ratio_of_sums",
              scale: "unit",
            },
          ],
          root: 2,
        },
      },
      { bucketCount: 3, granularity: "day", series: [cost, calls] },
    );
    expect(out.unit).toBe("usd");
    expect(out.values).toEqual([0.5, null, 0.5]);
    expect(out.formula.status).toBe("partial");
    expect(out.formula.bucketReasons).toEqual([null, "division_by_zero", null]);
    expect(out.formula.coverage).toBeCloseTo(2 / 3, 5);
  });

  it("enforces rolling_mean requireCurrent and minCoverage", () => {
    const intake = makeSeries({
      requestId: "intake",
      metric: "coaching.intake",
      label: "Calories",
      unit: "kcal",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      values: [2000, null, 2200, 2400, 2600],
    });
    const out = evaluatePlotFormula(
      {
        id: "kcal-3d",
        label: "3-day average",
        expression: {
          nodes: [
            { op: "ref", requestId: "intake" },
            {
              op: "rolling_mean",
              input: 0,
              window: 3,
              requireCurrent: true,
              minCoverage: 0.67,
            },
          ],
          root: 1,
        },
      },
      { bucketCount: 5, granularity: "day", series: [intake] },
    );
    // Bucket 0: only 1 obs (< ceil(3*0.67)=3) -> insufficient_window_coverage
    // Bucket 1: current is null -> missing_input
    // Bucket 2: [2000, null, 2200] -> 2 obs (< 3) -> insufficient_window_coverage
    // Bucket 3: [null, 2200, 2400] -> 2 obs (< 3) -> insufficient_window_coverage
    // Bucket 4: [2200, 2400, 2600] -> 3 obs -> 2400
    expect(out.values).toEqual([null, null, null, null, 2400]);
    expect(out.formula.bucketReasons).toEqual([
      "insufficient_window_coverage",
      "missing_input",
      "insufficient_window_coverage",
      "insufficient_window_coverage",
      null,
    ]);
  });

  it("rejects incompatible units, percentile accumulation, and ambiguous grouped refs", () => {
    const hours = makeSeries({
      requestId: "sleep",
      metric: "health.sleep_duration",
      label: "Sleep",
      unit: "hours",
      aggregation: "avg",
      additive: false,
      values: [7, 8],
    });
    const cents = makeSeries({
      requestId: "spend",
      metric: "expense.spending_net",
      label: "Spend",
      unit: "currency_cents",
      values: [1000, 2000],
    });
    const badAdd = evaluatePlotFormula(
      {
        id: "bad-add",
        label: "Bad add",
        expression: {
          nodes: [
            { op: "ref", requestId: "sleep" },
            { op: "ref", requestId: "spend" },
            { op: "add", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 2, granularity: "day", series: [hours, cents] },
    );
    expect(badAdd.formula.status).toBe("unavailable");
    expect(badAdd.formula.reasonCode).toBe("incompatible_units");

    const p50 = makeSeries({
      requestId: "p50",
      metric: "shipment.transit_p50_hours",
      label: "Transit p50",
      unit: "hours",
      aggregation: "p50",
      additive: false,
      values: [48, 52],
    });
    const badCum = evaluatePlotFormula(
      {
        id: "bad-cum",
        label: "Sum of medians",
        expression: {
          nodes: [
            { op: "ref", requestId: "p50" },
            { op: "cumulative", input: 0, resetOnGap: false },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [p50] },
    );
    expect(badCum.formula.status).toBe("unavailable");
    expect(badCum.formula.reasonCode).toBe("incompatible_population");

    const sliceA = makeSeries({
      requestId: "stages",
      id: "stages:rem",
      breakdownKey: "rem",
      unit: "hours",
      values: [1.5, 1.8],
    });
    const sliceB = makeSeries({
      requestId: "stages",
      id: "stages:deep",
      breakdownKey: "deep",
      unit: "hours",
      values: [1.2, 1.1],
    });
    const ambiguous = evaluatePlotFormula(
      {
        id: "ambig",
        label: "Ambiguous",
        expression: {
          nodes: [{ op: "ref", requestId: "stages" }],
        },
      },
      { bucketCount: 2, granularity: "day", series: [sliceA, sliceB] },
    );
    expect(ambiguous.formula.status).toBe("unavailable");
    expect(ambiguous.formula.reasonCode).toBe("ambiguous_dependency");

    // Explicit breakdownKey resolves cleanly.
    const explicit = evaluatePlotFormula(
      {
        id: "explicit-rem",
        label: "REM hours",
        expression: {
          nodes: [{ op: "ref", requestId: "stages", breakdownKey: "rem" }],
        },
      },
      { bucketCount: 2, granularity: "day", series: [sliceA, sliceB] },
    );
    expect(explicit.formula.status).toBe("ok");
    expect(explicit.values).toEqual([1.5, 1.8]);
  });

  it("evaluates aligned compareValues and multi-dimensional groupPath refs", () => {
    const s = makeSeries({
      requestId: "shipments",
      id: "shipments:c1:delivered",
      metric: "shipment.count",
      unit: "count",
      breakdownKey: "carrier-a",
      path: [
        { dimension: "carrier", key: "carrier-a", label: "Carrier A" },
        { dimension: "shipmentStatus", key: "delivered", label: "Delivered" },
      ],
      values: [10, 15, 20],
      compareValues: [8, 10, 12],
    });
    const out = evaluatePlotFormula(
      {
        id: "cum-delivered",
        label: "Cumulative delivered",
        expression: {
          nodes: [
            {
              op: "ref",
              requestId: "shipments",
              groupPath: [
                { dimension: "carrier", key: "carrier-a" },
                { dimension: "shipmentStatus", key: "delivered" },
              ],
            },
            { op: "cumulative", input: 0, resetOnGap: false },
          ],
        },
      },
      { bucketCount: 3, granularity: "month", series: [s] },
    );
    expect(out.formula.status).toBe("ok");
    expect(out.values).toEqual([10, 25, 45]);
    expect(out.total).toBe(45);
    expect(out.compareValues).toEqual([8, 18, 30]);
    expect(out.compareTotal).toBe(30);
  });
});

describe("starter library and URL serialization", () => {
  it("validates every starter against live PLOT_METRICS", () => {
    const knownMetricIds = new Set<string>(PLOT_METRICS.map((m) => m.id));
    const groupBysByMetric = new Map(
      PLOT_METRICS.map((m) => [m.id as string, m.supportedGroupBys]),
    );
    const errors = validateStartersAgainstMetrics(
      PLOT_FORMULA_STARTERS,
      knownMetricIds,
      groupBysByMetric,
    );
    expect(errors).toEqual([]);
    expect(SHIPPED_PLOT_STARTERS.length).toBeGreaterThanOrEqual(15);
  });

  it("validates every shipped formula starter statically against its live metric descriptors", () => {
    const metricById = new Map(PLOT_METRICS.map((m) => [m.id as string, m]));
    for (const starter of SHIPPED_PLOT_STARTERS) {
      if (starter.formulas.length === 0) continue;
      const descriptors: PlotFormulaSeriesDescriptor[] = [];
      starter.series.forEach((s, idx) => {
        const meta = metricById.get(s.metric)!;
        const requestId = s.seriesKey ?? `s${idx}`;
        if (s.groupBy === "sleepStage") {
          descriptors.push({
            requestId,
            metric: meta.id,
            label: meta.label,
            unit: meta.unit,
            missingPolicy: meta.missingPolicy,
            aggregation: meta.defaultAggregation,
            additive: meta.additive,
            breakdownKey: "asleepREM",
            supportedGranularities: meta.supportedGranularities,
          });
        } else {
          descriptors.push({
            requestId,
            metric: meta.id,
            label: meta.label,
            unit: meta.unit,
            missingPolicy: meta.missingPolicy,
            aggregation: meta.defaultAggregation,
            additive: meta.additive,
            supportedGranularities: meta.supportedGranularities,
          });
        }
      });

      for (const formula of starter.formulas) {
        const res = validateFormulaRequest(
          formula,
          descriptors,
          starter.granularity,
        );
        expect(
          res.valid,
          `starter ${starter.id} formula ${formula.id}: ${res.reason}`,
        ).toBe(true);
        expect(res.inferredUnit).not.toBeNull();
      }
    }
  });

  it("filters health-gated starters out when healthAuthorized is false", () => {
    const restricted = filterPlotStarters({ healthAuthorized: false });
    expect(restricted.every((s) => !s.requiresHealthAccess)).toBe(true);
    const full = filterPlotStarters({ healthAuthorized: true });
    expect(full.length).toBeGreaterThan(restricted.length);
  });

  it("encodes only overrides for starters and self-contained formulas for custom work", () => {
    const starter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.id === "money-refund-rate",
    )!;
    // Unmodified starter emits only `?starter=money-refund-rate`
    const minimal = encodeStarterUrlState({
      starterId: starter.id,
      granularity: starter.granularity,
      compare: starter.compare,
      layout: starter.layout,
      series: starter.series,
      formulas: starter.formulas,
    });
    expect(minimal.params.starter).toBe("money-refund-rate");
    expect(minimal.params.series).toBeUndefined();
    expect(minimal.params.formula).toBeUndefined();
    expect(minimal.params.granularity).toBeUndefined();
    expect(minimal.exceedsRecommendedLength).toBe(false);

    // Override only granularity -> only granularity is serialized alongside starter
    const withOverride = encodeStarterUrlState({
      starterId: starter.id,
      granularity: "week",
      compare: starter.compare,
      layout: starter.layout,
      series: starter.series,
      formulas: starter.formulas,
    });
    expect(withOverride.params.granularity).toBe("week");
    expect(withOverride.params.formula).toBeUndefined();
    const decodedOverride = decodeStarterUrlState(
      withOverride.params as Record<string, string | undefined>,
    );
    expect(decodedOverride.ok).toBe(true);
    expect(decodedOverride.state.granularity).toBe("week");
    expect(decodedOverride.state.formulas).toEqual(starter.formulas);

    // Custom formula (no starterId) round-trips self-contained with fv=1
    const custom = encodeStarterUrlState({
      granularity: "day",
      series: starter.series,
      formulas: starter.formulas,
    });
    expect(custom.params.starter).toBeUndefined();
    expect(custom.params.fv).toBe("1");
    expect(custom.params.formula).toBeDefined();
    const decodedCustom = decodeStarterUrlState(
      custom.params as Record<string, string | undefined>,
    );
    expect(decodedCustom.ok).toBe(true);
    expect(decodedCustom.state.formulas).toEqual(starter.formulas);
  });

  it("preserves legacy preset URLs and returns repair hints on malformed formula links", () => {
    const legacy = decodeStarterUrlState({
      preset: "finance-spending-by-category",
      from: "2026-01-01",
      to: "2026-06-30",
    });
    expect(legacy.ok).toBe(true);
    expect(legacy.state.preset).toBe("finance-spending-by-category");

    const broken = decodeStarterUrlState({
      fv: "99",
      formula: '{"v":99,"formulas":[]}',
    });
    expect(broken.ok).toBe(false);
    expect(broken.repairHint).toContain("unsupported formula version");

    const truncated = decodeStarterUrlState({
      fv: "1",
      formula: '{"v":1,"formulas":[{',
    });
    expect(truncated.ok).toBe(false);
    expect(truncated.repairHint).toContain("truncated");
  });
});
