import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import {
  buildPlotLaneOptions,
  buildPlotMainOption,
  resolveSeriesStyles,
  type PlotMainOptionInput,
} from "./plot-options";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

function buildMain(
  overrides: Partial<PlotMainOptionInput> & {
    plotted: PlotSeriesOut[];
    data?: PlotQueryOutput;
  },
) {
  const data = overrides.data ?? makePlotData(overrides.plotted);
  return buildPlotMainOption({
    data,
    layout: "overlay",
    breakdownMode: "amount",
    tokens: TEST_CHART_TOKENS,
    styles: resolveSeriesStyles(overrides.plotted, TEST_CHART_TOKENS),
    seriesById: new Map(overrides.plotted.map((s) => [s.id, s])),
    trendline: "none",
    primaryUnit: overrides.plotted[0]?.unit ?? "currency_cents",
    negativeKeys: new Set(),
    averageLine: null,
    compareTotal: null,
    netTotal: null,
    ...overrides,
  }) as {
    yAxis?: unknown;
    series?: Array<Record<string, unknown>>;
  };
}

describe("plot-options safeguards", () => {
  it("never emits dual Y-axes on overlay even if unlike-unit series are passed", () => {
    const money = makeSeries({
      id: "money",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Groceries",
      unit: "currency_cents",
      breakdownKey: null,
      values: [4200, 3800, 5100],
      total: 13100,
    });
    const meals = makeSeries({
      id: "meals",
      requestId: "r1",
      metric: "meal.count",
      label: "Meals",
      unit: "count",
      breakdownKey: null,
      values: [14, 16, 12],
      total: 42,
    });

    const opt = buildMain({
      layout: "overlay",
      plotted: [money, meals],
      primaryUnit: "currency_cents",
    });

    expect(Array.isArray(opt.yAxis)).toBe(false);
    expect(opt.yAxis).toMatchObject({ position: "left", type: "value" });
  });

  it("refuses percentage share mode for signed spending and preserves negative contributions", () => {
    const purchases = makeSeries({
      id: "r0:purchases",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Purchases",
      unit: "currency_cents",
      breakdownKey: "purchases",
      values: [5000, 4000, 3000],
      total: 12000,
    });
    const credits = makeSeries({
      id: "r0:credits",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Credits",
      unit: "currency_cents",
      breakdownKey: "credits",
      values: [-1500, 0, -500],
      total: -2000,
    });

    const opt = buildMain({
      layout: "breakdown",
      breakdownMode: "percent",
      plotted: [purchases, credits],
      primaryUnit: "currency_cents",
    });

    const creditSeries = opt.series?.find((s) => s.id === "r0:credits");
    expect(creditSeries?.stack).toBe("total");
    expect(creditSeries?.stackStrategy).toBe("samesign");
    const creditData = creditSeries?.data as Array<{ value: number | null }>;
    expect(creditData.map((d) => d.value)).toEqual([-1500, 0, -500]);

    const yAxis = opt.yAxis as { max?: number };
    expect(yAxis.max).toBeUndefined();
  });

  it("falls back from donut to signed stacked bars when signed spending is present", () => {
    const purchases = makeSeries({
      id: "r0:purchases",
      requestId: "r0",
      unit: "currency_cents",
      breakdownKey: "purchases",
      values: [5000, 4000, 3000],
      total: 12000,
    });
    const credits = makeSeries({
      id: "r0:credits",
      requestId: "r0",
      unit: "currency_cents",
      breakdownKey: "credits",
      values: [-1500, 0, -500],
      total: -2000,
    });

    const opt = buildMain({
      layout: "donut",
      plotted: [purchases, credits],
      primaryUnit: "currency_cents",
    });

    expect(opt.series?.some((s) => s.type === "pie")).toBe(false);
    expect(opt.series?.some((s) => s.type === "bar")).toBe(true);
  });

  it("pins labeled edge markers for out-of-bounds extremes in focus mode on overlay and lanes", () => {
    const buckets = Array.from({ length: 10 }, (_, i) => ({
      key: `2030-01-${String(i + 1).padStart(2, "0")}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${String(i + 1).padStart(2, "0")}`,
      end: `2030-01-${String(i + 1).padStart(2, "0")}`,
      isPartial: false,
    }));
    const weight = makeSeries({
      id: "weight",
      requestId: "r0",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [
        170.1, 170.2, 170.0, 170.3, 170.1, 170.2, 170.0, 170.4, 210.0, 140.0,
      ],
      total: 171.13,
    });
    const plotData: PlotQueryOutput = {
      ...makePlotData([weight]),
      buckets,
      series: [weight],
    };

    const overlayOpt = buildMain({
      data: plotData,
      layout: "overlay",
      plotted: [weight],
      primaryUnit: "pounds",
      scaleMode: "focus",
    });
    const overlaySeries = overlayOpt.series?.find((s) => s.id === "weight") as {
      markPoint?: {
        clip?: boolean;
        data?: Array<{
          coord: [number, number];
          value: number;
          label?: { formatter?: string };
        }>;
      };
    };
    expect(overlaySeries?.markPoint?.clip).toBe(false);
    expect(overlaySeries?.markPoint?.data).toHaveLength(2);
    expect(overlaySeries?.markPoint?.data?.map((d) => d.value)).toEqual([
      210, 140,
    ]);
    expect(overlaySeries?.markPoint?.data?.[0]?.label?.formatter).toContain(
      "↑",
    );
    expect(overlaySeries?.markPoint?.data?.[1]?.label?.formatter).toContain(
      "↓",
    );

    const laneOpts = buildPlotLaneOptions({
      data: plotData,
      plotted: [weight],
      tokens: TEST_CHART_TOKENS,
      styles: resolveSeriesStyles([weight], TEST_CHART_TOKENS),
      trendline: "none",
      scaleMode: "focus",
    }) as Array<{ series?: Array<Record<string, unknown>> }>;
    const laneSeries = laneOpts[0]?.series?.find((s) => s.id === "weight") as {
      markPoint?: {
        clip?: boolean;
        data?: Array<{ value: number }>;
      };
    };
    expect(laneSeries?.markPoint?.clip).toBe(false);
    expect(laneSeries?.markPoint?.data?.map((d) => d.value)).toEqual([
      210, 140,
    ]);
  });

  it("draws straight segments (smooth: 0) on breakdown prior-total and net-total lines", () => {
    const s = makeSeries({
      id: "r0:a",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Category A",
      unit: "currency_cents",
      breakdownKey: "a",
      values: [5000, 4000, 3000],
      total: 12000,
    });
    const opt = buildMain({
      layout: "breakdown",
      plotted: [s],
      primaryUnit: "currency_cents",
      compareTotal: [4500, 4200, 3100],
      netTotal: [4800, 3900, 2900],
    });

    const priorLine = opt.series?.find((item) => item.id === "__prior_total__");
    const netLine = opt.series?.find((item) => item.id === "__net_total__");
    expect(priorLine?.smooth).toBe(0);
    expect(netLine?.smooth).toBe(0);
  });

  it("applies per-series trendline, gap, scale, and comparison visibility independently in synced lanes", () => {
    const buckets = Array.from({ length: 5 }, (_, i) => ({
      key: `2030-01-0${i + 1}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-0${i + 1}`,
      end: `2030-01-0${i + 1}`,
      isPartial: false,
    }));
    const sA = makeSeries({
      id: "sA",
      requestId: "reqA",
      metric: "coaching.scale_weight",
      label: "Series A",
      unit: "pounds",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [160, null, 162, 165, 168],
      compareValues: [158, 159, 160, 161, 162],
      total: 163.75,
    });
    const sB = makeSeries({
      id: "sB",
      requestId: "reqB",
      metric: "health.sleep_duration",
      label: "Series B",
      unit: "hours",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [7.0, null, 7.5, 7.2, 7.8],
      compareValues: [6.8, 7.0, 7.1, 7.0, 7.2],
      total: 7.38,
    });
    const plotData: PlotQueryOutput = {
      ...makePlotData([sA, sB]),
      buckets,
      series: [sA, sB],
    };

    const laneOpts = buildPlotLaneOptions({
      data: plotData,
      plotted: [sA, sB],
      tokens: TEST_CHART_TOKENS,
      styles: resolveSeriesStyles([sA, sB], TEST_CHART_TOKENS),
      trendline: "none",
      scaleMode: "auto",
      gapMode: "open",
      seriesDisplay: {
        reqA: {
          trendline: "linear",
          gapMode: "bridge_single",
          scaleMode: "log",
          showCompare: false,
        },
      },
    }) as Array<{
      yAxis?: { type?: string };
      series?: Array<Record<string, unknown>>;
    }>;

    // Lane A gets log scale, linear trend, gap bridge, and hides comparison.
    expect(laneOpts[0]?.yAxis?.type).toBe("log");
    expect(laneOpts[0]?.series?.some((s) => s.id === "sA__trend")).toBe(true);
    expect(laneOpts[0]?.series?.some((s) => s.id === "sA__gap_bridge")).toBe(
      true,
    );
    expect(laneOpts[0]?.series?.some((s) => s.id === "sA__compare")).toBe(
      false,
    );

    // Lane B inherits panel defaults (value scale, no trend, open gap, compare visible).
    expect(laneOpts[1]?.yAxis?.type).toBe("value");
    expect(laneOpts[1]?.series?.some((s) => s.id === "sB__trend")).toBe(false);
    expect(laneOpts[1]?.series?.some((s) => s.id === "sB__gap_bridge")).toBe(
      false,
    );
    expect(laneOpts[1]?.series?.some((s) => s.id === "sB__compare")).toBe(true);
  });

  it("keeps a single shared Y-axis on multi-series overlay even when one series overrides scaleMode", () => {
    const sA = makeSeries({
      id: "sA",
      requestId: "reqA",
      metric: "coaching.scale_weight",
      label: "Series A",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [160, 165, 170],
      total: 165,
    });
    const sB = makeSeries({
      id: "sB",
      requestId: "reqB",
      metric: "coaching.trend_weight",
      label: "Series B",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [161, 164, 169],
      total: 164.6,
    });

    const opt = buildMain({
      layout: "overlay",
      plotted: [sA, sB],
      primaryUnit: "pounds",
      scaleMode: "linear",
      seriesDisplay: {
        reqA: { scaleMode: "log" },
      },
    });

    expect(Array.isArray(opt.yAxis)).toBe(false);
    expect(opt.yAxis).toMatchObject({ position: "left", type: "value" });
  });

  it("applies sharedYExtent on signed breakdown, overlay, and lanes while preserving percent 0–100 and ordinary defaults", () => {
    const pos = makeSeries({
      id: "r0:pos",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Category A",
      unit: "currency_cents",
      breakdownKey: "pos",
      values: [5000, 4000, 3000],
      total: 12000,
    });
    const neg = makeSeries({
      id: "r0:neg",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Refunds",
      unit: "currency_cents",
      breakdownKey: "neg",
      values: [-1500, 0, -500],
      total: -2000,
    });

    // Ordinary breakdown chart without sharedYExtent keeps min/max undefined.
    const ordinaryBreakdown = buildMain({
      layout: "breakdown",
      breakdownMode: "amount",
      plotted: [pos, neg],
      primaryUnit: "currency_cents",
    });
    expect(ordinaryBreakdown.yAxis).toMatchObject({
      type: "value",
      min: undefined,
      max: undefined,
    });

    // Signed stacked volume with sharedYExtent adopts the explicit bounds.
    const sharedBreakdown = buildMain({
      layout: "breakdown",
      breakdownMode: "amount",
      plotted: [pos, neg],
      primaryUnit: "currency_cents",
      sharedYExtent: { min: -2000, max: 6000, yAxisType: "value" },
    });
    expect(sharedBreakdown.yAxis).toMatchObject({
      type: "value",
      min: -2000,
      max: 6000,
    });

    // Percent share always preserves 0–100 even if a non-percent sharedYExtent is passed.
    const posOnly = makeSeries({
      id: "r0:pos2",
      requestId: "r0",
      metric: "shipment.count",
      label: "Carrier A",
      unit: "count",
      breakdownKey: "a",
      values: [4, 6, 2],
      total: 12,
    });
    const sharedPercent = buildMain({
      layout: "breakdown",
      breakdownMode: "percent",
      plotted: [posOnly],
      primaryUnit: "count",
      sharedYExtent: { min: 0, max: 20, yAxisType: "value" },
    });
    expect(sharedPercent.yAxis).toMatchObject({
      type: "value",
      min: 0,
      max: 100,
    });

    // Overlay and lanes apply compatible sharedYExtent without disturbing per-series display overrides.
    const weightA = makeSeries({
      id: "wA",
      requestId: "reqW",
      metric: "coaching.scale_weight",
      label: "Group A",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [165, 166, 167],
      total: 166,
    });
    const weightB = makeSeries({
      id: "wB",
      requestId: "reqW",
      metric: "coaching.scale_weight",
      label: "Group B",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [170, 171, 172],
      total: 171,
    });
    const sharedOverlay = buildMain({
      layout: "overlay",
      plotted: [weightA, weightB],
      primaryUnit: "pounds",
      sharedYExtent: { min: 160, max: 180, yAxisType: "value" },
    });
    expect(sharedOverlay.yAxis).toMatchObject({
      type: "value",
      min: 160,
      max: 180,
    });

    const laneOpts = buildPlotLaneOptions({
      data: makePlotData([weightA, weightB]),
      plotted: [weightA, weightB],
      tokens: TEST_CHART_TOKENS,
      styles: resolveSeriesStyles([weightA, weightB], TEST_CHART_TOKENS),
      trendline: "none",
      seriesDisplay: { reqW: { trendline: "linear" } },
      sharedYExtent: { min: 160, max: 180, yAxisType: "value" },
    }) as Array<{
      yAxis?: { type?: string; min?: number; max?: number };
      series?: Array<Record<string, unknown>>;
    }>;
    expect(laneOpts[0]?.yAxis).toMatchObject({
      type: "value",
      min: 160,
      max: 180,
    });
    expect(laneOpts[1]?.yAxis).toMatchObject({
      type: "value",
      min: 160,
      max: 180,
    });
    // Per-series trendline override remains active on both lanes.
    expect(laneOpts[0]?.series?.some((s) => s.id === "wA__trend")).toBe(true);
    expect(laneOpts[1]?.series?.some((s) => s.id === "wB__trend")).toBe(true);
  });

  it("never clobbers local focus bounds or mismatched log/value axes with sharedYExtent", () => {
    const buckets = Array.from({ length: 10 }, (_, i) => ({
      key: `2030-01-${String(i + 1).padStart(2, "0")}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${String(i + 1).padStart(2, "0")}`,
      end: `2030-01-${String(i + 1).padStart(2, "0")}`,
      isPartial: false,
    }));
    const outlierSeries = makeSeries({
      id: "outlier",
      requestId: "r0",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [
        170.1, 170.2, 170.0, 170.3, 170.1, 170.2, 170.0, 170.4, 210.0, 140.0,
      ],
      total: 171.13,
    });
    const plotData: PlotQueryOutput = {
      ...makePlotData([outlierSeries]),
      buckets,
      series: [outlierSeries],
    };

    const focusedOverlay = buildMain({
      data: plotData,
      layout: "overlay",
      plotted: [outlierSeries],
      primaryUnit: "pounds",
      scaleMode: "focus",
      sharedYExtent: { min: 130, max: 220, yAxisType: "value" },
    });
    const focusAxis = focusedOverlay.yAxis as { min?: number; max?: number };
    expect(focusAxis.min).toBeGreaterThan(140);
    expect(focusAxis.max).toBeLessThan(210);

    // Log axis ignores a linear sharedYExtent.
    const logSeries = makeSeries({
      id: "logS",
      requestId: "r0",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [10, 20, 40],
      total: 23.3,
    });
    const logOverlay = buildMain({
      layout: "overlay",
      plotted: [logSeries],
      primaryUnit: "pounds",
      scaleMode: "log",
      sharedYExtent: { min: 0, max: 50, yAxisType: "value" },
    });
    expect(logOverlay.yAxis).toMatchObject({
      type: "log",
      min: undefined,
      max: undefined,
    });
  });
});

it("renders an isolated observation even with line symbols disabled", () => {
  const weight = makeSeries({
    id: "isolated",
    metric: "coaching.scale_weight",
    unit: "pounds",
    additive: false,
    aggregation: "avg",
    breakdownKey: null,
    values: [null, 155, null],
  });
  const option = buildMain({ plotted: [weight] });
  expect(option.series?.find((s) => s.id === weight.id)).toMatchObject({
    showSymbol: false,
    markPoint: { data: [{ coord: [1, 155], symbol: "circle" }] },
  });
});
