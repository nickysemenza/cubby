import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildRankedCarrierRows,
  buildShipmentRowsQueryInput,
  buildShippingTakeaway,
  describeCarrierTiming,
  describeReportFilterCompatibility,
  entityInitials,
  extractTimingSummary,
  formatExclusionReason,
  hasTimingSpecData,
  isNamedCarrierKey,
  OTHER_CARRIER_KEY,
  resolveOtherExcludeCarriers,
  SHIPMENT_TIMING_VIEWS,
  sliceTimingTrendQuery,
  UNKNOWN_CARRIER_KEY,
} from "./shipment-timing-model";
import {
  buildShipmentsInsightsUrl,
  compactShipmentsInsightsSearch,
  parseShipmentsInsightsSearch,
} from "./shipments-insights-search";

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
          breakdownKey: testShortcode("vendor", "VND-A"),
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
          breakdownKey: testShortcode("vendor", "VND-A"),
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
    expect(
      summary.byCarrier.get(testShortcode("vendor", "VND-A")),
    ).toMatchObject({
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
          breakdownKey: testShortcode("vendor", "VND-A"),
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
        testShortcode("vendor", "VND-A"),
        {
          key: testShortcode("vendor", "VND-A"),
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

  it("guards against stale placeholder data when switching timing views", () => {
    const orderData: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "none",
      compareRange: null,
      buckets: [],
      warnings: [],
      series: [
        makeSeries({
          id: "trend-p50",
          metric: SHIPMENT_TIMING_VIEWS.order.p50Metric,
          total: 4,
          count: 5,
        }),
      ],
    };

    expect(hasTimingSpecData(orderData, SHIPMENT_TIMING_VIEWS.order)).toBe(
      true,
    );
    expect(hasTimingSpecData(orderData, SHIPMENT_TIMING_VIEWS.notice)).toBe(
      false,
    );
    expect(hasTimingSpecData(orderData, SHIPMENT_TIMING_VIEWS.carrier)).toBe(
      false,
    );
    expect(
      sliceTimingTrendQuery(orderData, SHIPMENT_TIMING_VIEWS.notice),
    ).toBeUndefined();
    expect(
      extractTimingSummary(orderData, SHIPMENT_TIMING_VIEWS.notice).overall
        .sampleCount,
    ).toBe(0);
  });

  it("does not synthesize 100% coverage when per-bucket eligibleCounts are absent", () => {
    const spec = SHIPMENT_TIMING_VIEWS.order;
    const dataWithoutCohortArray: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "none",
      compareRange: null,
      buckets: [],
      warnings: [],
      series: [
        makeSeries({
          id: "trend-p50",
          metric: spec.p50Metric,
          total: 3,
          count: 4,
          meta: {
            sampleCount: 4,
            exclusions: [{ reason: "missing_purchase_link", count: 6 }],
          },
        }),
      ],
    };

    const withExclusions = extractTimingSummary(dataWithoutCohortArray, spec);
    expect(withExclusions.overall.sampleCount).toBe(4);
    expect(withExclusions.overall.cohortCount).toBe(10);
    expect(withExclusions.overall.coverageShare).toBeCloseTo(0.4);

    const unknownCohort: PlotQueryOutput = {
      ...dataWithoutCohortArray,
      series: [
        makeSeries({
          id: "trend-p50",
          metric: spec.p50Metric,
          total: 3,
          count: 4,
          meta: { sampleCount: 4 },
        }),
      ],
    };
    const withoutArrays = extractTimingSummary(unknownCohort, spec);
    expect(withoutArrays.overall.coverageShare).toBeNull();
  });

  it("resolves exact Other complement carriers and builds plot.shipmentRows inputs", () => {
    const timingByCarrier = new Map([
      [
        testShortcode("vendor", "VND-AAA"),
        {
          key: testShortcode("vendor", "VND-AAA"),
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
      [
        OTHER_CARRIER_KEY,
        {
          key: OTHER_CARRIER_KEY,
          label: "Other (2)",
          role: "other" as const,
          p50: 5,
          p90: 9,
          sampleCount: 3,
          cohortCount: 4,
          coverageShare: 0.75,
          exclusions: [],
        },
      ],
      [
        UNKNOWN_CARRIER_KEY,
        {
          key: UNKNOWN_CARRIER_KEY,
          label: "Unknown carrier",
          role: "unresolved" as const,
          p50: null,
          p90: null,
          sampleCount: 0,
          cohortCount: 2,
          coverageShare: 0,
          exclusions: [],
        },
      ],
    ]);

    const excluded = resolveOtherExcludeCarriers(timingByCarrier, [
      { key: testShortcode("vendor", "VND-AAA"), role: "named" },
      { key: testShortcode("vendor", "VND-BBB"), role: "named" },
      { key: OTHER_CARRIER_KEY, role: "other" },
    ]);
    expect(excluded).toEqual([testShortcode("vendor", "VND-AAA")]);
    expect(isNamedCarrierKey(testShortcode("vendor", "VND-AAA"))).toBe(true);
    expect(isNamedCarrierKey(OTHER_CARRIER_KEY)).toBe(false);
    expect(isNamedCarrierKey(UNKNOWN_CARRIER_KEY)).toBe(false);

    const otherInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: excluded,
      inclusion: "all",
      exclusionReason: "missing_purchase_link",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 0,
      pageSize: 20,
    });
    expect(otherInput).toEqual({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [testShortcode("vendor", "VND-AAA")],
      inclusion: "excluded",
      exclusionReason: "missing_purchase_link",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 1,
      pageSize: 20,
    });
  });

  it("keeps activity-date and delivery-date filters separate in report compatibility previews", () => {
    const deliveryCompat = describeReportFilterCompatibility({
      carrierKey: null,
      bucketDateBasis: "delivery",
    });
    expect(deliveryCompat.compatiblePanels).toEqual([
      "Timing trend",
      "Contributing shipments",
    ]);
    expect(deliveryCompat.incompatiblePanels).toEqual([
      "Volume by carrier",
      "Shipments by status",
    ]);

    const activityCompat = describeReportFilterCompatibility({
      carrierKey: null,
      bucketDateBasis: "activity",
    });
    expect(activityCompat.compatiblePanels).toEqual([
      "Volume by carrier",
      "Shipments by status",
    ]);
    expect(activityCompat.incompatiblePanels).toEqual([
      "Timing trend",
      "Contributing shipments",
    ]);

    const namedCarrierCompat = describeReportFilterCompatibility({
      carrierKey: testShortcode("vendor", "VND-AAA"),
      bucketDateBasis: null,
    });
    expect(namedCarrierCompat.incompatiblePanels).toEqual([]);

    const otherCarrierCompat = describeReportFilterCompatibility({
      carrierKey: OTHER_CARRIER_KEY,
      bucketDateBasis: null,
    });
    expect(otherCarrierCompat.compatiblePanels).toEqual([
      "Contributing shipments",
    ]);
    expect(otherCarrierCompat.incompatiblePanels.length).toBeGreaterThan(0);
  });

  it("parses, compacts, and round-trips URL report state without leaking invalid or default values", () => {
    const parsed = parseShipmentsInsightsSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      view: "notice",
      breakdown: "percent",
      carrier: testShortcode("vendor", "VND-ABC"),
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-31",
      activityFrom: "2026-04-30",
      activityTo: "2026-04-01", // reversed -> dropped
      exclusion: "label_only",
      sortBy: "elapsed",
      sortDir: "asc",
      page: "2",
      highlightedCarrier: testShortcode("vendor", "VND-IGNORED"),
    });

    expect(parsed).toEqual({
      from: "2026-01-01",
      to: "2026-04-30",
      view: "notice",
      breakdown: "percent",
      carrier: testShortcode("vendor", "VND-ABC"),
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-31",
      inclusion: "excluded",
      exclusion: "label_only",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 2,
    });

    const url = buildShipmentsInsightsUrl("/shipments/insights", parsed);
    const roundTripped = parseShipmentsInsightsSearch(
      Object.fromEntries(new URL(url, "https://example.test").searchParams),
    );
    expect(roundTripped).toEqual(parsed);

    expect(
      compactShipmentsInsightsSearch({
        view: "order",
        breakdown: "amount",
        inclusion: "all",
        sortBy: "date",
        sortDir: "desc",
        page: 1,
      }),
    ).toEqual({});
  });
});
