import { describe, expect, it } from "vite-plus/test";

import {
  plotFormulaSeriesOutSchema,
  type PlotFormulaQuality,
  type PlotFormulaRequest,
} from "./plot-formula";
import {
  evaluatePlotFormula,
  type PlotFormulaSourceSeries,
} from "./plot-formula-eval";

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
    meta: overrides.meta,
  };
}

describe("evaluatePlotFormula grand total resolution (#1)", () => {
  it("picks the grand total rollup with no path instead of an earlier prefix subtotal", () => {
    const prefixA = makeSeries({
      requestId: "spend",
      id: "spend:rollup:vendor-a",
      role: "rollup",
      breakdownKey: "vendor-a",
      path: [{ dimension: "vendor", key: "vendor-a", label: "Vendor A" }],
      values: [300, 400],
      total: 700,
    });
    const leafA1 = makeSeries({
      requestId: "spend",
      id: "spend:vendor-a:proj-1",
      role: "named",
      breakdownKey: "proj-1",
      path: [
        { dimension: "vendor", key: "vendor-a", label: "Vendor A" },
        { dimension: "project", key: "proj-1", label: "Project 1" },
      ],
      values: [300, 400],
      total: 700,
    });
    const prefixB = makeSeries({
      requestId: "spend",
      id: "spend:rollup:vendor-b",
      role: "rollup",
      breakdownKey: "vendor-b",
      path: [{ dimension: "vendor", key: "vendor-b", label: "Vendor B" }],
      values: [100, 200],
      total: 300,
    });
    const grandTotal = makeSeries({
      requestId: "spend",
      id: "spend:rollup:total",
      role: "rollup",
      breakdownKey: null,
      values: [400, 600],
      total: 1000,
    });

    const out = evaluatePlotFormula(
      {
        id: "total-spend",
        label: "Total spend",
        expression: {
          nodes: [{ op: "ref", requestId: "spend" }],
        },
      },
      {
        bucketCount: 2,
        granularity: "month",
        series: [prefixA, leafA1, prefixB, grandTotal],
      },
    );

    expect(plotFormulaSeriesOutSchema.safeParse(out).success).toBe(true);
    expect(out.formula.status).toBe("ok");
    expect(out.values).toEqual([400, 600]);
    expect(out.total).toBe(1000);
    expect(out.formula.dependencies[0]?.seriesId).toBe("spend:rollup:total");
  });

  it("treats unscoped refs as ambiguous when only prefix rollups exist", () => {
    const prefixA = makeSeries({
      requestId: "spend",
      id: "spend:rollup:vendor-a",
      role: "rollup",
      path: [{ dimension: "vendor", key: "vendor-a", label: "Vendor A" }],
      values: [300, 400],
      total: 700,
    });
    const prefixB = makeSeries({
      requestId: "spend",
      id: "spend:rollup:vendor-b",
      role: "rollup",
      path: [{ dimension: "vendor", key: "vendor-b", label: "Vendor B" }],
      values: [100, 200],
      total: 300,
    });

    const out = evaluatePlotFormula(
      {
        id: "ambiguous-prefix",
        label: "Ambiguous prefix",
        expression: {
          nodes: [{ op: "ref", requestId: "spend" }],
        },
      },
      {
        bucketCount: 2,
        granularity: "month",
        series: [prefixA, prefixB],
      },
    );

    expect(out.formula.status).toBe("unavailable");
    expect(out.formula.reasonCode).toBe("ambiguous_dependency");
    expect(out.total).toBeNull();
  });
});

describe("evaluatePlotFormula window totals (#3 & #4)", () => {
  it("evaluates linear percentile expressions on true provider totals instead of averaging buckets", () => {
    // Repro #3: buckets give [0, 40], average would be 20, pooled p90 - pooled p50 is 0.
    const p90 = makeSeries({
      requestId: "p90",
      metric: "shipment.transit_p90_hours",
      label: "Transit p90",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p90",
      additive: false,
      values: [50, 90],
      total: 50,
      compareValues: [45, 75],
      compareTotal: 62,
    });
    const p50 = makeSeries({
      requestId: "p50",
      metric: "shipment.transit_p50_hours",
      label: "Transit p50",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p50",
      additive: false,
      values: [50, 50],
      total: 50,
      compareValues: [40, 45],
      compareTotal: 42,
    });

    const out = evaluatePlotFormula(
      {
        id: "transit-spread",
        label: "Transit p90 − p50 spread",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      },
      { bucketCount: 2, granularity: "month", series: [p90, p50] },
    );

    expect(out.formula.status).toBe("ok");
    expect(out.values).toEqual([0, 40]);
    expect(out.total).toBe(0);
    expect(out.compareValues).toEqual([5, 30]);
    expect(out.compareTotal).toBe(20);
    expect(out.formula.warnings).toEqual([]);
  });

  it("returns null total with a warning when a linear percentile expression lacks a provider total", () => {
    const p90 = makeSeries({
      requestId: "p90",
      metric: "shipment.transit_p90_hours",
      label: "Transit p90",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p90",
      additive: false,
      values: [50, 90],
      total: null,
    });
    const p50 = makeSeries({
      requestId: "p50",
      metric: "shipment.transit_p50_hours",
      label: "Transit p50",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p50",
      additive: false,
      values: [50, 50],
      total: 50,
    });

    const out = evaluatePlotFormula(
      {
        id: "transit-spread-missing-total",
        label: "Transit spread",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      },
      { bucketCount: 2, granularity: "month", series: [p90, p50] },
    );

    expect(out.formula.status).toBe("ok");
    expect(out.values).toEqual([0, 40]);
    expect(out.total).toBeNull();
    expect(
      out.formula.warnings.some((w) => w.includes("no provider total")),
    ).toBe(true);
  });

  it("never averages percentiles for non-linear expressions (abs, rolling_mean, change, lag, div, average_of_ratios)", () => {
    const p90 = makeSeries({
      requestId: "p90",
      metric: "shipment.transit_p90_hours",
      label: "Transit p90",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p90",
      additive: false,
      values: [60, 90, 120],
      total: 85,
    });
    const p50 = makeSeries({
      requestId: "p50",
      metric: "shipment.transit_p50_hours",
      label: "Transit p50",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p50",
      additive: false,
      values: [40, 45, 60],
      total: 45,
    });

    const cases: PlotFormulaRequest[] = [
      {
        id: "abs-spread",
        label: "Abs spread",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            { op: "sub", left: 0, right: 1 },
            { op: "abs", input: 2 },
          ],
        },
      },
      {
        id: "rolling-p50",
        label: "Rolling p50",
        expression: {
          nodes: [
            { op: "ref", requestId: "p50" },
            {
              op: "rolling_mean",
              input: 0,
              window: 2,
              requireCurrent: true,
              minCoverage: 1,
            },
          ],
        },
      },
      {
        id: "change-p50",
        label: "Change p50",
        expression: {
          nodes: [
            { op: "ref", requestId: "p50" },
            { op: "change", input: 0, offset: 1, mode: "absolute" },
          ],
        },
      },
      {
        id: "lag-p50",
        label: "Lag p50",
        expression: {
          nodes: [
            { op: "ref", requestId: "p50" },
            { op: "lag", input: 0, offset: 1 },
          ],
        },
      },
      {
        id: "div-p90-p50",
        label: "Tail ratio (div)",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            { op: "div", left: 0, right: 1 },
          ],
        },
      },
      {
        id: "avg-ratio-p90-p50",
        label: "Tail ratio (avg of ratios)",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "average_of_ratios",
              scale: "unit",
            },
          ],
        },
      },
    ];

    for (const req of cases) {
      const out = evaluatePlotFormula(req, {
        bucketCount: 3,
        granularity: "month",
        series: [p90, p50],
      });
      expect(out.total, `expected null total for ${req.id}`).toBeNull();
      expect(
        out.formula.warnings.some((w) => w.includes("percentiles")),
        `expected percentile warning for ${req.id}: ${out.formula.warnings.join("; ")}`,
      ).toBe(true);
    }
  });

  it("evaluates ratio_of_sums on linear percentile operands using pooled provider totals", () => {
    const p90 = makeSeries({
      requestId: "p90",
      metric: "shipment.transit_p90_hours",
      label: "Transit p90",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p90",
      additive: false,
      values: [60, 120],
      total: 90,
    });
    const p50 = makeSeries({
      requestId: "p50",
      metric: "shipment.transit_p50_hours",
      label: "Transit p50",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p50",
      additive: false,
      values: [40, 40],
      total: 45,
    });

    const out = evaluatePlotFormula(
      {
        id: "p90-to-p50",
        label: "p90 / p50",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "ref", requestId: "p50" },
            {
              op: "ratio",
              numerator: 0,
              denominator: 1,
              mode: "ratio_of_sums",
              scale: "unit",
            },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [p90, p50] },
    );

    // Pooled: 90 / 45 = 2.0 (NOT (60+120)/(40+40) = 2.25)
    expect(out.values).toEqual([1.5, 3]);
    expect(out.total).toBeCloseTo(2.0, 5);
  });

  it("supports linear scaling and shifting of percentile provider totals", () => {
    const p90 = makeSeries({
      requestId: "p90",
      metric: "shipment.transit_p90_hours",
      label: "Transit p90",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "p90",
      additive: false,
      values: [24, 72],
      total: 48,
    });

    const inDays = evaluatePlotFormula(
      {
        id: "p90-days",
        label: "Transit p90 (days)",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "const", value: 24 },
            { op: "div", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [p90] },
    );
    expect(inDays.values).toEqual([1, 3]);
    expect(inDays.total).toBe(2);

    const overSla = evaluatePlotFormula(
      {
        id: "p90-over-sla",
        label: "Hours over 24h SLA",
        expression: {
          nodes: [
            { op: "ref", requestId: "p90" },
            { op: "const", value: 24 },
            { op: "sub", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [p90] },
    );
    expect(overSla.values).toEqual([0, 48]);
    expect(overSla.total).toBe(24);
  });

  it("sums additive count formulas via true provider totals instead of averaging (#4)", () => {
    // Repro #4: [2,4,6] + [1,1,1] => total 15 (not 5).
    const countA = makeSeries({
      requestId: "countA",
      metric: "shipment.count",
      label: "Carrier A shipments",
      unit: "count",
      aggregation: "count",
      additive: true,
      values: [2, 4, 6],
      total: 12,
    });
    const countB = makeSeries({
      requestId: "countB",
      metric: "shipment.count",
      label: "Carrier B shipments",
      unit: "count",
      aggregation: "count",
      additive: true,
      values: [1, 1, 1],
      total: 3,
    });

    const out = evaluatePlotFormula(
      {
        id: "combined-count",
        label: "Combined shipments",
        expression: {
          nodes: [
            { op: "ref", requestId: "countA" },
            { op: "ref", requestId: "countB" },
            { op: "add", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 3, granularity: "month", series: [countA, countB] },
    );

    expect(out.formula.status).toBe("ok");
    expect(out.values).toEqual([3, 5, 7]);
    expect(out.total).toBe(15);

    // Non-linear additive count (abs) also sums buckets rather than averaging.
    const absCount = evaluatePlotFormula(
      {
        id: "abs-count",
        label: "Abs count",
        expression: {
          nodes: [
            { op: "ref", requestId: "countA" },
            { op: "abs", input: 0 },
          ],
        },
      },
      { bucketCount: 3, granularity: "month", series: [countA] },
    );
    expect(absCount.total).toBe(12);
  });

  it("uses provider totals for non-additive distinct counts and sums buckets for additive constant shifts", () => {
    const distinctA = makeSeries({
      requestId: "distinctA",
      metric: "event.active_days",
      label: "Distinct A",
      unit: "count",
      aggregation: "count",
      additive: false,
      values: [3, 4],
      total: 5,
    });
    const distinctB = makeSeries({
      requestId: "distinctB",
      metric: "event.active_days",
      label: "Distinct B",
      unit: "count",
      aggregation: "count",
      additive: false,
      values: [1, 2],
      total: 2,
    });

    const linearDistinct = evaluatePlotFormula(
      {
        id: "distinct-sum",
        label: "Distinct sum",
        expression: {
          nodes: [
            { op: "ref", requestId: "distinctA" },
            { op: "ref", requestId: "distinctB" },
            { op: "add", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [distinctA, distinctB] },
    );
    expect(linearDistinct.values).toEqual([4, 6]);
    expect(linearDistinct.total).toBe(7);

    // Shifting an additive sum by a per-bucket constant sums the shifted buckets.
    const spend = makeSeries({
      requestId: "spend",
      values: [100, 200],
      total: 300,
    });
    const shifted = evaluatePlotFormula(
      {
        id: "spend-plus-fee",
        label: "Spend + monthly fee",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            { op: "const", value: 10 },
            { op: "add", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 2, granularity: "month", series: [spend] },
    );
    expect(shifted.values).toEqual([110, 210]);
    expect(shifted.total).toBe(320);
  });

  it("preserves explicit average_of_ratios semantics and returns null with warning for non-linear non-additive totals", () => {
    const num = makeSeries({
      requestId: "credits",
      values: [-10, -90, -50],
      total: -150,
    });
    const den = makeSeries({
      requestId: "gross",
      values: [100, 900, 100],
      total: 1100,
    });

    const avgRatio = evaluatePlotFormula(
      {
        id: "avg-ratio",
        label: "Average refund rate",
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
        },
      },
      { bucketCount: 3, granularity: "month", series: [num, den] },
    );
    expect(avgRatio.values).toEqual([10, 10, 50]);
    expect(avgRatio.total).toBeCloseTo(70 / 3, 5);
    expect(avgRatio.formula.warnings.length).toBeGreaterThan(0);

    const rolling = evaluatePlotFormula(
      {
        id: "rolling-gross",
        label: "2m rolling mean",
        expression: {
          nodes: [
            { op: "ref", requestId: "gross" },
            {
              op: "rolling_mean",
              input: 0,
              window: 2,
              requireCurrent: true,
              minCoverage: 1,
            },
          ],
        },
      },
      { bucketCount: 3, granularity: "month", series: [den] },
    );
    expect(rolling.values).toEqual([null, 500, 500]);
    expect(rolling.total).toBeNull();
    expect(rolling.formula.warnings.some((w) => w.includes("non-linear"))).toBe(
      true,
    );
  });
});

describe("evaluatePlotFormula quality propagation (#6)", () => {
  it("propagates worst dependency quality across binary, ratio, unary, and constant operations", () => {
    const aQuality: PlotFormulaQuality[] = [
      "observed",
      "partial",
      "estimated",
      "observed",
    ];
    const bQuality: PlotFormulaQuality[] = [
      "observed",
      "observed",
      "partial",
      "projected",
    ];
    const a = makeSeries({
      requestId: "a",
      values: [100, 200, 300, 400],
      meta: { quality: aQuality },
    });
    const b = makeSeries({
      requestId: "b",
      values: [50, 50, 50, 50],
      meta: { quality: bQuality },
    });

    const sumOut = evaluatePlotFormula(
      {
        id: "a-plus-b",
        label: "A + B",
        expression: {
          nodes: [
            { op: "ref", requestId: "a" },
            { op: "ref", requestId: "b" },
            { op: "add", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [a, b] },
    );
    expect(sumOut.meta?.quality).toEqual([
      "observed",
      "partial",
      "estimated",
      "projected",
    ]);

    const ratioOut = evaluatePlotFormula(
      {
        id: "a-div-b",
        label: "A / B",
        expression: {
          nodes: [
            { op: "ref", requestId: "a" },
            { op: "neg", input: 0 },
            { op: "abs", input: 1 },
            { op: "ref", requestId: "b" },
            {
              op: "ratio",
              numerator: 2,
              denominator: 3,
              mode: "ratio_of_sums",
              scale: "percent",
            },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [a, b] },
    );
    expect(ratioOut.meta?.quality).toEqual([
      "observed",
      "partial",
      "estimated",
      "projected",
    ]);

    // Scaling by a constant preserves input quality without hiding partial buckets.
    const scaledOut = evaluatePlotFormula(
      {
        id: "a-scaled",
        label: "A × 2",
        expression: {
          nodes: [
            { op: "ref", requestId: "a" },
            { op: "const", value: 2 },
            { op: "mul", left: 0, right: 1 },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [a] },
    );
    expect(scaledOut.meta?.quality).toEqual([
      "observed",
      "partial",
      "estimated",
      "observed",
    ]);
  });

  it("propagates quality across lag and change offsets", () => {
    const src = makeSeries({
      requestId: "spend",
      values: [100, 120, 150, 180],
      meta: { quality: ["partial", "observed", "estimated", "observed"] },
    });

    const lagOut = evaluatePlotFormula(
      {
        id: "spend-lag-1",
        label: "Spend lag 1",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            { op: "lag", input: 0, offset: 1 },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [src] },
    );
    expect(lagOut.values).toEqual([null, 100, 120, 150]);
    expect(lagOut.meta?.quality).toEqual([
      "missing",
      "partial",
      "observed",
      "estimated",
    ]);

    const changeOut = evaluatePlotFormula(
      {
        id: "spend-change-1",
        label: "Spend change",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            { op: "change", input: 0, offset: 1, mode: "absolute" },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [src] },
    );
    // b=0: lag out of range -> missing
    // b=1: worst(observed, partial) -> partial
    // b=2: worst(estimated, observed) -> estimated
    // b=3: worst(observed, estimated) -> estimated
    expect(changeOut.values).toEqual([null, 20, 30, 30]);
    expect(changeOut.meta?.quality).toEqual([
      "missing",
      "partial",
      "estimated",
      "estimated",
    ]);
  });

  it("propagates worst quality and incomplete-window partiality across rolling_mean and rolling_sum", () => {
    const src = makeSeries({
      requestId: "spend",
      values: [10, 20, 30, 40, 50],
      meta: {
        quality: ["observed", "observed", "estimated", "observed", "observed"],
      },
    });

    const rollingMean = evaluatePlotFormula(
      {
        id: "rolling-mean-3",
        label: "3-bucket rolling mean",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            {
              op: "rolling_mean",
              input: 0,
              window: 3,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
        },
      },
      { bucketCount: 5, granularity: "month", series: [src] },
    );
    // b=0: 1/3 < ceil(1.5)=2 -> missing
    // b=1: 2/3 observed -> incomplete window -> partial
    // b=2: [0,1,2] full window, b=2 is estimated -> estimated
    // b=3: [1,2,3] full window, b=2 is estimated -> estimated
    // b=4: [2,3,4] full window, b=2 is estimated -> estimated
    expect(rollingMean.values).toEqual([null, 15, 20, 30, 40]);
    expect(rollingMean.meta?.quality).toEqual([
      "missing",
      "partial",
      "estimated",
      "estimated",
      "estimated",
    ]);

    // Internal null gap inside a rolling_sum window marks the emitted bucket partial.
    const gapped = makeSeries({
      requestId: "gapped",
      values: [10, null, 20, 30, 40],
      meta: {
        quality: ["observed", "missing", "observed", "observed", "observed"],
      },
    });
    const rollingSum = evaluatePlotFormula(
      {
        id: "rolling-sum-3",
        label: "3-bucket rolling sum",
        expression: {
          nodes: [
            { op: "ref", requestId: "gapped" },
            {
              op: "rolling_sum",
              input: 0,
              window: 3,
              requireCurrent: true,
              minCoverage: 0.5,
            },
          ],
        },
      },
      { bucketCount: 5, granularity: "month", series: [gapped] },
    );
    // b=0: 1/3 -> missing
    // b=1: current null -> missing
    // b=2: [10, null, 20] -> 2/3 -> partial
    // b=3: [null, 20, 30] -> 2/3 -> partial
    // b=4: [20, 30, 40] -> 3/3 all observed -> observed
    expect(rollingSum.values).toEqual([null, null, 30, 50, 90]);
    expect(rollingSum.meta?.quality).toEqual([
      "missing",
      "missing",
      "partial",
      "partial",
      "observed",
    ]);
  });

  it("propagates worst quality and gap partiality across cumulative, resetting when resetOnGap is true", () => {
    const src = makeSeries({
      requestId: "spend",
      values: [10, null, 20, 30],
      meta: { quality: ["observed", "missing", "observed", "estimated"] },
    });

    const keepRunning = evaluatePlotFormula(
      {
        id: "cum-keep",
        label: "Cumulative keep",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            { op: "cumulative", input: 0, resetOnGap: false },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [src] },
    );
    expect(keepRunning.values).toEqual([10, null, 30, 60]);
    expect(keepRunning.total).toBe(60);
    expect(keepRunning.meta?.quality).toEqual([
      "observed",
      "missing",
      "partial",
      "estimated",
    ]);

    const resetRunning = evaluatePlotFormula(
      {
        id: "cum-reset",
        label: "Cumulative reset",
        expression: {
          nodes: [
            { op: "ref", requestId: "spend" },
            { op: "cumulative", input: 0, resetOnGap: true },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [src] },
    );
    expect(resetRunning.values).toEqual([10, null, 20, 50]);
    expect(resetRunning.total).toBe(50);
    expect(resetRunning.meta?.quality).toEqual([
      "observed",
      "missing",
      "observed",
      "estimated",
    ]);
  });

  it("propagates nested dependency quality through binary ops into lag and rolling windows", () => {
    const a = makeSeries({
      requestId: "a",
      values: [100, 120, 140, 160],
      meta: { quality: ["observed", "partial", "observed", "observed"] },
    });
    const b = makeSeries({
      requestId: "b",
      values: [40, 50, 60, 70],
      meta: { quality: ["observed", "observed", "projected", "observed"] },
    });

    const nestedRolling = evaluatePlotFormula(
      {
        id: "nested-rolling",
        label: "2-bucket rolling (A - B)",
        expression: {
          nodes: [
            { op: "ref", requestId: "a" },
            { op: "ref", requestId: "b" },
            { op: "sub", left: 0, right: 1 },
            {
              op: "rolling_mean",
              input: 2,
              window: 2,
              requireCurrent: true,
              minCoverage: 1,
            },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [a, b] },
    );
    // sub values: [60 (obs), 70 (partial), 80 (projected), 90 (obs)]
    // rolling_mean(2, minCoverage 1):
    // b=0: insufficient coverage -> missing
    // b=1: [obs, partial] -> partial
    // b=2: [partial, projected] -> projected
    // b=3: [projected, obs] -> projected
    expect(nestedRolling.values).toEqual([null, 65, 75, 85]);
    expect(nestedRolling.meta?.quality).toEqual([
      "missing",
      "partial",
      "projected",
      "projected",
    ]);

    const nestedLag = evaluatePlotFormula(
      {
        id: "nested-lag",
        label: "Lag 1 of (A + B)",
        expression: {
          nodes: [
            { op: "ref", requestId: "a" },
            { op: "ref", requestId: "b" },
            { op: "add", left: 0, right: 1 },
            { op: "lag", input: 2, offset: 1 },
          ],
        },
      },
      { bucketCount: 4, granularity: "month", series: [a, b] },
    );
    expect(nestedLag.values).toEqual([null, 140, 170, 200]);
    expect(nestedLag.meta?.quality).toEqual([
      "missing",
      "observed",
      "partial",
      "projected",
    ]);
  });
});
