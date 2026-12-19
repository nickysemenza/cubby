import type { CoachingOverviewOut } from "@cubby/schemas/coaching";
import {
  evaluatePlotFormula,
  PLOT_METRIC_BY_ID,
  type PlotFormulaRequest,
  type PlotGranularity,
  type PlotMetricId,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { buildTimeSpine } from "../spine";
import { runCoachingPlotSource, type LoadCoachingOverview } from "./coaching";

function runCoachingMetric(
  metric: PlotMetricId,
  requestId: string,
  range: { dateFrom: string; dateTo: string },
  granularity: PlotGranularity,
  loadOverview: LoadCoachingOverview,
  queryCache = new Map<string, Promise<unknown>>(),
) {
  const spine = buildTimeSpine(range.dateFrom, range.dateTo, granularity);
  return runCoachingPlotSource(
    {
      operationContext: {
        actorContext: { channel: "web" },
      } as AuthenticatedOperationContext,
      ...range,
      granularity,
      compare: "none",
      compareRange: null,
      spine,
      compareSpine: null,
      request: { metric },
      requestId,
      descriptor: PLOT_METRIC_BY_ID.get(metric)!,
      seriesIndex: 0,
      queryCache,
    },
    loadOverview,
  );
}

const SCALE_MINUS_TREND: PlotFormulaRequest = {
  id: "scale-minus-trend",
  label: "Scale − trend",
  expression: {
    nodes: [
      { op: "ref", requestId: "scale" },
      { op: "ref", requestId: "trend" },
      { op: "sub", left: 0, right: 1 },
    ],
  },
};

describe("runCoachingPlotSource dayMasks", () => {
  it("rejects equal weekly counts on disjoint days and accepts aligned days", async () => {
    const range = { dateFrom: "2026-01-05", dateTo: "2026-01-11" };
    // Week 2026-01-05..2026-01-11: scale on Monday (bit 0), trend on Friday (bit 4).
    const disjointLoad: LoadCoachingOverview = async () =>
      ({
        series: [
          { date: "2026-01-05", scaleWeightKg: 80, trendWeightKg: null },
          { date: "2026-01-09", scaleWeightKg: null, trendWeightKg: 79 },
        ],
      }) as unknown as CoachingOverviewOut;

    const disjointCache = new Map<string, Promise<unknown>>();
    const scaleDisjoint = await runCoachingMetric(
      "coaching.scale_weight",
      "scale",
      range,
      "week",
      disjointLoad,
      disjointCache,
    );
    const trendDisjoint = await runCoachingMetric(
      "coaching.trend_weight",
      "trend",
      range,
      "week",
      disjointLoad,
      disjointCache,
    );

    expect(scaleDisjoint.series[0]?.meta).toEqual({
      sampleCount: 1,
      sampleCounts: [1],
      dayMasks: [1 << 0],
    });
    expect(trendDisjoint.series[0]?.meta).toEqual({
      sampleCount: 1,
      sampleCounts: [1],
      dayMasks: [1 << 4],
    });

    const disjointFormula = evaluatePlotFormula(SCALE_MINUS_TREND, {
      bucketCount: 1,
      granularity: "week",
      series: [scaleDisjoint.series[0]!, trendDisjoint.series[0]!],
    });
    expect(disjointFormula.total).toBeNull();
    expect(
      disjointFormula.formula.warnings.some((w) =>
        w.includes("different days within a bucket"),
      ),
    ).toBe(true);

    // Aligned days: both scale and trend observed on Mon + Fri.
    const alignedLoad: LoadCoachingOverview = async () =>
      ({
        series: [
          { date: "2026-01-05", scaleWeightKg: 80, trendWeightKg: 79 },
          { date: "2026-01-09", scaleWeightKg: 80, trendWeightKg: 79 },
        ],
      }) as unknown as CoachingOverviewOut;

    const alignedCache = new Map<string, Promise<unknown>>();
    const scaleAligned = await runCoachingMetric(
      "coaching.scale_weight",
      "scale",
      range,
      "week",
      alignedLoad,
      alignedCache,
    );
    const trendAligned = await runCoachingMetric(
      "coaching.trend_weight",
      "trend",
      range,
      "week",
      alignedLoad,
      alignedCache,
    );

    const alignedFormula = evaluatePlotFormula(SCALE_MINUS_TREND, {
      bucketCount: 1,
      granularity: "week",
      series: [scaleAligned.series[0]!, trendAligned.series[0]!],
    });
    expect(alignedFormula.total).not.toBeNull();
    expect(alignedFormula.total).toBeCloseTo(
      scaleAligned.series[0]!.total! - trendAligned.series[0]!.total!,
      5,
    );
    expect(alignedFormula.formula.warnings).toEqual([]);
  });

  it("omits dayMasks at day granularity and preserves aligned daily totals", async () => {
    const range = { dateFrom: "2026-01-05", dateTo: "2026-01-06" };
    const load: LoadCoachingOverview = async () =>
      ({
        series: [
          { date: "2026-01-05", scaleWeightKg: 80, trendWeightKg: 79 },
          { date: "2026-01-06", scaleWeightKg: 81, trendWeightKg: 80 },
        ],
      }) as unknown as CoachingOverviewOut;

    const scale = await runCoachingMetric(
      "coaching.scale_weight",
      "scale",
      range,
      "day",
      load,
    );
    const trend = await runCoachingMetric(
      "coaching.trend_weight",
      "trend",
      range,
      "day",
      load,
    );

    expect(scale.series[0]?.meta?.dayMasks).toBeUndefined();
    expect(trend.series[0]?.meta?.dayMasks).toBeUndefined();

    const out = evaluatePlotFormula(SCALE_MINUS_TREND, {
      bucketCount: 2,
      granularity: "day",
      series: [scale.series[0]!, trend.series[0]!],
    });
    expect(out.total).toBeCloseTo(
      scale.series[0]!.total! - trend.series[0]!.total!,
      5,
    );
    expect(out.formula.warnings).toEqual([]);
  });
});
