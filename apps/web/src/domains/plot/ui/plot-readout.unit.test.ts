import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import { baseSeriesId, isAuxSeriesId, resolveCardTotal } from "./plot-layout";
import {
  buildPlotMainOption,
  importHorizonIndex,
  resolveSeriesStyles,
  type PlotMainOptionInput,
} from "./plot-options";
import {
  priorBucketValue,
  readSeriesBucketMeta,
  resolvePlotReadout,
} from "./plot-readout";
import { data, series } from "./plot-readout.fixtures";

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

  it("keeps independent or differently aggregated populations out of the total", () => {
    const net = series({ total: 100 });
    for (const other of [
      series({
        requestId: "gross",
        metric: "expense.spending_gross",
        total: 100,
      }),
      series({ aggregation: "avg", total: 100 }),
    ]) {
      const plotted = [net, other];
      expect.soft(resolveCardTotal(null, plotted, true)).toBeNull();
      expect
        .soft(
          resolvePlotReadout({ data: data(plotted), plotted, rollup: null }),
        )
        .toMatchObject({ kind: "series", total: 100 });
    }
  });

  it("keeps missing totals distinct from an observed zero in Rows", () => {
    const missing = series({ total: null });
    const zero = series({ total: 0 });
    expect.soft(resolveCardTotal(null, [missing], true)).toBeNull();
    expect.soft(resolveCardTotal(null, [zero, missing], true)).toBeNull();
    expect(resolveCardTotal(null, [zero], true)).toBe(0);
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
    expect(importHorizonIndex(data([]), "2029-12-01")).toBe(0);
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

  it("bridges only single-bucket internal gaps as an auxiliary markLine without mutating data", () => {
    const hrv = series({
      id: "hrv",
      metric: "health.hrv",
      unit: "ms",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      values: [50, null, 60],
    });
    const opt = option({
      plotted: [hrv],
      primaryUnit: "ms",
      gapMode: "bridge_single",
    });
    expect(opt.series.some((s) => s.id === "hrv__gap_bridge")).toBe(true);
    expect(isAuxSeriesId("hrv__gap_bridge")).toBe(true);
    // Original series values remain untouched (null stays null).
    expect(hrv.values).toEqual([50, null, 60]);
  });

  it("avoids double smoothing coaching.trend_weight when rolling trendline is requested", () => {
    const trendWeight = series({
      id: "tw",
      metric: "coaching.trend_weight",
      unit: "pounds",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      values: [165, 164.8, 164.6],
    });
    const opt = option({
      plotted: [trendWeight],
      primaryUnit: "pounds",
      trendline: "rolling",
    });
    expect(opt.series.some((s) => s.id === "tw__trend")).toBe(false);
  });

  it("renders rich numeric floating tooltip when showFloatingTooltip is enabled", () => {
    const hrv = series({
      id: "hrv",
      label: "HRV",
      metric: "health.hrv",
      unit: "ms",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      values: [48, 52, 55],
      compareValues: [45, 50, 51],
      meta: {
        sampleCounts: [30, 28, 15],
        eligibleCounts: [31, 28, 15],
        quality: ["observed", "observed", "partial"],
      },
    });
    const opt = option({
      plotted: [hrv],
      primaryUnit: "ms",
      trendline: "rolling",
      showFloatingTooltip: true,
    });
    const formatter = opt.tooltip.formatter as (p: {
      dataIndex: number;
    }) => string;
    expect(typeof formatter).toBe("function");
    const html = formatter({ dataIndex: 1 });
    expect(html).toContain("HRV (ms)");
    expect(html).toContain("52 ms");
    expect(html).toContain("prior: 50 ms");
    expect(html).toContain("28 expenses");
    expect(html).toContain("3m avg");
    expect(readSeriesBucketMeta(hrv, 1)).toMatchObject({
      sampleCount: 28,
      eligibleCount: 28,
      quality: "observed",
    });
  });

  it("excludes Awake from sleep stage readout sums and per-bucket compareValues", () => {
    const deep = series({
      id: "deep",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "asleepDeep",
      values: [1.5, 1.4, 1.6],
      compareValues: [1.3, 1.2, 1.5],
      total: 1.5,
      compareTotal: 1.33,
    });
    const core = series({
      id: "core",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "asleepCore",
      values: [4.5, 4.6, 4.4],
      compareValues: [4.2, 4.3, 4.1],
      total: 4.5,
      compareTotal: 4.2,
    });
    const awake = series({
      id: "awake",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "awake",
      values: [0.8, 0.7, 0.9],
      compareValues: [0.9, 0.8, 0.6],
      total: 0.8,
      compareTotal: 0.77,
    });
    const source = resolvePlotReadout({
      data: data([deep, core, awake]),
      plotted: [deep, core, awake],
      rollup: null,
      negativeKeys: new Set(["awake"]),
    });
    expect(source?.kind).toBe("sum");
    expect(source?.total).toBeCloseTo(6, 6);
    expect(source?.compareTotal).toBeCloseTo(5.53, 6);
    expect(source?.compareValues?.[0]).toBeCloseTo(5.5, 6);
  });
});
