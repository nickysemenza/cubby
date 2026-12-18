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
});
