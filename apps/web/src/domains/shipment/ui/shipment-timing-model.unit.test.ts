import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  OTHER_CARRIER_KEY,
  PLOT_METRICS,
  PLOT_PRESETS,
  plotShipmentRowsInputSchema,
  plotShipmentRowsOutputSchema,
  type PlotQueryOutput,
  type PlotSeriesOut,
  UNKNOWN_CARRIER_KEY,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { MCP_ACTION_OVERRIDES } from "~/contracts/mcp-tools";
import { parseExploreSearch } from "~/domains/plot/ui/explore-link";
import { exploreSearchSchema } from "~/domains/plot/ui/explore-search";

import {
  type CarrierTimingStats,
  buildEmptyShipmentRowsOutput,
  buildRankedCarrierRows,
  buildShipmentRowsQueryInput,
  buildShipmentsInsightsSearchFromRowsInput,
  buildShippingExploreSearch,
  buildShippingTakeaway,
  clampAppliedDateRange,
  clampDateRangeToBounds,
  describeCarrierTiming,
  describeReportFilterCompatibility,
  encodeShippingRowsInput,
  entityInitials,
  extractTimingSummary,
  formatExclusionReason,
  hasShippingRowsScope,
  hasTimingSpecData,
  isNamedCarrierKey,
  mergeHighlightIntoSearch,
  normalizeCarrierKey,
  OTHER_ACTIVITY_CARRIER_KEY,
  OTHER_DELIVERY_CARRIER_KEY,
  parseShippingRowsParam,
  resolveHighlightedOtherFilter,
  resolveOtherComplementState,
  resolveOtherExcludeCarriers,
  resolveVolumeOtherExcludeCarriers,
  SHIPMENT_TIMING_VIEWS,
  sliceTimingTrendQuery,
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
        },
      ],
    ]);

    const excluded = resolveOtherExcludeCarriers(timingByCarrier);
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
    const namedCarrier = testShortcode("vendor", "VND-AAA");
    const allPanels = [
      "Timing trend",
      "Carrier breakdown",
      "Volume by carrier",
      "Shipments by status",
      "Contributing shipments",
    ];

    const deliveryCompat = describeReportFilterCompatibility({
      carrierKey: null,
      bucketDateBasis: "delivery",
    });
    expect(deliveryCompat.compatiblePanels).toEqual([
      "Timing trend",
      "Contributing shipments",
    ]);
    expect(deliveryCompat.note).toMatch(/Activity-date panels stay unfiltered/);

    const activityCompat = describeReportFilterCompatibility({
      carrierKey: null,
      bucketDateBasis: "activity",
    });
    expect(activityCompat.compatiblePanels).toEqual([
      "Volume by carrier",
      "Shipments by status",
    ]);
    expect(activityCompat.note).toMatch(/Delivery-date panels stay unfiltered/);

    const namedCarrierCompat = describeReportFilterCompatibility({
      carrierKey: namedCarrier,
      bucketDateBasis: null,
    });
    expect(namedCarrierCompat.compatiblePanels).toEqual(allPanels);
    expect(namedCarrierCompat.note).toBeNull();

    const namedPlusDelivery = describeReportFilterCompatibility({
      carrierKey: namedCarrier,
      bucketDateBasis: "delivery",
    });
    expect(namedPlusDelivery.compatiblePanels).toEqual(allPanels);
    expect(namedPlusDelivery.note).toMatch(
      /Carrier filter applies to all panels/,
    );
    expect(namedPlusDelivery.note).toMatch(/delivery-date filter applies only/);

    const namedPlusActivity = describeReportFilterCompatibility({
      carrierKey: namedCarrier,
      bucketDateBasis: "activity",
    });
    expect(namedPlusActivity.compatiblePanels).toEqual(allPanels);
    expect(namedPlusActivity.note).toMatch(
      /Carrier filter applies to all panels/,
    );
    expect(namedPlusActivity.note).toMatch(/activity-date filter applies only/);

    const otherPlusActivity = describeReportFilterCompatibility({
      carrierKey: OTHER_CARRIER_KEY,
      bucketDateBasis: "activity",
    });
    expect(otherPlusActivity.compatiblePanels).toEqual([
      "Volume by carrier",
      "Shipments by status",
      "Contributing shipments",
    ]);
    expect(otherPlusActivity.note).toMatch(/Volume & Status/);

    const otherPlusDelivery = describeReportFilterCompatibility({
      carrierKey: OTHER_CARRIER_KEY,
      bucketDateBasis: "delivery",
    });
    expect(otherPlusDelivery.compatiblePanels).toEqual([
      "Timing trend",
      "Contributing shipments",
    ]);

    const otherCarrierCompat = describeReportFilterCompatibility({
      carrierKey: OTHER_CARRIER_KEY,
      bucketDateBasis: null,
    });
    expect(otherCarrierCompat.compatiblePanels).toEqual([
      "Contributing shipments",
    ]);
    expect(otherCarrierCompat.note).toMatch(/require a named carrier/);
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

    expect(parseShipmentsInsightsSearch({ carrier: FILTER_NONE })).toEqual({
      carrier: UNKNOWN_CARRIER_KEY,
    });

    const top7 = Array.from({ length: 7 }, (_, i) =>
      testShortcode("vendor", `VND-T${i + 1}`),
    );
    const otherUrl = buildShipmentsInsightsUrl("/shipments/insights", {
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7,
    });
    const otherRoundTripped = parseShipmentsInsightsSearch(
      Object.fromEntries(
        new URL(otherUrl, "https://example.test").searchParams,
      ),
    );
    expect(otherRoundTripped).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7,
    });

    // Reject partial/malformed excludeCarriers without silently keeping a subset,
    // and drop excludeCarriers when carrier is not Other.
    expect(
      parseShipmentsInsightsSearch({
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: `${top7[0]},not-a-shortcode`,
      }),
    ).toEqual({ carrier: OTHER_CARRIER_KEY, excludeCarriers: [] });
    expect(
      parseShipmentsInsightsSearch({
        carrier: top7[0],
        excludeCarriers: top7.slice(1),
      }),
    ).toEqual({ carrier: top7[0] });
    expect(
      parseShipmentsInsightsSearch({
        excludeCarriers: top7,
      }),
    ).toEqual({});
  });

  it("normalizes __none__ (volume) and __unknown_carrier__ (timing) into one unresolved carrier row", () => {
    const carrierA = testShortcode("vendor", "VND-A");
    const volumeData: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "none",
      compareRange: null,
      buckets: [],
      warnings: [],
      series: [
        makeSeries({
          id: `v:${carrierA}`,
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: carrierA,
          breakdownLabel: "Carrier A",
          label: "Carrier A",
          total: 12,
          role: "named",
        }),
        makeSeries({
          id: `v:${FILTER_NONE}`,
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: FILTER_NONE,
          breakdownLabel: "No carrier",
          label: "No carrier",
          total: 4,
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
          total: 16,
          role: "rollup",
        }),
      ],
    };

    const timingByCarrier = new Map([
      [
        carrierA,
        {
          key: carrierA,
          label: "Carrier A",
          role: "named" as const,
          p50: 3,
          p90: 6,
          sampleCount: 10,
          cohortCount: 12,
          coverageShare: 10 / 12,
        },
      ],
      [
        UNKNOWN_CARRIER_KEY,
        {
          key: UNKNOWN_CARRIER_KEY,
          label: "Unknown carrier",
          role: "unresolved" as const,
          p50: 5,
          p90: 9,
          sampleCount: 2,
          cohortCount: 4,
          coverageShare: 0.5,
        },
      ],
    ]);

    const ranked = buildRankedCarrierRows({
      volumeData,
      timingByCarrier,
      resolveColor: () => "#b85c38",
      fallbackColor: "#7a7a7a",
    });

    const unresolvedRows = ranked.rows.filter((r) => r.role === "unresolved");
    expect(unresolvedRows).toHaveLength(1);
    expect(unresolvedRows[0]).toMatchObject({
      key: UNKNOWN_CARRIER_KEY,
      label: "Unknown carrier",
      volumeCount: 4,
      volumeShare: 0.25,
      p50: 5,
      p90: 9,
      timingSampleCount: 2,
      timingCohortCount: 4,
    });
    expect(normalizeCarrierKey(FILTER_NONE, "unresolved")).toBe(
      UNKNOWN_CARRIER_KEY,
    );
  });

  it("keeps unavailable volume distinct from zero and separates incompatible Other cohorts", () => {
    const carriers = Array.from({ length: 8 }, (_, idx) =>
      testShortcode("vendor", `VND-C${idx + 1}`),
    );
    // Volume retains C1..C7 and folds C8 into Other.
    const volumeData: PlotQueryOutput = {
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      granularity: "month",
      compare: "none",
      compareRange: null,
      buckets: [],
      warnings: [],
      series: [
        ...carriers.slice(0, 7).map((key, idx) =>
          makeSeries({
            id: `v:${key}`,
            metric: "shipment.count",
            unit: "count",
            additive: true,
            breakdownKey: key,
            breakdownLabel: `Carrier ${idx + 1}`,
            label: `Carrier ${idx + 1}`,
            total: 20 - idx,
            role: "named",
          }),
        ),
        makeSeries({
          id: "v:__other__",
          metric: "shipment.count",
          unit: "count",
          additive: true,
          breakdownKey: OTHER_CARRIER_KEY,
          breakdownLabel: "Other (1)",
          label: "Other (1)",
          total: 5,
          role: "other",
        }),
      ],
    };

    // Timing retains C2..C8 and folds C1 into Other.
    const timingByCarrier = new Map<string, CarrierTimingStats>([
      ...carriers.slice(1).map(
        (key, idx) =>
          [
            key,
            {
              key,
              label: `Carrier ${idx + 2}`,
              role: "named" as const,
              p50: 3 + idx,
              p90: 6 + idx,
              sampleCount: 15 - idx,
              cohortCount: 16 - idx,
              coverageShare: (15 - idx) / (16 - idx),
            },
          ] as const,
      ),
      [
        OTHER_CARRIER_KEY,
        {
          key: OTHER_CARRIER_KEY,
          label: "Other (1)",
          role: "other" as const,
          p50: 8,
          p90: 12,
          sampleCount: 4,
          cohortCount: 5,
          coverageShare: 0.8,
        },
      ],
    ] as const);

    const ranked = buildRankedCarrierRows({
      volumeData,
      timingByCarrier,
      resolveColor: () => "#b85c38",
      fallbackColor: "#7a7a7a",
    });

    expect(ranked.hasIncompatibleOther).toBe(true);
    // C8 was folded into volume Other -> volume must be null (unavailable), NEVER 0.
    const c8 = ranked.rows.find((r) => r.key === carriers[7]);
    expect(c8?.volumeCount).toBeNull();
    expect(c8?.volumeShare).toBeNull();
    expect(c8?.p50).toBe(9);
    expect(c8?.timingAvailable).toBe(true);

    // C1 was folded into timing Other -> timingAvailable must be false.
    const c1 = ranked.rows.find((r) => r.key === carriers[0]);
    expect(c1?.volumeCount).toBe(20);
    expect(c1?.timingAvailable).toBe(false);
    expect(c1?.p50).toBeNull();

    // Two incompatible Other cohorts are NOT merged into one row.
    const otherRows = ranked.rows.filter((r) => r.role === "other");
    expect(otherRows.map((r) => r.key)).toEqual([
      OTHER_ACTIVITY_CARRIER_KEY,
      OTHER_DELIVERY_CARRIER_KEY,
    ]);
    expect(otherRows[0]).toMatchObject({
      volumeCount: 5,
      timingAvailable: false,
    });
    expect(otherRows[1]).toMatchObject({
      volumeCount: null,
      volumeShare: null,
      p50: 8,
      timingAvailable: true,
    });
  });

  it("clamps partial boundary buckets and applied date filters to originating query bounds", () => {
    const queryBounds = { from: "2026-03-04", to: "2026-05-15" };

    // First weekly bucket starts Monday 2026-03-02, before midweek query start 2026-03-04.
    expect(
      clampDateRangeToBounds(
        { start: "2026-03-02", end: "2026-03-08" },
        queryBounds,
      ),
    ).toEqual({ start: "2026-03-04", end: "2026-03-08" });

    // Last weekly bucket extends past query end 2026-05-15.
    expect(
      clampDateRangeToBounds(
        { start: "2026-05-11", end: "2026-05-17" },
        queryBounds,
      ),
    ).toEqual({ start: "2026-05-11", end: "2026-05-15" });

    // Disjoint bucket returns null.
    expect(
      clampDateRangeToBounds(
        { start: "2026-02-01", end: "2026-02-07" },
        queryBounds,
      ),
    ).toBeNull();

    // Applied URL filter wider than active window is clamped.
    expect(
      clampAppliedDateRange(
        { from: "2026-03-02", to: "2026-03-08" },
        queryBounds,
      ),
    ).toEqual({ from: "2026-03-04", to: "2026-03-08" });
    expect(
      clampAppliedDateRange(
        { from: "2026-01-01", to: "2026-01-10" },
        queryBounds,
      ),
    ).toBeNull();
  });

  it("carries timing, activity volume, date-basis filters, breakdown layout, and carrier scope into Explore", () => {
    const carrierA = testShortcode("vendor", "VND-AAA");
    const namedSearch = buildShippingExploreSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      granularity: "week",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.notice,
      breakdownMode: "trends",
      appliedCarrier: carrierA,
      appliedCarrierLabel: "Carrier A",
      appliedDeliveryRange: { from: "2026-03-04", to: "2026-03-08" },
      appliedActivityRange: { from: "2026-04-01", to: "2026-04-07" },
    });

    const parsedNamed = parseExploreSearch(
      exploreSearchSchema.parse(namedSearch),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(parsedNamed.repairs).toEqual([]);
    expect(parsedNamed.deskLayout).toBe("pair");
    expect(parsedNamed.panels).toHaveLength(2);
    expect(parsedNamed.panels[0]?.series.map((s) => s.metric)).toEqual([
      "shipment.notice_to_delivery_p50_days",
      "shipment.notice_to_delivery_p90_days",
    ]);
    expect(parsedNamed.panels[1]).toMatchObject({
      presetId: "shipments-carrier-volume",
      breakdown: "trends",
      layout: "breakdown",
      compare: "previous_period",
      series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
    });
    expect(parsedNamed.filters).toEqual([
      {
        id: `carrier:${carrierA}`,
        filterKey: "carrier",
        value: carrierA,
        label: "Carrier: Carrier A",
      },
      expect.objectContaining({
        dateSpan: expect.objectContaining({
          from: "2026-03-04",
          to: "2026-03-08",
          basis: "shipment_delivery",
        }),
      }),
      expect.objectContaining({
        dateSpan: expect.objectContaining({
          from: "2026-04-01",
          to: "2026-04-07",
          basis: "shipment_activity",
        }),
      }),
    ]);

    // Other / Unknown carrier selection groups timing by carrier so the bucket
    // stays inspectable without injecting an invalid vendorShortcode filter.
    const unknownSearch = buildShippingExploreSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      granularity: "month",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.order,
      breakdownMode: "amount",
      appliedCarrier: UNKNOWN_CARRIER_KEY,
      appliedCarrierLabel: "Unknown carrier",
      appliedDeliveryRange: null,
      appliedActivityRange: { from: "2026-04-01", to: "2026-04-30" },
    });
    const parsedUnknown = parseExploreSearch(
      exploreSearchSchema.parse(unknownSearch),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(parsedUnknown.repairs).toEqual([]);
    expect(parsedUnknown.panels[0]?.series).toEqual([
      expect.objectContaining({
        metric: "shipment.order_to_delivery_p50_days",
        groupBy: "carrier",
        topN: 5,
      }),
      expect.objectContaining({
        metric: "shipment.order_to_delivery_p90_days",
        groupBy: "carrier",
        topN: 5,
      }),
    ]);
    expect(parsedUnknown.panels[1]?.layout).toBe("breakdown");
    expect(parsedUnknown.filters).toHaveLength(1);
    expect(parsedUnknown.filters[0]?.dateSpan?.basis).toBe("shipment_activity");
  });

  it("transfers distinct shippingRows payloads for Unknown, Other (with exclusions), named, inclusion/exclusion, and sorting", () => {
    const carrierA = testShortcode("vendor", "VND-AAA");
    const carrierB = testShortcode("vendor", "VND-BBB");

    const unknownRowsInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: UNKNOWN_CARRIER_KEY,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    const unknownSearch = buildShippingExploreSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      granularity: "month",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.order,
      breakdownMode: "amount",
      appliedCarrier: UNKNOWN_CARRIER_KEY,
      appliedCarrierLabel: "Unknown carrier",
      appliedDeliveryRange: { from: "2026-03-01", to: "2026-03-31" },
      appliedActivityRange: null,
      rowsInput: unknownRowsInput,
    });

    const otherRowsInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA, carrierB],
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    const otherSearch = buildShippingExploreSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      granularity: "month",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.order,
      breakdownMode: "amount",
      appliedCarrier: OTHER_CARRIER_KEY,
      appliedCarrierLabel: "Other carriers",
      appliedDeliveryRange: { from: "2026-03-01", to: "2026-03-31" },
      appliedActivityRange: null,
      rowsInput: otherRowsInput,
    });

    expect(parseShippingRowsParam(unknownSearch.shippingRows!)).toEqual(
      unknownRowsInput,
    );
    expect(parseShippingRowsParam(otherSearch.shippingRows!)).toEqual({
      ...otherRowsInput,
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA, carrierB],
    });

    // Named carrier + exclusion + sorting
    const namedRowsInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-04",
      dateTo: "2026-03-18",
      basis: "notice",
      carrier: carrierA,
      inclusion: "excluded",
      exclusionReason: "label_only",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 2,
      pageSize: 20,
    });
    const namedSearch = buildShippingExploreSearch({
      from: "2026-01-01",
      to: "2026-04-30",
      granularity: "week",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.notice,
      breakdownMode: "percent",
      appliedCarrier: carrierA,
      appliedCarrierLabel: "Carrier A",
      appliedDeliveryRange: { from: "2026-03-04", to: "2026-03-18" },
      appliedActivityRange: null,
      rowsInput: namedRowsInput,
    });
    expect(parseShippingRowsParam(namedSearch.shippingRows!)).toEqual(
      namedRowsInput,
    );

    // Inclusion/sorting scope without a carrier filter still transfers shippingRows
    const sortedExcludedInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "carrier",
      carrier: null,
      inclusion: "eligible",
      exclusionReason: null,
      sortBy: "elapsed",
      sortDir: "asc",
      page: 1,
      pageSize: 20,
    });
    const sortedSearch = buildShippingExploreSearch({
      from: "2026-03-01",
      to: "2026-03-31",
      granularity: "week",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.carrier,
      breakdownMode: "amount",
      appliedCarrier: null,
      appliedCarrierLabel: null,
      appliedDeliveryRange: null,
      appliedActivityRange: null,
      rowsInput: sortedExcludedInput,
    });
    expect(parseShippingRowsParam(sortedSearch.shippingRows!)).toEqual(
      sortedExcludedInput,
    );

    // Default unrestricted rowsInput omits shippingRows
    const defaultRowsInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: null,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    expect(hasShippingRowsScope(defaultRowsInput)).toBe(false);
    const defaultSearch = buildShippingExploreSearch({
      from: "2026-03-01",
      to: "2026-03-31",
      granularity: "month",
      isAllTime: false,
      timingSpec: SHIPMENT_TIMING_VIEWS.order,
      breakdownMode: "amount",
      appliedCarrier: null,
      appliedCarrierLabel: null,
      appliedDeliveryRange: null,
      appliedActivityRange: null,
      rowsInput: defaultRowsInput,
    });
    expect(defaultSearch.shippingRows).toBeUndefined();
  });

  it("fails closed on invalid shippingRows payloads and rejects private extra keys", () => {
    const carrierA = testShortcode("vendor", "VND-AAA");
    expect(parseShippingRowsParam("")).toBeNull();
    expect(parseShippingRowsParam("{broken")).toBeNull();
    expect(parseShippingRowsParam("[]")).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-30",
          dateTo: "2026-04-01",
          basis: "order",
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: "NotAShortcodeCarrierName",
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: UNKNOWN_CARRIER_KEY,
          excludeCarriers: [carrierA],
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: OTHER_CARRIER_KEY,
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: OTHER_CARRIER_KEY,
          excludeCarriers: [],
        }),
      ),
    ).toBeNull();
    const unprovenOtherInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    expect(encodeShippingRowsInput(unprovenOtherInput)).toBeUndefined();
    expect(
      buildShippingExploreSearch({
        from: "2026-04-01",
        to: "2026-04-30",
        granularity: "week",
        isAllTime: false,
        timingSpec: SHIPMENT_TIMING_VIEWS.order,
        breakdownMode: "amount",
        appliedCarrier: OTHER_CARRIER_KEY,
        appliedCarrierLabel: "Other carriers",
        appliedDeliveryRange: null,
        appliedActivityRange: null,
        rowsInput: unprovenOtherInput,
      }).shippingRows,
    ).toBeUndefined();

    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: OTHER_CARRIER_KEY,
          excludeCarriers: ["PrivateName"],
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          carrier: carrierA,
          carrierName: "Private Carrier Name",
        }),
      ),
    ).toBeNull();
    expect(
      parseShippingRowsParam(
        JSON.stringify({
          dateFrom: "2026-04-01",
          dateTo: "2026-04-30",
          basis: "order",
          inclusion: "eligible",
          exclusionReason: "label_only",
        }),
      ),
    ).toBeNull();

    const valid = buildShipmentRowsQueryInput({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "notice",
      carrier: carrierA,
      inclusion: "excluded",
      exclusionReason: "label_only",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 2,
      pageSize: 20,
    });
    const encoded = encodeShippingRowsInput(valid);
    expect(encoded).toBeDefined();
    expect(parseShippingRowsParam(encoded!)).toEqual(valid);
    expect(buildShipmentsInsightsSearchFromRowsInput(valid)).toEqual({
      from: "2026-04-01",
      to: "2026-04-30",
      view: "notice",
      carrier: carrierA,
      inclusion: "excluded",
      exclusion: "label_only",
      sortBy: "elapsed",
      sortDir: "asc",
      page: 2,
    });

    const top7 = Array.from({ length: 7 }, (_, i) =>
      testShortcode("vendor", `VND-TOP${i + 1}`),
    );
    const otherTop7Input = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    expect(buildShipmentsInsightsSearchFromRowsInput(otherTop7Input)).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7,
    });
  });

  it("resolves Other complement proof states across loading, proven, expected-empty, and error", () => {
    const carrierA = testShortcode("vendor", "VND-AAA");

    expect(
      resolveOtherComplementState({
        appliedCarrier: null,
        excludeCarriers: [],
        timingSettled: false,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "not_applicable" });

    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: [],
        timingSettled: false,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "pending" });

    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA],
        timingSettled: true,
        timingHasOther: true,
        timingError: null,
      }),
    ).toEqual({ status: "proven", excludeCarriers: [carrierA] });

    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: [],
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "expected_empty" });

    const timingErr = new Error("timing failed");
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: [],
        timingSettled: false,
        timingHasOther: false,
        timingError: timingErr,
      }),
    ).toEqual({ status: "error", error: timingErr });

    // Explicit exclusions from Explore override exact-pivot ranking (e.g. top 7 of 8)
    const all8 = Array.from({ length: 8 }, (_, i) =>
      testShortcode("vendor", `VND-C${i + 1}`),
    );
    const top7 = all8.slice(0, 7);
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: all8,
        explicitExcludeCarriers: top7,
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "proven", excludeCarriers: top7 });

    // Invalid explicit exclusions fail closed rather than silently broadening
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: all8,
        explicitExcludeCarriers: parseShipmentsInsightsSearch({
          carrier: OTHER_CARRIER_KEY,
          excludeCarriers: [top7[0]!, "not-a-shortcode"],
        }).excludeCarriers,
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }).status,
    ).toBe("error");

    // Malformed derived exclusions fail closed instead of inventing expected_empty
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA, "not-a-shortcode"],
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }).status,
    ).toBe("error");

    // When exact-pivot delivery timing settled with >20 named carriers and NO
    // Other bucket, delivery Other is provably empty (never truncated to 20).
    const manyCarriers = Array.from({ length: 25 }, (_, i) =>
      testShortcode("vendor", `VND-M${i + 1}`),
    );
    const makeTimingEntry = (
      key: string,
      role: CarrierTimingStats["role"] = "named",
    ): CarrierTimingStats => ({
      key,
      label: key,
      role,
      p50: 3,
      p90: 5,
      sampleCount: 1,
      cohortCount: 1,
      coverageShare: 1,
    });
    const manyTimingMap = new Map<string, CarrierTimingStats>(
      manyCarriers.map((key) => [key, makeTimingEntry(key)]),
    );
    expect(resolveOtherExcludeCarriers(manyTimingMap)).toEqual(manyCarriers);
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: manyCarriers,
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "expected_empty" });

    // Divergent cohorts: >20 activity volume carriers never pollute delivery
    // exclusions or falsely invent expected_empty when delivery has <=20 names.
    const deliveryOnly3 = Array.from({ length: 3 }, (_, i) =>
      testShortcode("vendor", `VND-D${i + 1}`),
    );
    const delivery3Map = new Map<string, CarrierTimingStats>(
      deliveryOnly3.map((key) => [key, makeTimingEntry(key)]),
    );
    const volume25Data: PlotQueryOutput = {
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
        ...manyCarriers.map((key) =>
          makeSeries({
            id: `vol:${key}`,
            metric: "shipment.count",
            label: key,
            breakdownKey: key,
            role: "named",
            total: 2,
          }),
        ),
        makeSeries({
          id: "vol:other",
          metric: "shipment.count",
          label: "Other (2)",
          breakdownKey: OTHER_CARRIER_KEY,
          role: "other",
          total: 3,
        }),
        makeSeries({
          id: "vol:unknown",
          metric: "shipment.count",
          label: "Unknown",
          breakdownKey: FILTER_NONE,
          role: "unresolved",
          total: 1,
        }),
      ],
    };
    expect(resolveOtherExcludeCarriers(delivery3Map)).toEqual(deliveryOnly3);
    expect(resolveVolumeOtherExcludeCarriers(volume25Data)).toEqual(
      manyCarriers,
    );
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: resolveOtherExcludeCarriers(delivery3Map),
        timingSettled: true,
        timingHasOther: false,
        timingError: null,
      }),
    ).toEqual({ status: "proven", excludeCarriers: deliveryOnly3 });

    // When timing has Other with >20 named siblings, fail closed instead of
    // silently truncating excludeCarriers at the server cap.
    expect(
      resolveOtherComplementState({
        appliedCarrier: OTHER_CARRIER_KEY,
        excludeCarriers: manyCarriers,
        timingSettled: true,
        timingHasOther: true,
        timingError: null,
      }).status,
    ).toBe("error");

    // Highlighting Other · activity preserves valid <=20 activity exclusions
    // even when delivery timing has no Other bucket (!timingHasOther).
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
        timingByCarrier: delivery3Map,
        timingSettled: true,
        volumeExcludeCarriers: top7,
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: true,
      highlightExcludeCarriers: top7,
      applyExcludeCarriers: top7,
    });

    // Highlighting Other · activity with >20 named activity carriers cannot be
    // applied to plot.shipmentRows (never truncates or drops exclusions).
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
        timingByCarrier: delivery3Map,
        timingSettled: true,
        volumeExcludeCarriers: manyCarriers,
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: false,
      highlightExcludeCarriers: manyCarriers,
      applyExcludeCarriers: [],
    });

    // Highlighting Other · delivery honors the server cap on delivery siblings.
    const manyTimingWithOther = new Map<string, CarrierTimingStats>([
      ...manyTimingMap.entries(),
      [OTHER_CARRIER_KEY, makeTimingEntry(OTHER_CARRIER_KEY, "other")],
    ]);
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_DELIVERY_CARRIER_KEY,
        timingByCarrier: manyTimingWithOther,
        timingSettled: true,
        volumeExcludeCarriers: top7,
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: false,
      highlightExcludeCarriers: manyCarriers,
      applyExcludeCarriers: [],
    });

    const delivery3WithOther = new Map<string, CarrierTimingStats>([
      ...delivery3Map.entries(),
      [OTHER_CARRIER_KEY, makeTimingEntry(OTHER_CARRIER_KEY, "other")],
    ]);
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_DELIVERY_CARRIER_KEY,
        timingByCarrier: delivery3WithOther,
        timingSettled: true,
        volumeExcludeCarriers: manyCarriers,
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: true,
      highlightExcludeCarriers: deliveryOnly3,
      applyExcludeCarriers: [],
    });

    // Delivery-derived __other__ leaves applyExcludeCarriers empty so URL state
    // stays dynamic across delivery-range changes while highlight matching keeps
    // the current delivery siblings.
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_CARRIER_KEY,
        timingByCarrier: delivery3Map,
        timingSettled: true,
        volumeExcludeCarriers: [],
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: true,
      highlightExcludeCarriers: deliveryOnly3,
      applyExcludeCarriers: [],
    });
    expect(
      resolveHighlightedOtherFilter({
        highlightedCarrier: OTHER_CARRIER_KEY,
        timingByCarrier: manyTimingMap,
        timingSettled: true,
        volumeExcludeCarriers: [],
        volumeSettled: true,
      }),
    ).toEqual({
      canApply: true,
      highlightExcludeCarriers: manyCarriers,
      applyExcludeCarriers: [],
    });

    const emptyOutput = buildEmptyShipmentRowsOutput({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      page: 1,
      pageSize: 20,
    });
    expect(plotShipmentRowsOutputSchema.parse(emptyOutput)).toEqual(
      emptyOutput,
    );
  });

  it("refuses partial date-only merges for unapplicable Other highlights and preserves explicit exclusions across delivery-only changes", () => {
    const carrierA = testShortcode("vendor", "VND-ACTA");
    const carrierB = testShortcode("vendor", "VND-ACTB");
    const deliveryBounds = { from: "2026-03-01", to: "2026-03-31" };
    const activityBounds = { from: "2026-03-01", to: "2026-03-31" };
    const deliveryBucket = {
      key: "2026-03-01..2026-03-15",
      label: "Mar 1–15, 2026",
      start: "2026-03-01",
      end: "2026-03-15",
      dateBasis: "delivery" as const,
    };

    // Unapplicable activity Other (>20 carriers) + delivery bucket must refuse
    // partial date-only application instead of broadening to all carriers.
    const baseSearch = { from: "2026-03-01", to: "2026-03-31", page: 2 };
    expect(
      mergeHighlightIntoSearch({
        prev: baseSearch,
        highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
        canApplyOtherCarrier: false,
        highlightedOtherExcludeCarriers: [],
        highlightedBucket: deliveryBucket,
        deliveryBounds,
        activityBounds,
      }),
    ).toBe(baseSearch);
    expect(
      mergeHighlightIntoSearch({
        prev: baseSearch,
        highlightedCarrier: OTHER_DELIVERY_CARRIER_KEY,
        canApplyOtherCarrier: false,
        highlightedOtherExcludeCarriers: [],
        highlightedBucket: deliveryBucket,
        deliveryBounds,
        activityBounds,
      }),
    ).toBe(baseSearch);
    // Activity Other with empty/malformed exclusions also fails closed.
    expect(
      mergeHighlightIntoSearch({
        prev: baseSearch,
        highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
        canApplyOtherCarrier: true,
        highlightedOtherExcludeCarriers: [],
        highlightedBucket: deliveryBucket,
        deliveryBounds,
        activityBounds,
      }),
    ).toBe(baseSearch);

    // Combined: activity Other (siblings [A]) + delivery bucket keeps [A].
    const combined = mergeHighlightIntoSearch({
      prev: { from: "2026-03-01", to: "2026-03-31" },
      highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
      canApplyOtherCarrier: true,
      highlightedOtherExcludeCarriers: [carrierA],
      highlightedBucket: deliveryBucket,
      deliveryBounds,
      activityBounds,
    });
    expect(combined).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA],
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-15",
      page: 1,
    });

    // Sequential: applying activity Other first, then delivery bucket alone,
    // yields the exact same explicit exclusions [A] (never recomputing A,B).
    const afterActivityOther = mergeHighlightIntoSearch({
      prev: { from: "2026-03-01", to: "2026-03-31" },
      highlightedCarrier: OTHER_ACTIVITY_CARRIER_KEY,
      canApplyOtherCarrier: true,
      highlightedOtherExcludeCarriers: [carrierA],
      highlightedBucket: null,
      deliveryBounds,
      activityBounds,
    });
    expect(afterActivityOther).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA],
      page: 1,
    });
    const sequential = mergeHighlightIntoSearch({
      prev: afterActivityOther,
      highlightedCarrier: null,
      canApplyOtherCarrier: true,
      highlightedOtherExcludeCarriers: [],
      highlightedBucket: deliveryBucket,
      deliveryBounds,
      activityBounds,
    });
    expect(sequential).toEqual(combined);

    // Restored URL with explicit exclusions also preserves them across a
    // delivery-only bucket merge.
    const restoredUrlSearch = parseShipmentsInsightsSearch({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: `${carrierA},${carrierB}`,
    });
    expect(
      mergeHighlightIntoSearch({
        prev: restoredUrlSearch,
        highlightedCarrier: null,
        canApplyOtherCarrier: true,
        highlightedOtherExcludeCarriers: [],
        highlightedBucket: deliveryBucket,
        deliveryBounds,
        activityBounds,
      }),
    ).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA, carrierB],
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-15",
      page: 1,
    });

    // Delivery-derived Other clears explicit URL exclusions so delivery-only
    // changes continue recomputing fresh delivery complements.
    const deliveryOther = mergeHighlightIntoSearch({
      prev: afterActivityOther,
      highlightedCarrier: OTHER_DELIVERY_CARRIER_KEY,
      canApplyOtherCarrier: true,
      highlightedOtherExcludeCarriers: [],
      highlightedBucket: null,
      deliveryBounds,
      activityBounds,
    });
    expect(deliveryOther).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: undefined,
      page: 1,
    });
    expect(
      mergeHighlightIntoSearch({
        prev: deliveryOther,
        highlightedCarrier: null,
        canApplyOtherCarrier: true,
        highlightedOtherExcludeCarriers: [],
        highlightedBucket: deliveryBucket,
        deliveryBounds,
        activityBounds,
      }),
    ).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: undefined,
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-15",
      page: 1,
    });
  });

  it("fails closed on unproven Other in plot.shipmentRows schema and direct MCP inputs without blocking valid states", () => {
    const carrierA = testShortcode("vendor", "VND-AAA");
    const carrierB = testShortcode("vendor", "VND-BBB");
    const mcpOverride = MCP_ACTION_OVERRIDES["plot.shipmentRows"];
    const runMcpInput = (raw: Record<string, unknown>) => {
      const parsed = mcpOverride.input!.parse(raw);
      return mcpOverride.mapInput!(parsed);
    };

    // Unproven Other inputs must fail closed in both schema and MCP mapInput
    expect(
      plotShipmentRowsInputSchema.safeParse({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: OTHER_CARRIER_KEY,
      }).success,
    ).toBe(false);
    expect(() =>
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: OTHER_CARRIER_KEY,
      }),
    ).toThrow(/excludeCarriers/i);
    expect(() =>
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [],
      }),
    ).toThrow(/excludeCarriers/i);
    expect(() =>
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [UNKNOWN_CARRIER_KEY],
      }),
    ).toThrow(/excludeCarriers/i);
    expect(() =>
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: UNKNOWN_CARRIER_KEY,
        excludeCarriers: [carrierA],
      }),
    ).toThrow(/excludeCarriers/i);

    // Valid MCP states remain accepted
    expect(
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
      }),
    ).toMatchObject({
      dateFrom: "2026-04-01",
      dateTo: "2026-04-30",
      basis: "order",
      page: 1,
    });
    expect(
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: UNKNOWN_CARRIER_KEY,
        pageIndex: 2,
      }),
    ).toMatchObject({
      carrier: UNKNOWN_CARRIER_KEY,
      page: 3,
    });
    expect(
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: carrierA,
        exclusionReason: "label_only",
      }),
    ).toMatchObject({
      carrier: carrierA,
      exclusionReason: "label_only",
      page: 1,
    });
    expect(
      runMcpInput({
        dateFrom: "2026-04-01",
        dateTo: "2026-04-30",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA, carrierB],
        pageIndex: 1,
      }),
    ).toMatchObject({
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [carrierA, carrierB],
      page: 2,
    });
  });
});
