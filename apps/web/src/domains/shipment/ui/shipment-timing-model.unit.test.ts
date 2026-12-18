import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  buildRankedCarrierRows,
  buildShippingTakeaway,
  describeCarrierTiming,
  entityInitials,
  extractTimingSummary,
  formatExclusionReason,
  SHIPMENT_TIMING_VIEWS,
  sliceTimingTrendQuery,
} from "./shipment-timing-model";

function makeSeries(
  overrides: Partial<PlotSeriesOut> & {
    id: string;
    metric: PlotSeriesOut["metric"];
  },
): PlotSeriesOut {
  return {
    requestId: "s0",
    label: "Example",
    unit: "days",
    missingPolicy: "gap",
    aggregation: "p50",
    role: "named",
    rank: 0,
    additive: false,
    countNoun: ["package", "packages"],
    semanticTone: null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    values: [3],
    compareValues: null,
    total: 3,
    compareTotal: null,
    count: 5,
    drill: null,
    ...overrides,
  };
}

describe("shipment-timing-model", () => {
  it("extracts timing summary, coverage, exclusions, and trend slice cleanly", () => {
    const spec = SHIPMENT_TIMING_VIEWS.order;
    const data: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "none",
      compareRange: null,
      buckets: [
        {
          key: "2026-04",
          label: "Apr 2026",
          start: "2026-04-01",
          end: "2026-04-30",
          isPartial: false,
        },
      ],
      warnings: [],
      series: [
        makeSeries({
          id: "trend-p50",
          metric: spec.p50Metric,
          total: 4.5,
          count: 8,
          meta: {
            sampleCount: 8,
            sampleCounts: [8],
            eligibleCounts: [10],
            exclusions: [{ reason: "missing_purchase_link", count: 2 }],
            quality: ["partial"],
          },
        }),
        makeSeries({
          id: "trend-p90",
          metric: spec.p90Metric,
          aggregation: "p90",
          total: 9,
          count: 8,
        }),
        makeSeries({
          id: "carrier-p50:VND-A",
          metric: spec.p50Metric,
          breakdownKey: "VND-A",
          breakdownLabel: "Carrier A",
          label: "Carrier A",
          total: 4,
          count: 6,
          meta: { sampleCount: 6, sampleCounts: [6], eligibleCounts: [7] },
        }),
        makeSeries({
          id: "carrier-p90:VND-A",
          metric: spec.p90Metric,
          aggregation: "p90",
          breakdownKey: "VND-A",
          breakdownLabel: "Carrier A",
          label: "Carrier A",
          total: 8,
          count: 6,
        }),
      ],
    };

    const summary = extractTimingSummary(data, spec);
    expect(summary.overall.p50).toBe(4.5);
    expect(summary.overall.p90).toBe(9);
    expect(summary.overall.sampleCount).toBe(8);
    expect(summary.overall.cohortCount).toBe(10);
    expect(summary.overall.coverageShare).toBeCloseTo(0.8);
    expect(summary.overall.exclusions).toEqual([
      { reason: "missing_purchase_link", count: 2 },
    ]);
    expect(summary.byCarrier.get("VND-A")).toMatchObject({
      p50: 4,
      p90: 8,
      sampleCount: 6,
      cohortCount: 7,
    });

    const trend = sliceTimingTrendQuery(data, spec);
    expect(trend?.series.map((s) => s.id)).toEqual(["trend-p50", "trend-p90"]);

    const takeaway = buildShippingTakeaway(spec, summary.overall);
    expect(takeaway).toContain("4.5 days");
    expect(takeaway).toContain("9 days");
    expect(takeaway).toContain("8 of 10");
    expect(takeaway).toContain("80%");
  });

  it("merges carrier volume, share, change, and timing while keeping Other and Unassigned separate", () => {
    const volumeData: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "previous_period",
      compareRange: { dateFrom: "2026-03-01", dateTo: "2026-03-31" },
      buckets: [
        {
          key: "2026-04",
          label: "Apr 2026",
          start: "2026-04-01",
          end: "2026-04-30",
          isPartial: false,
        },
      ],
      warnings: [],
      series: [
        makeSeries({
          id: "v:VND-A",
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: "VND-A",
          breakdownLabel: "Carrier A",
          label: "Carrier A",
          total: 10,
          compareTotal: 8,
          role: "named",
        }),
        makeSeries({
          id: "v:__other__",
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: "__other__",
          breakdownLabel: "Other (2)",
          label: "Other (2)",
          total: 4,
          compareTotal: 4,
          role: "other",
        }),
        makeSeries({
          id: "v:__unknown_carrier__",
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: "__unknown_carrier__",
          breakdownLabel: "Unknown carrier",
          label: "Unknown carrier",
          total: 6,
          compareTotal: 2,
          role: "unresolved",
        }),
        makeSeries({
          id: "v:__rollup__",
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: "__rollup__",
          breakdownLabel: "Total",
          label: "Total",
          total: 20,
          compareTotal: 14,
          role: "rollup",
        }),
      ],
    };

    const timingByCarrier = new Map([
      [
        "VND-A",
        {
          key: "VND-A",
          label: "Carrier A",
          role: "named" as const,
          p50: 3,
          p90: 6,
          sampleCount: 8,
          cohortCount: 10,
          coverageShare: 0.8,
          exclusions: [],
        },
      ],
    ]);

    const ranked = buildRankedCarrierRows({
      volumeData,
      timingByCarrier,
      resolveColor: () => "#b85c38",
      fallbackColor: "#7a7a7a",
    });

    expect(ranked.totalShipments).toBe(20);
    // Named first, then Other, then Unassigned
    expect(ranked.rows.map((r) => r.role)).toEqual([
      "named",
      "other",
      "unresolved",
    ]);
    expect(ranked.rows[0]?.volumeShare).toBeCloseTo(0.5);
    expect(ranked.rows[0]?.volumeDeltaText).toBe("+2");
    expect(ranked.rows[0]?.p50).toBe(3);
    expect(ranked.rows[0]?.p90).toBe(6);
  });

  it("formats initials, exclusion reasons, and accessible timing descriptions", () => {
    expect(entityInitials("Example Express")).toBe("EE");
    expect(entityInitials("ParcelCo")).toBe("PA");
    expect(formatExclusionReason("label_only")).toBe(
      "Label created only (no dispatch)",
    );
    expect(
      describeCarrierTiming(
        {
          label: "Carrier A",
          p50: 3.5,
          p90: 7,
          timingSampleCount: 12,
          timingCohortCount: 15,
        },
        "days",
      ),
    ).toContain("median 3.5 days");
  });
});
