import type {
  PlotBucket,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import { baseSeriesId, isAuxSeriesId } from "./plot-layout";
import {
  buildPlotMainOption,
  importHorizonIndex,
  resolveSeriesStyles,
  type PlotMainOptionInput,
} from "./plot-options";
import { priorBucketValue, resolvePlotReadout } from "./plot-readout";

function bucket(key: string, start: string, end: string, isPartial = false) {
  return { key, label: key, start, end, isPartial } satisfies PlotBucket;
}

const BUCKETS = [
  bucket("2030-01", "2030-01-01", "2030-01-31"),
  bucket("2030-02", "2030-02-01", "2030-02-28"),
  bucket("2030-03", "2030-03-01", "2030-03-31", true),
];

function series(overrides: Partial<PlotSeriesOut>): PlotSeriesOut {
  return {
    id: "s",
    requestId: "r0",
    metric: "expense.spending_net",
    label: "Series",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: "a",
    breakdownLabel: "A",
    emoji: null,
    values: [100, 200, 50],
    compareValues: null,
    total: 350,
    compareTotal: null,
    count: 3,
    drill: null,
    meta: undefined,
    ...overrides,
  };
}

function data(seriesList: PlotSeriesOut[]): PlotQueryOutput {
  return {
    dateFrom: "2030-01-01",
    dateTo: "2030-03-15",
    granularity: "month",
    compare: "previous_period",
    compareRange: null,
    buckets: BUCKETS,
    series: seriesList,
    warnings: [],
  };
}

function option(
  input: Partial<PlotMainOptionInput> & { plotted: PlotSeriesOut[] },
) {
  const d = data(input.plotted);
  return buildPlotMainOption({
    data: d,
    layout: "overlay",
    breakdownMode: "amount",
    tokens: TEST_CHART_TOKENS,
    styles: resolveSeriesStyles(input.plotted, TEST_CHART_TOKENS),
    seriesById: new Map(input.plotted.map((s) => [s.id, s])),
    trendline: "none",
    primaryUnit: "currency_cents",
    negativeKeys: new Set(),
    averageLine: null,
    compareTotal: null,
    netTotal: null,
    ...input,
  }) as {
    tooltip: Record<string, unknown>;
    series: Array<Record<string, unknown>>;
  };
}

describe("plot readout", () => {
  it("reads the rollup when the response carries one", () => {
    const rollup = series({
      id: "t",
      role: "rollup",
      breakdownKey: null,
      values: [300, 400, 90],
      total: 790,
      compareTotal: 700,
    });
    const source = resolvePlotReadout({
      data: data([series({}), rollup]),
      plotted: [series({})],
      rollup,
    });
    expect(source).toMatchObject({
      kind: "rollup",
      total: 790,
      compareTotal: 700,
    });
    expect(source?.values).toEqual([300, 400, 90]);
  });

  it("sums additive siblings but leaves below-zero keys out", () => {
    const a = series({
      id: "a",
      values: [1, null, 3],
      total: 4,
      compareTotal: 2,
    });
    const b = series({
      id: "b",
      breakdownKey: "b",
      values: [2, null, 1],
      total: 3,
      compareTotal: 1,
    });
    const awake = series({
      id: "w",
      breakdownKey: "awake",
      values: [9, 9, 9],
      total: 27,
    });
    const source = resolvePlotReadout({
      data: data([a, b, awake]),
      plotted: [a, b, awake],
      rollup: null,
      negativeKeys: new Set(["awake"]),
    });
    expect(source).toMatchObject({ kind: "sum", total: 7, compareTotal: 3 });
    // A bucket with no reading in any series stays empty, never zero.
    expect(source?.values).toEqual([3, null, 4]);
  });

  it("reads the first series when a sum would be meaningless", () => {
    const avg = series({
      id: "a",
      aggregation: "avg",
      additive: false,
      unit: "hours",
    });
    const source = resolvePlotReadout({
      data: data([avg]),
      plotted: [avg],
      rollup: null,
    });
    expect(source).toMatchObject({ kind: "series", total: 350 });
  });

  it("compares a bucket with the nearest earlier reading", () => {
    expect(priorBucketValue([5, null, 7], 2)).toEqual({ index: 0, value: 5 });
    expect(priorBucketValue([null, 7], 1)).toBeNull();
  });
});

describe("plot options", () => {
  it("hatches past the first bucket that is not fully imported", () => {
    expect(importHorizonIndex(data([]), "2030-02-10")).toBe(1);
    expect(importHorizonIndex(data([]), "2030-03-31")).toBeNull();
    expect(importHorizonIndex(data([]), null)).toBeNull();
  });

  it("keeps time-series readings out of floating tooltips", () => {
    const opt = option({
      plotted: [
        series({ metric: "health.hrv", unit: "ms", aggregation: "avg" }),
      ],
    });
    expect(opt.tooltip).toMatchObject({ trigger: "axis", showContent: false });
  });

  it("dashes a line into the partial bucket and resolves the tail to its series", () => {
    const line = series({
      id: "hrv",
      metric: "health.hrv",
      unit: "ms",
      aggregation: "avg",
    });
    const ids = option({ plotted: [line] }).series.map((s) => s.id);
    expect(ids).toContain("hrv");
    expect(ids).toContain("hrv:partial");
    expect(baseSeriesId("hrv:partial")).toBe("hrv");
    expect(isAuxSeriesId("hrv:partial")).toBe(false);
  });

  it("draws a zero line only when values cross zero", () => {
    const flat = option({
      plotted: [series({ metric: "health.hrv", unit: "ms" })],
    });
    expect(flat.series.some((s) => s.id === "__zero__")).toBe(false);
    const signed = option({
      plotted: [
        series({ metric: "health.hrv", unit: "ms", values: [-5, 3, 1] }),
      ],
    });
    expect(signed.series.some((s) => s.id === "__zero__")).toBe(true);
    expect(isAuxSeriesId("__zero__")).toBe(true);
  });

  it("turns a band pair into an envelope plus the low line", () => {
    const p50 = series({
      id: "p50",
      metric: "shipment.transit_p50_hours",
      unit: "hours",
      aggregation: "p50",
      additive: false,
    });
    const p90 = series({
      id: "p90",
      metric: "shipment.transit_p90_hours",
      unit: "hours",
      aggregation: "p90",
      additive: false,
      values: [200, 300, 90],
    });
    const ids = option({
      plotted: [p50, p90],
      primaryUnit: "hours",
      bandPairs: [
        {
          lowMetric: "shipment.transit_p50_hours",
          highMetric: "shipment.transit_p90_hours",
        },
      ],
    }).series.map((s) => String(s.id));
    expect(ids).toContain("p50");
    expect(ids).not.toContain("p90");
    expect(ids.filter((id) => id.startsWith("band:"))).toHaveLength(2);
  });
});
