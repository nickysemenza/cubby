import type { PlotBucket, PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import { series as makeSeries } from "./plot-readout.fixtures";
import {
  buildPairedLaneOption,
  buildPairedLaneSpine,
  buildRelationshipScatterOption,
  formatSlopeInUnits,
  plotUnitDisplayFactor,
} from "./plot-relationship";
import { analyzeRelationship } from "./plot-statistics";

function makeDayBuckets(count: number): PlotBucket[] {
  return Array.from({ length: count }, (_, i) => {
    const day = String(i + 1).padStart(2, "0");
    return {
      key: `2030-01-${day}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${day}`,
      end: `2030-01-${day}`,
      isPartial: false,
    };
  });
}

describe("plot-relationship slope, fit, and axis units", () => {
  it("converts both X and Y units for slope including cents and durations", () => {
    expect(plotUnitDisplayFactor("currency_cents")).toBe(0.01);
    expect(plotUnitDisplayFactor("hours")).toBe(1);
    expect(plotUnitDisplayFactor("days")).toBe(1);
    expect(plotUnitDisplayFactor("minutes")).toBe(1);
    expect(plotUnitDisplayFactor("ms")).toBe(1);

    // X = 100, 200, 300 cents; Y = 1, 2, 3 count -> raw slope = 0.01 -> +1 count per $
    expect(formatSlopeInUnits(0.01, "currency_cents", "count")).toBe(
      "+1 count per $",
    );
    // X = 1, 2, 3 count; Y = 100, 200, 300 cents -> raw slope = 100 -> +1 $ per count
    expect(formatSlopeInUnits(100, "count", "currency_cents")).toBe(
      "+1 $ per count",
    );
    // Both axes in cents -> factors cancel
    expect(formatSlopeInUnits(2, "currency_cents", "currency_cents")).toBe(
      "+2 $ per $",
    );
    // Cents vs duration (hours) and duration vs cents
    expect(formatSlopeInUnits(0.01, "currency_cents", "hours")).toBe(
      "+1 h per $",
    );
    expect(formatSlopeInUnits(250, "hours", "currency_cents")).toBe(
      "+2.5 $ per h",
    );
    // Duration vs duration
    expect(formatSlopeInUnits(15, "days", "minutes")).toBe("+15 min per days");
    // Small non-zero slope does not collapse to 0
    expect(formatSlopeInUnits(0.0025, "hours", "days")).toBe(
      "+0.0025 days per h",
    );
  });

  it("builds scatter fit line and axis formatters in matching units for cents and durations", () => {
    const buckets = makeDayBuckets(3);
    const xSeries: PlotSeriesOut = makeSeries({
      id: "spend",
      label: "Spend",
      unit: "currency_cents",
      breakdownKey: null,
      values: [100, 200, 300],
      total: 600,
    });
    const ySeries: PlotSeriesOut = makeSeries({
      id: "sleep",
      label: "Sleep",
      unit: "hours",
      breakdownKey: null,
      values: [6, 7, 8],
      total: 21,
    });
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries,
      ySeries,
    });

    expect(analysis.ols?.slope).toBeCloseTo(0.01, 10);
    expect(
      formatSlopeInUnits(analysis.ols!.slope, xSeries.unit, ySeries.unit),
    ).toBe("+1 h per $");

    const opt = buildRelationshipScatterOption({
      analysis,
      xSeries,
      ySeries,
      transform: "levels",
      showFit: true,
      selectedIndex: null,
      tokens: TEST_CHART_TOKENS,
      xColor: "#111",
      yColor: "#222",
    }) as {
      xAxis: { name: string; axisLabel: { formatter: (v: number) => string } };
      yAxis: { name: string; axisLabel: { formatter: (v: number) => string } };
      series: Array<{ id?: string; data?: unknown[] }>;
    };

    expect(opt.xAxis.name).toBe("Spend ($)");
    expect(opt.yAxis.name).toBe("Sleep (h)");
    expect(opt.xAxis.axisLabel.formatter(200)).toBe("$2");
    expect(opt.yAxis.axisLabel.formatter(7.5)).toBe("7.5h");

    const fit = opt.series.find((s) => s.id === "relationship-ols-fit");
    expect(fit?.data).toEqual([
      [100, 6],
      [300, 8],
    ]);
  });
});

describe("plot-relationship paired lanes time spine", () => {
  it("preserves the complete aligned time spine with nulls across missing intervals", () => {
    const buckets = makeDayBuckets(10);
    // Observed only on day 1 (index 0) and day 10 (index 9); 8 missing days between them.
    const xSeries: PlotSeriesOut = makeSeries({
      id: "x",
      label: "Spend",
      unit: "currency_cents",
      breakdownKey: null,
      values: [100, null, null, null, null, null, null, null, null, 400],
      total: 500,
    });
    const ySeries: PlotSeriesOut = makeSeries({
      id: "y",
      label: "Meals",
      unit: "count",
      breakdownKey: null,
      values: [1, null, null, null, null, null, null, null, null, 4],
      total: 5,
    });
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries,
      ySeries,
      lag: 0,
    });

    const spine = buildPairedLaneSpine(buckets, analysis, 0);
    expect(spine).toHaveLength(10);
    expect(spine.map((s) => s.xValue)).toEqual([
      100,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      400,
    ]);
    expect(spine.map((s) => s.yValue)).toEqual([
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      4,
    ]);

    const xOpt = buildPairedLaneOption({
      spine,
      series: xSeries,
      which: "x",
      transform: "levels",
      tokens: TEST_CHART_TOKENS,
      color: "#111",
      showXAxisLabel: false,
    }) as {
      xAxis: { data: string[] };
      series: Array<{
        connectNulls?: boolean;
        data?: Array<null | { value: number; pairIndex: number | null }>;
      }>;
    };

    expect(xOpt.xAxis.data).toHaveLength(10);
    expect(xOpt.xAxis.data[0]).toBe("Jan 1");
    expect(xOpt.xAxis.data[9]).toBe("Jan 10");
    expect(xOpt.series[0]?.connectNulls).toBe(false);
    expect(
      xOpt.series[0]?.data?.map((d) => (d === null ? null : d.value)),
    ).toEqual([100, null, null, null, null, null, null, null, null, 400]);
  });

  it("aligns the paired lane spine to the lag window without dropping missing slots", () => {
    const buckets = makeDayBuckets(6);
    const xSeries: PlotSeriesOut = makeSeries({
      id: "x",
      label: "Sleep",
      unit: "hours",
      breakdownKey: null,
      values: [7, null, 8, 6.5, null, null],
      total: 21.5,
    });
    const ySeries: PlotSeriesOut = makeSeries({
      id: "y",
      label: "Weight",
      unit: "pounds",
      breakdownKey: null,
      values: [null, null, 170, null, 169, 168.5],
      total: 507.5,
    });
    const analysis = analyzeRelationship({
      buckets,
      granularity: "day",
      xSeries,
      ySeries,
      lag: 2,
    });

    // Lag +2 on 6 buckets -> 4 aligned candidate slots: (0,2), (1,3), (2,4), (3,5).
    const spine = buildPairedLaneSpine(buckets, analysis, 2);
    expect(spine).toHaveLength(4);
    expect(spine.map((s) => s.xValue)).toEqual([7, null, 8, 6.5]);
    expect(spine.map((s) => s.yValue)).toEqual([170, null, 169, 168.5]);
  });
});
