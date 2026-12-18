import {
  PLOT_METRICS,
  PLOT_PRESETS,
  plotSeriesRequestSchema,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { exploreSearchSchema } from "./explore-search";
import {
  buildHighlightFromTarget,
  checkMeasureAddition,
  compatibleCompareModes,
  compatibleGranularities,
  evaluatePanelFilters,
  getSeriesDimensions,
  parseExploreSearch,
  previewHighlightAsFilter,
  resizeDeskPanels,
  serializeExploreState,
  swapDeskPanels,
  withSeriesDimensions,
  type ExplorePanelState,
  type ExploreReportFilter,
} from "./explore-state";

const METRIC_BY_ID = new Map<PlotMetricId, PlotMetricDescriptor>(
  PLOT_METRICS.map((m) => [m.id, m]),
);

function syntheticSeriesOut(
  overrides: Partial<PlotSeriesOut> = {},
): PlotSeriesOut {
  return {
    id: "s-1",
    requestId: "r-1",
    metric: "shipment.count",
    label: "Parcel Alpha",
    unit: "count",
    missingPolicy: "zero",
    aggregation: "count",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["shipment", "shipments"],
    semanticTone: null,
    breakdownKey: "VEN-2345",
    breakdownLabel: "Parcel Alpha",
    emoji: null,
    values: [4, 6, 5],
    compareValues: null,
    total: 15,
    compareTotal: null,
    count: 15,
    drill: null,
    meta: { sampleCount: 15 },
    ...overrides,
  };
}

describe("explore-state: dimensions (up to 3)", () => {
  it("uses groupBy for 1 dimension and exclusive dimensions for 2..3", () => {
    const base = { metric: "expense.spending_net" as const };
    const one = withSeriesDimensions(base, ["spendingCategory"]);
    expect(one.groupBy).toBe("spendingCategory");
    expect(one.dimensions).toBeUndefined();
    expect(plotSeriesRequestSchema.safeParse(one).success).toBe(true);

    const three = withSeriesDimensions(one, [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
    ]);
    expect(three.groupBy).toBeUndefined();
    expect(three.dimensions).toEqual(["spendingCategory", "vendor", "project"]);
    expect(getSeriesDimensions(three)).toEqual([
      "spendingCategory",
      "vendor",
      "project",
    ]);
    expect(plotSeriesRequestSchema.safeParse(three).success).toBe(true);

    const cleared = withSeriesDimensions(three, []);
    expect(cleared.groupBy).toBeUndefined();
    expect(cleared.dimensions).toBeUndefined();
    expect(cleared.topN).toBeUndefined();
  });
});

describe("explore-state: compatibility & disabled reasons", () => {
  it("reports disabled reason for daily interval when weekly-only transit metric is active", () => {
    const compat = compatibleGranularities(
      [{ metric: "shipment.transit_p50_hours" }],
      METRIC_BY_ID,
    );
    expect(compat.allowed).toEqual(["week", "month"]);
    expect(compat.disabledReasons.day).toContain("Week or Month");
    expect(compat.disabledReasons.week).toBeUndefined();
    expect(compat.disabledReasons.month).toBeUndefined();
  });

  it("suggests switching to Week or opening a separate panel when adding transit to a daily panel", () => {
    const dailyPanel: ExplorePanelState = {
      id: "p1",
      series: [{ metric: "expense.spending_net" }],
      layout: "auto",
      trendline: "none",
    };
    const transit = METRIC_BY_ID.get("shipment.transit_p50_hours")!;
    const check = checkMeasureAddition(
      dailyPanel,
      transit,
      "day",
      METRIC_BY_ID,
    );
    expect(check.ok).toBe(false);
    expect(check.suggestedGranularity).toBe("week");
    expect(check.canOpenSeparatePanel).toBe(true);
    expect(check.reason).toContain("Week or Month");
  });

  it("disables comparison on All time and for non-comparable measures", () => {
    const allTime = compatibleCompareModes(
      [{ metric: "expense.spending_net" }],
      true,
      METRIC_BY_ID,
    );
    expect(allTime.disabledReasons.previous_period).toContain("All time");
    expect(allTime.disabledReasons.prior_year).toContain("All time");

    const nonComparable = compatibleCompareModes(
      [{ metric: "ai.charged_cost" }],
      false,
      METRIC_BY_ID,
    );
    expect(nonComparable.disabledReasons.previous_period).toContain(
      "do not support period comparison",
    );
  });
});

describe("explore-state: highlight-first & explicit report filters", () => {
  const panels: ExplorePanelState[] = [
    {
      id: "p1",
      series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
      layout: "breakdown",
      trendline: "none",
    },
    {
      id: "p2",
      series: [
        { metric: "shipment.order_to_delivery_p50_days", groupBy: "carrier" },
      ],
      layout: "overlay",
      trendline: "none",
    },
    {
      id: "p3",
      series: [{ metric: "expense.spending_net", groupBy: "spendingCategory" }],
      layout: "breakdown",
      trendline: "none",
    },
  ];

  it("previews carrier filter applying to compatible shipment panels while leaving expense panel unaffected", () => {
    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          metric: "shipment.count",
          breakdownKey: "VEN-2345",
          breakdownLabel: "Parcel Alpha",
        }),
        bucket: null,
        bucketIndex: null,
        value: 15,
      },
      METRIC_BY_ID,
    );

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID);
    expect(preview.filter).not.toBeNull();
    expect(preview.filter?.filterKey).toBe("carrier");
    expect(preview.filter?.value).toBe("VEN-2345");
    expect(preview.matchingPanelIds).toEqual(["p1", "p2"]);
    expect(preview.unaffectedPanelIds).toEqual(["p3"]);
  });

  it("never silently applies a shipment-activity date bucket to a delivery-date cohort panel", () => {
    const dateFilter: ExploreReportFilter = {
      id: "date:shipment_activity:2026-02-01..2026-02-28",
      label: "Feb 2026 (Shipment activity date)",
      dateSpan: {
        from: "2026-02-01",
        to: "2026-02-28",
        basis: "shipment_activity",
        label: "Feb 2026",
      },
    };

    const activityRes = evaluatePanelFilters(
      panels[0]!,
      [dateFilter],
      "2026-01-01",
      "2026-03-31",
      METRIC_BY_ID,
    );
    expect(activityRes.appliedFilters).toHaveLength(1);
    expect(activityRes.effectiveDateFrom).toBe("2026-02-01");
    expect(activityRes.effectiveDateTo).toBe("2026-02-28");

    const deliveryRes = evaluatePanelFilters(
      panels[1]!,
      [dateFilter],
      "2026-01-01",
      "2026-03-31",
      METRIC_BY_ID,
    );
    expect(deliveryRes.appliedFilters).toHaveLength(0);
    expect(deliveryRes.unaffectedFilters).toHaveLength(1);
    expect(deliveryRes.effectiveDateFrom).toBe("2026-01-01");
    expect(deliveryRes.effectiveDateTo).toBe("2026-03-31");
  });

  it("refuses to filter report by Other or Unknown synthetic bucket", () => {
    const otherHighlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          role: "other",
          breakdownKey: "__other__",
          breakdownLabel: "Other",
        }),
        bucket: null,
        bucketIndex: null,
        value: 3,
      },
      METRIC_BY_ID,
    );
    const preview = previewHighlightAsFilter(
      otherHighlight,
      panels,
      METRIC_BY_ID,
    );
    expect(preview.filter).toBeNull();
    expect(preview.reason).toContain("Other and Unknown");
  });
});

describe("explore-state: URL versioning, round-trip, swapping, and repair", () => {
  it("preserves legacy v1 preset URLs losslessly", () => {
    const raw = exploreSearchSchema.parse({
      preset: "shipments-carrier-volume",
      from: "2026-01-01",
      to: "2026-06-30",
      granularity: "month",
      compare: "previous_period",
      layout: "breakdown",
    });
    const state = parseExploreSearch(raw, PLOT_PRESETS, PLOT_METRICS);
    expect(state.repairs).toEqual([]);
    expect(state.deskLayout).toBe("focus");
    expect(state.panels).toHaveLength(1);
    expect(state.panels[0]!.presetId).toBe("shipments-carrier-volume");
    expect(state.granularity).toBe("month");
    expect(state.compare).toBe("previous_period");

    const roundTrip = serializeExploreState(state, PLOT_PRESETS);
    expect(roundTrip.v).toBeUndefined();
    expect(roundTrip.preset).toBe("shipments-carrier-volume");
    expect(roundTrip.from).toBe("2026-01-01");
    expect(roundTrip.to).toBe("2026-06-30");
    expect(roundTrip.series).toBeUndefined();
  });

  it("round-trips v2 multi-panel layouts, independent panel choices, 3 dimensions, filters, and overlays", () => {
    const base = parseExploreSearch({}, PLOT_PRESETS, PLOT_METRICS);
    const resized = resizeDeskPanels(base.panels, "main-2", PLOT_PRESETS);
    resized[0] = {
      ...resized[0]!,
      presetId: undefined,
      series: [
        withSeriesDimensions({ metric: "expense.spending_net" }, [
          "spendingCategory",
          "vendor",
          "project",
        ]),
      ],
      layout: "breakdown",
    };
    resized[1] = {
      ...resized[1]!,
      granularity: "week",
      series: [{ metric: "shipment.transit_p50_hours", groupBy: "carrier" }],
      layout: "overlay",
    };

    const swapped = swapDeskPanels(resized, 0, 1);
    const nextState = {
      ...base,
      deskLayout: "main-2" as const,
      panels: swapped,
      from: "2026-01-01",
      to: "2026-06-30",
      filters: [
        {
          id: "carrier:vnd_alpha",
          filterKey: "carrier" as const,
          value: "vnd_alpha",
          label: "Carrier: Parcel Alpha",
        },
      ],
      view: "pivot" as const,
      overlays: ["calendar", "trips"],
    };

    const serialized = serializeExploreState(nextState, PLOT_PRESETS);
    expect(serialized.v).toBe(2);
    expect(serialized.desk).toBe("main-2");
    expect(serialized.view).toBe("pivot");
    expect(serialized.overlays).toBe("calendar,trips");

    const reparsed = parseExploreSearch(
      exploreSearchSchema.parse(serialized),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.deskLayout).toBe("main-2");
    expect(reparsed.panels).toHaveLength(3);
    expect(reparsed.panels[0]!.series[0]!.metric).toBe(
      "shipment.transit_p50_hours",
    );
    expect(reparsed.panels[0]!.granularity).toBe("week");
    expect(getSeriesDimensions(reparsed.panels[1]!.series[0]!)).toEqual([
      "spendingCategory",
      "vendor",
      "project",
    ]);
    expect(reparsed.filters).toEqual(nextState.filters);
    expect(reparsed.view).toBe("pivot");
    expect(reparsed.overlays).toEqual(["calendar", "trips"]);
  });

  it("repairs unknown presets, reversed dates, incompatible intervals, and malformed params without crashing", () => {
    const raw = exploreSearchSchema.parse({
      v: 99,
      preset: "nonexistent-starter",
      from: "2026-06-30",
      to: "2026-01-01",
      granularity: "day",
      series: JSON.stringify([
        {
          metric: "shipment.transit_p50_hours",
          groupBy: "carrier",
          dimensions: ["carrier"],
        },
      ]),
      filters: "{broken-json",
    });

    const repaired = parseExploreSearch(raw, PLOT_PRESETS, PLOT_METRICS);
    const codes = repaired.repairs.map((r) => r.code);
    expect(codes).toContain("future_url_version");
    expect(codes).toContain("unknown_preset");
    expect(codes).toContain("swapped_date_range");
    expect(codes).toContain("repaired_series_dimensions");
    expect(codes).toContain("repaired_granularity");
    expect(codes).toContain("malformed_filters_json");

    expect(repaired.from).toBe("2026-01-01");
    expect(repaired.to).toBe("2026-06-30");
    expect(repaired.granularity).toBe("week");
  });
});
