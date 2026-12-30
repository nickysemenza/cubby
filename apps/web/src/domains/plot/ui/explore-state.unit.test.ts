import {
  PLOT_FORMULA_STARTERS,
  PLOT_FORMULA_URL_MAX_LENGTH,
  PLOT_METRICS,
  PLOT_PRESETS,
  SHIPPED_PLOT_STARTERS,
  plotSeriesRequestSchema,
  type PlotFormulaRequest,
  type PlotMetricDescriptor,
  type PlotMetricId,
  type PlotPreset,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import {
  defaultParseSearch,
  defaultStringifySearch,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import {
  panelFromStarter,
  validateReportFilterAddition,
  type ParseExploreSearchOptions,
  type SerializeExploreStateOptions,
} from "./explore-link";
import { exploreSearchSchema } from "./explore-search";
import {
  assignStableSeriesKeys,
  buildHighlightFromTarget,
  checkMeasureAddition,
  compatibleCompareModes,
  compatibleGranularities,
  evaluatePanelFilters,
  getSeriesDimensions,
  metricDateBasis,
  panelDisplayTitle,
  panelFromPreset,
  parseExploreSearch,
  previewHighlightAsFilter,
  resizeDeskPanels,
  serializeExploreState,
  swapDeskPanels,
  withSeriesDimensions,
  type ExploreDeskState,
  type ExplorePanelState,
  type ExploreReportFilter,
} from "./explore-state";
import { series } from "./plot-readout.fixtures";

const EXPLORE_LINK_RECOMMENDED_MAX_LENGTH = PLOT_FORMULA_URL_MAX_LENGTH;

function buildExploreLink(
  state: ExploreDeskState,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  options?: SerializeExploreStateOptions,
) {
  const search = serializeExploreState(state, presets, options);
  const encoded = defaultStringifySearch(search);
  const queryString = encoded.startsWith("?") ? encoded.slice(1) : encoded;
  const length = queryString.length;
  return {
    search,
    queryString,
    length,
    exceedsRecommendedLength: length > EXPLORE_LINK_RECOMMENDED_MAX_LENGTH,
  };
}

function parseExploreQueryString(
  queryString: string,
  presets: readonly PlotPreset[] = PLOT_PRESETS,
  metrics: readonly PlotMetricDescriptor[] = [],
  options?: ParseExploreSearchOptions,
): ExploreDeskState {
  const raw = defaultParseSearch(
    queryString.startsWith("?") ? queryString : `?${queryString}`,
  );
  const validated = exploreSearchSchema.parse(raw);
  return parseExploreSearch(validated, presets, metrics, options);
}

const METRIC_BY_ID = new Map<PlotMetricId, PlotMetricDescriptor>(
  PLOT_METRICS.map((m) => [m.id, m]),
);

function syntheticSeriesOut(
  overrides: Partial<PlotSeriesOut> = {},
): PlotSeriesOut {
  return series({
    id: "s-1",
    requestId: "r-1",
    metric: "shipment.count",
    label: "Parcel Alpha",
    unit: "count",
    aggregation: "count",
    countNoun: ["shipment", "shipments"],
    breakdownKey: testShortcode("vendor", "carrier"),
    breakdownLabel: "Parcel Alpha",
    values: [4, 6, 5],
    total: 15,
    count: 15,
    meta: { sampleCount: 15 },
    ...overrides,
  });
}

describe("explore-state: dimensions (up to 3)", () => {
  it("marks a combined date and cost-type filter as partial", () => {
    const filter: ExploreReportFilter = {
      id: "materials-in-june",
      filterKey: "costType",
      value: "materials",
      label: "June materials",
      dateSpan: {
        label: "June",
        basis: "expense",
        from: "2026-06-01",
        to: "2026-06-30",
      },
    };
    const result = evaluatePanelFilters(
      {
        id: "p1",
        layout: "lanes",
        trendline: "none",
        series: [
          { metric: "expense.spending_net" },
          { metric: "expense.purchased_weight" },
        ],
      },
      [filter],
      "2026-01-01",
      "2026-12-31",
      METRIC_BY_ID,
    );
    expect(result.effectiveDateFrom).toBe("2026-06-01");
    expect(result.partiallyAppliedFilters).toEqual([filter]);
    expect(result.seriesStatus[1]!.appliedFilterIds).toEqual([]);
    expect(result.seriesStatus[1]!.unaffectedFilterIds).toEqual([filter.id]);
  });

  it("preserves catalog table scope and missing-value filters in Explore links", () => {
    const table = {
      categoryId: testShortcode("productCategory", "sample"),
      tableTitle: "Synthetic table",
    };
    const request = {
      metric: "expense.purchased_weight",
      groupBy: "catalogSpec",
      catalogSpec: { ...table, columnKey: "size" },
      filters: {
        catalogSpec: { ...table, columnKey: "material", value: null },
      },
    };
    const state = parseExploreSearch(
      exploreSearchSchema.parse({ series: JSON.stringify([request]) }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    const { queryString } = buildExploreLink(state, PLOT_PRESETS);
    const parsed = parseExploreQueryString(
      queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    const pane = parsed.panels[0]!;
    expect(pane.series[0]).toMatchObject(request);
    expect(
      withSeriesDimensions(pane.series[0]!, []).catalogSpec,
    ).toBeUndefined();
    expect(withSeriesDimensions(pane.series[0]!, []).filters).toEqual(
      request.filters,
    );
  });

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

    expect(
      compatibleCompareModes(
        [{ metric: "ai.charged_cost" }],
        false,
        METRIC_BY_ID,
      ).disabledReasons.previous_period,
    ).toBeUndefined();
    const nonComparable = compatibleCompareModes(
      [{ metric: "shipment.transit_p50_hours" }],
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
        series: syntheticSeriesOut(),
        bucket: null,
        bucketIndex: null,
        value: 15,
      },
      METRIC_BY_ID,
    );

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID);
    expect(preview.filter).not.toBeNull();
    expect(preview.filter?.filterKey).toBe("carrier");
    expect(preview.filter?.value).toBe(testShortcode("vendor", "carrier"));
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

  it.each([
    {
      name: "role=other with ordinary key",
      overrides: {
        role: "other" as const,
        breakdownKey: testShortcode("vendor", "ordinary-other"),
        breakdownLabel: "Other",
      },
    },
    {
      name: "role=unresolved with ordinary key",
      overrides: {
        role: "unresolved" as const,
        breakdownKey: testShortcode("vendor", "ordinary-unknown"),
        breakdownLabel: "Unknown",
      },
    },
    {
      name: "named role with __other__ sentinel key",
      overrides: {
        role: "named" as const,
        breakdownKey: "__other__",
        breakdownLabel: "Other",
      },
    },
    {
      name: "named role with __unknown__ sentinel key",
      overrides: {
        role: "named" as const,
        breakdownKey: "__unknown__",
        breakdownLabel: "Unknown",
      },
    },
  ])(
    "refuses to filter report by Other or Unknown synthetic bucket ($name)",
    ({ overrides }) => {
      const highlight = buildHighlightFromTarget(
        "p1",
        panels[0]!,
        {
          series: syntheticSeriesOut(overrides),
          bucket: null,
          bucketIndex: null,
          value: 3,
        },
        METRIC_BY_ID,
      );
      const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID);
      expect(preview.filter).toBeNull();
      expect(preview.reason).toContain("Other and Unknown");
    },
  );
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
          value: testShortcode("vendor", "alpha"),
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

  it("round-trips every shipped starter while omitting starter defaults", () => {
    expect(SHIPPED_PLOT_STARTERS.length).toBeGreaterThan(0);

    for (const starter of SHIPPED_PLOT_STARTERS) {
      const panel = panelFromStarter("p1", starter);
      const state: ExploreDeskState = {
        version: 2,
        deskLayout: "focus",
        panels: [panel],
        activePanelId: "p1",
        granularity: starter.granularity,
        compare: starter.compare,
        filters: [],
        view: "chart",
        overlays: [],
        repairs: [],
      };

      const built = buildExploreLink(state, PLOT_PRESETS);
      expect(built.search.starter).toBe(starter.id);
      expect(built.search.v).toBeUndefined();
      expect(built.search.preset).toBeUndefined();
      expect(built.search.granularity).toBeUndefined();
      expect(built.search.compare).toBeUndefined();
      expect(built.search.layout).toBeUndefined();
      expect(built.search.trendline).toBeUndefined();
      expect(built.search.series).toBeUndefined();
      expect(built.search.formula).toBeUndefined();
      expect(built.search.fv).toBeUndefined();
      expect(built.exceedsRecommendedLength).toBe(false);

      const reparsed = parseExploreQueryString(
        built.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(reparsed.repairs).toEqual([]);
      expect(reparsed.deskLayout).toBe("focus");
      expect(reparsed.granularity).toBe(starter.granularity);
      expect(reparsed.compare).toBe(starter.compare);
      expect(reparsed.panels).toHaveLength(1);
      expect(reparsed.panels[0]!.starterId).toBe(starter.id);
      expect(reparsed.panels[0]!.layout).toBe(starter.layout);
      expect(reparsed.panels[0]!.series).toEqual(panel.series);
      expect(reparsed.panels[0]!.formulas).toEqual(panel.formulas);
    }
  });

  it("preserves custom formulas with stable seriesKey and grouped filters in single and multi-panel links", () => {
    const customFormula: PlotFormulaRequest = {
      id: "net-vs-gross-share",
      label: "Refund share of gross",
      shortLabel: "Refund %",
      expression: {
        nodes: [
          { op: "ref", requestId: "credits", label: "Credits" },
          { op: "abs", input: 0 },
          { op: "ref", requestId: "gross", label: "Gross" },
          {
            op: "ratio",
            numerator: 1,
            denominator: 2,
            mode: "ratio_of_sums",
            scale: "percent",
          },
        ],
        root: 3,
      },
    };

    const customSeries = [
      withSeriesDimensions(
        {
          seriesKey: "credits",
          metric: "expense.spending_credits",
          filters: {
            spendingCategory: testShortcode("spendingCategory", "dining"),
            vendor: testShortcode("vendor", "carrier"),
          },
        },
        ["spendingCategory", "vendor"],
      ),
      {
        seriesKey: "gross",
        metric: "expense.spending_gross" as const,
        filters: {
          spendingCategory: testShortcode("spendingCategory", "dining"),
        },
      },
    ];

    // Single-panel custom formula work
    const singleState: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [
        {
          id: "p1",
          series: customSeries,
          formulas: [customFormula],
          layout: "overlay",
          trendline: "none",
          scaleMode: "linear",
          gapMode: "bridge_single",
        },
      ],
      activePanelId: "p1",
      from: "2026-01-01",
      to: "2026-06-30",
      granularity: "month",
      compare: "none",
      filters: [],
      view: "chart",
      overlays: [],
      repairs: [],
    };

    const singleBuilt = buildExploreLink(singleState, PLOT_PRESETS);
    expect(singleBuilt.search.starter).toBeUndefined();
    expect(singleBuilt.search.formula).toBeDefined();
    expect(singleBuilt.search.fv).toBe("1");
    expect(singleBuilt.search.scale).toBe("linear");
    expect(singleBuilt.search.gap).toBe("bridge_single");

    const singleReparsed = parseExploreQueryString(
      singleBuilt.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(singleReparsed.repairs).toEqual([]);
    expect(singleReparsed.panels[0]!.series).toEqual(customSeries);
    expect(singleReparsed.panels[0]!.formulas).toEqual([customFormula]);
    expect(singleReparsed.panels[0]!.scaleMode).toBe("linear");
    expect(singleReparsed.panels[0]!.gapMode).toBe("bridge_single");

    // Multi-panel with starter panel + custom formula panel
    const shippingStarter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.id === "shipping-transit-spread",
    )!;
    const multiState: ExploreDeskState = {
      ...singleState,
      deskLayout: "pair",
      panels: [
        panelFromStarter("p1", shippingStarter),
        {
          id: "p2",
          series: customSeries,
          formulas: [customFormula],
          layout: "overlay",
          trendline: "none",
        },
      ],
      activePanelId: "p2",
    };

    const multiBuilt = buildExploreLink(multiState, PLOT_PRESETS);
    const multiReparsed = parseExploreQueryString(
      multiBuilt.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(multiReparsed.repairs).toEqual([]);
    expect(multiReparsed.activePanelId).toBe("p2");
    expect(multiReparsed.panels[0]!.starterId).toBe(shippingStarter.id);
    expect(multiReparsed.panels[0]!.formulas).toEqual(shippingStarter.formulas);
    expect(multiReparsed.panels[1]!.series).toEqual(customSeries);
    expect(multiReparsed.panels[1]!.formulas).toEqual([customFormula]);
  });

  it("does not leak multi-panel granularity/compare overrides into desk state and preserves active panel + swappable IDs", () => {
    const base = parseExploreSearch({}, PLOT_PRESETS, PLOT_METRICS);
    const panels = resizeDeskPanels(base.panels, "main-2", PLOT_PRESETS);
    panels[0] = {
      ...panels[0]!,
      granularity: "week",
      compare: "previous_period",
      layout: "lanes",
      trendline: "none", // explicit trend off on lanes!
    };

    const swapped = swapDeskPanels(panels, 0, 1);
    const state: ExploreDeskState = {
      ...base,
      deskLayout: "main-2",
      panels: swapped,
      activePanelId: "p1", // now at index 1 after swap
      from: "2026-01-01",
      to: "2026-06-30",
      granularity: "month",
      compare: "none",
    };

    const serialized = serializeExploreState(state, PLOT_PRESETS);
    // Desk-level granularity & compare remain "month" / omitted (not leaked from p1)
    expect(serialized.granularity).toBe("month");
    expect(serialized.compare).toBeUndefined();
    expect(serialized.active).toBe("p1");

    const reparsed = parseExploreSearch(
      exploreSearchSchema.parse(serialized),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.granularity).toBe("month");
    expect(reparsed.compare).toBe("none");
    expect(reparsed.activePanelId).toBe("p1");
    expect(reparsed.panels.map((p) => p.id)).toEqual(["p2", "p1", "p3"]);
    expect(reparsed.panels[0]!.granularity).toBeUndefined();
    expect(reparsed.panels[0]!.compare).toBeUndefined();
    expect(reparsed.panels[1]!.granularity).toBe("week");
    expect(reparsed.panels[1]!.compare).toBe("previous_period");
    expect(reparsed.panels[1]!.layout).toBe("lanes");
    expect(reparsed.panels[1]!.trendline).toBe("none");
  });

  it("preserves explicit trendline off on single-panel lanes layout", () => {
    const state: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [
        {
          id: "p1",
          presetId: "health-steps-active-energy",
          series: [
            { metric: "health.steps" },
            { metric: "health.active_energy" },
          ],
          layout: "lanes",
          trendline: "none",
        },
      ],
      activePanelId: "p1",
      granularity: "day",
      compare: "none",
      filters: [],
      view: "chart",
      overlays: [],
      repairs: [],
    };

    const serialized = serializeExploreState(state, PLOT_PRESETS);
    expect(serialized.trendline).toBe("none");

    const reparsed = parseExploreSearch(
      exploreSearchSchema.parse(serialized),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.panels[0]!.layout).toBe("lanes");
    expect(reparsed.panels[0]!.trendline).toBe("none");
  });

  it("round-trips relationship state and desk report state via plotReportStateSchema", () => {
    const state: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [
        {
          id: "p1",
          series: [
            { metric: "health.sleep_duration" },
            { metric: "coaching.scale_weight" },
          ],
          layout: "scatter",
          trendline: "none",
          scaleMode: "focus",
          gapMode: "bridge_single",
          relationship: {
            xSeriesId: "health.sleep_duration:total",
            ySeriesId: "coaching.scale_weight:total",
            lag: 1,
            transform: "change",
            showFit: true,
            excludePartial: false,
            view: "paired_lanes",
          },
        },
      ],
      activePanelId: "p1",
      from: "2026-01-01",
      to: "2026-03-31",
      granularity: "day",
      compare: "none",
      filters: [],
      view: "chart",
      overlays: [],
      report: {
        id: "worth_it",
        tier: "vip",
        festivalsOnly: true,
      },
      repairs: [],
    };

    const built = buildExploreLink(state, PLOT_PRESETS);
    expect(built.search.v).toBe(2);
    expect(built.search.rel).toBeDefined();
    expect(built.search.report).toBeDefined();

    const reparsed = parseExploreQueryString(
      built.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.panels[0]!.scaleMode).toBe("focus");
    expect(reparsed.panels[0]!.gapMode).toBe("bridge_single");
    expect(reparsed.panels[0]!.relationship).toEqual(
      state.panels[0]!.relationship,
    );
    expect(reparsed.report).toEqual(state.report);

    // Malformed & schema-invalid report params produce repair notices
    const malformedReport = parseExploreSearch(
      exploreSearchSchema.parse({ report: "{bad-json" }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(malformedReport.report).toBeUndefined();
    expect(malformedReport.repairs.map((r) => r.code)).toContain(
      "malformed_report_json",
    );

    const invalidReport = parseExploreSearch(
      exploreSearchSchema.parse({
        report: JSON.stringify({ kind: "unknown" }),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(invalidReport.report).toBeUndefined();
    expect(invalidReport.repairs.map((r) => r.code)).toContain(
      "invalid_report_state",
    );
  });

  it("skips unauthorized or stale starters, metrics, formulas, overlays, and active panels with repair notices", () => {
    const healthStarter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.requiresHealthAccess,
    )!;
    const unauthorizedStarterState = parseExploreSearch(
      exploreSearchSchema.parse({ starter: healthStarter.id }),
      PLOT_PRESETS,
      PLOT_METRICS,
      { healthAuthorized: false },
    );
    expect(unauthorizedStarterState.repairs.map((r) => r.code)).toContain(
      "unauthorized_starter",
    );
    expect(unauthorizedStarterState.panels[0]!.starterId).toBeUndefined();
    expect(
      unauthorizedStarterState.panels[0]!.series.every(
        (s) =>
          !s.metric.startsWith("health.") && !s.metric.startsWith("coaching."),
      ),
    ).toBe(true);

    // Unauthorized metric referenced by a custom formula rejects both with clear repair notices
    const formulaDependingOnHealth = {
      v: 1,
      formulas: [
        {
          id: "w-change",
          label: "Weight change",
          expression: {
            nodes: [
              { op: "ref", requestId: "wt" },
              { op: "change", input: 0, offset: 7, mode: "absolute" },
            ],
            root: 1,
          },
        },
      ],
    };
    const unauthorizedFormulaState = parseExploreSearch(
      exploreSearchSchema.parse({
        series: JSON.stringify([
          { seriesKey: "wt", metric: "coaching.scale_weight" },
          { seriesKey: "spend", metric: "expense.spending_net" },
        ]),
        formula: JSON.stringify(formulaDependingOnHealth),
        fv: "1",
        overlays: "calendar,private-health",
        active: "p99",
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
      {
        healthAuthorized: false,
        allowedOverlays: new Set(["calendar"]),
      },
    );
    const codes = unauthorizedFormulaState.repairs.map((r) => r.code);
    expect(codes).toContain("unauthorized_metric");
    expect(codes).toContain("dropped_unauthorized_formula");
    expect(codes).toContain("unauthorized_overlay");
    expect(codes).toContain("unknown_active_panel");
    expect(unauthorizedFormulaState.panels[0]!.formulas).toEqual([]);
    expect(unauthorizedFormulaState.panels[0]!.series).toEqual([
      { seriesKey: "spend", metric: "expense.spending_net" },
    ]);
    expect(unauthorizedFormulaState.overlays).toEqual(["calendar"]);
    expect(unauthorizedFormulaState.activePanelId).toBe("p1");

    // Unavailable starter emits unavailable_starter notice
    const unavailableStarter = PLOT_FORMULA_STARTERS.find(
      (s) => s.availability !== "available",
    );
    expect(unavailableStarter).toBeDefined();
    const unavail = parseExploreSearch(
      exploreSearchSchema.parse({ starter: unavailableStarter!.id }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(unavail.repairs.map((r) => r.code)).toContain("unavailable_starter");

    // Stale formula ref to non-existent seriesKey
    const staleFormula = parseExploreSearch(
      exploreSearchSchema.parse({
        series: JSON.stringify([
          { seriesKey: "a", metric: "expense.spending_net" },
        ]),
        formula: JSON.stringify({
          v: 1,
          formulas: [
            {
              id: "stale",
              label: "Stale ratio",
              expression: {
                nodes: [
                  { op: "ref", requestId: "a" },
                  { op: "ref", requestId: "missing_key" },
                  { op: "sub", left: 0, right: 1 },
                ],
                root: 2,
              },
            },
          ],
        }),
        fv: "1",
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(staleFormula.repairs.map((r) => r.code)).toContain(
      "dropped_stale_formula_ref",
    );
    expect(staleFormula.panels[0]!.formulas).toEqual([]);
  });

  it("preserves an empty starter override after rejecting a colliding formula", () => {
    const starter = PLOT_FORMULA_STARTERS.find(
      (entry) => entry.id === "money-refund-rate",
    )!;
    const state = parseExploreSearch(
      exploreSearchSchema.parse({
        starter: starter.id,
        formula: JSON.stringify({
          v: 1,
          formulas: [{ ...starter.formulas[0], id: "gross" }],
        }),
        fv: "1",
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(state.repairs.map((notice) => notice.code)).toContain(
      "dropped_duplicate_formula_id",
    );
    expect(state.panels[0]!.formulas).toEqual([]);
    const reopened = parseExploreQueryString(
      buildExploreLink(state, PLOT_PRESETS).queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reopened.panels[0]!.formulas).toEqual([]);
  });

  it("handles long multi-panel links and safely repairs truncated long links", () => {
    const complexFormula: PlotFormulaRequest = {
      id: "rolling-spread",
      label: "Long custom formula with rolling average and spread",
      shortLabel: "Spread",
      description:
        "Synthetic multi-step formula to exercise long link encoding.",
      expression: {
        nodes: [
          { op: "ref", requestId: "gross", label: "Gross spend" },
          { op: "ref", requestId: "credits", label: "Refund credits" },
          { op: "abs", input: 1 },
          { op: "sub", left: 0, right: 2 },
          {
            op: "rolling_mean",
            input: 3,
            window: 7,
            requireCurrent: true,
            minCoverage: 0.5,
          },
        ],
        root: 4,
      },
    };

    const longFilters: ExploreReportFilter[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        id: `vendor:VEN-${1000 + idx}`,
        filterKey: "vendor" as const,
        value: testShortcode("vendor", "synthetic" + idx),
        label: `Vendor Synthetic Merchant Number ${idx + 1}`,
      }),
    );

    const longState: ExploreDeskState = {
      version: 2,
      deskLayout: "main-2",
      panels: [
        {
          id: "p1",
          title: "Primary spending breakdown and formula analysis",
          series: [
            withSeriesDimensions(
              {
                seriesKey: "gross",
                metric: "expense.spending_gross",
                filters: {
                  spendingCategory: testShortcode("spendingCategory", "dining"),
                  vendor: testShortcode("vendor", "carrier"),
                },
              },
              ["spendingCategory", "vendor", "project"],
            ),
            {
              seriesKey: "credits",
              metric: "expense.spending_credits",
              filters: {
                spendingCategory: testShortcode("spendingCategory", "dining"),
              },
            },
          ],
          formulas: [complexFormula],
          layout: "overlay",
          trendline: "rolling",
          scaleMode: "linear",
          gapMode: "bridge_single",
        },
        {
          id: "p2",
          title: "Carrier timing panel with custom overrides",
          series: [
            {
              seriesKey: "p50",
              metric: "shipment.order_to_delivery_p50_days",
              groupBy: "carrier",
              topN: 8,
              filters: { carrier: testShortcode("vendor", "carrier") },
            },
            {
              seriesKey: "p90",
              metric: "shipment.order_to_delivery_p90_days",
              groupBy: "carrier",
              topN: 8,
            },
          ],
          granularity: "week",
          compare: "previous_period",
          layout: "lanes",
          trendline: "none",
        },
        {
          id: "p3",
          title: "Relationship scatter panel",
          series: [
            { metric: "health.sleep_duration" },
            { metric: "coaching.scale_weight" },
          ],
          granularity: "day",
          layout: "scatter",
          trendline: "none",
          relationship: {
            xSeriesId: "health.sleep_duration:total",
            ySeriesId: "coaching.scale_weight:total",
            lag: 1,
            transform: "change",
            showFit: true,
            view: "paired_lanes",
          },
        },
      ],
      activePanelId: "p3",
      from: "2026-01-01",
      to: "2026-06-30",
      granularity: "month",
      compare: "prior_year",
      filters: longFilters,
      view: "pivot",
      overlays: ["calendar", "trips", "outings"],
      report: { id: "entertainment_spending", spendingDateBasis: "purchase" },
      repairs: [],
    };

    const built = buildExploreLink(longState, PLOT_PRESETS);
    expect(built.length).toBeGreaterThan(EXPLORE_LINK_RECOMMENDED_MAX_LENGTH);
    expect(built.exceedsRecommendedLength).toBe(true);

    const reparsed = parseExploreQueryString(
      built.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.deskLayout).toBe("main-2");
    expect(reparsed.activePanelId).toBe("p3");
    expect(reparsed.panels).toHaveLength(3);
    expect(reparsed.panels[0]!.formulas).toEqual([complexFormula]);
    expect(reparsed.panels[1]!.trendline).toBe("none");
    expect(reparsed.panels[2]!.relationship).toEqual(
      longState.panels[2]!.relationship,
    );
    expect(reparsed.filters).toEqual(longFilters);
    expect(reparsed.report).toEqual(longState.report);

    // Truncated link fails closed, never throws, and stays empty across edits
    const truncatedPanels = parseExploreQueryString(
      built.queryString.slice(0, 420),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(truncatedPanels.panels).toHaveLength(3);
    expect(truncatedPanels.panels.every((p) => p.series.length === 0)).toBe(
      true,
    );
    expect(truncatedPanels.overlays).toEqual([]);
    expect(truncatedPanels.report).toBeUndefined();
    expect(truncatedPanels.repairs.map((r) => r.code)).toEqual(
      expect.arrayContaining(["malformed_panels_json", "blocked_report"]),
    );
    const reserializedTruncated = buildExploreLink(
      { ...truncatedPanels, view: "rows", activePanelId: "p2" },
      PLOT_PRESETS,
    );
    const reparsedTruncated = parseExploreQueryString(
      reserializedTruncated.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsedTruncated.panels).toHaveLength(3);
    expect(reparsedTruncated.panels.every((p) => p.series.length === 0)).toBe(
      true,
    );

    // Truncation inside filters after complete panels also fails closed
    const filtersIdx = built.queryString.indexOf("&filters=");
    expect(filtersIdx).toBeGreaterThan(0);
    const truncatedFilters = parseExploreQueryString(
      built.queryString.slice(0, filtersIdx + 36),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(truncatedFilters.panels).toHaveLength(3);
    expect(truncatedFilters.panels.every((p) => p.series.length === 0)).toBe(
      true,
    );
    expect(truncatedFilters.overlays).toEqual([]);
    expect(truncatedFilters.report).toBeUndefined();
    expect(truncatedFilters.repairs.map((r) => r.code)).toEqual(
      expect.arrayContaining(["malformed_filters_json", "blocked_report"]),
    );
  });

  it("encodes only starter overrides, preserves grouped filters on starter copies, and repairs duplicate panel IDs & bad relationship axes", () => {
    const shippingStarter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.id === "shipping-carrier-volume",
    )!;
    const panel = panelFromStarter("p1", shippingStarter);
    // Override granularity + add a grouped carrier filter on the starter's series
    const overridden: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [
        {
          ...panel,
          series: [
            {
              ...panel.series[0]!,
              filters: { carrier: testShortcode("vendor", "carrier") },
            },
          ],
        },
      ],
      activePanelId: "p1",
      granularity: "week",
      compare: shippingStarter.compare,
      filters: [],
      view: "chart",
      overlays: [],
      repairs: [],
    };

    const built = buildExploreLink(overridden, PLOT_PRESETS);
    expect(built.search.starter).toBe(shippingStarter.id);
    expect(built.search.granularity).toBe("week");
    expect(built.search.compare).toBeUndefined();
    expect(built.search.layout).toBeUndefined();
    expect(built.search.series).toBeDefined();

    const reparsed = parseExploreQueryString(
      built.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.granularity).toBe("week");
    expect(reparsed.panels[0]!.starterId).toBe(shippingStarter.id);
    expect(reparsed.panels[0]!.series[0]!.filters).toEqual({
      carrier: testShortcode("vendor", "carrier"),
    });

    // Duplicate panel IDs and self-referential relationship axes are repaired cleanly
    const repaired = parseExploreSearch(
      exploreSearchSchema.parse({
        v: 2,
        desk: "pair",
        panels: JSON.stringify([
          {
            id: "p1",
            series: [{ metric: "expense.spending_net" }],
            relationship: {
              xSeriesId: "same:id",
              ySeriesId: "same:id",
              lag: 2,
            },
          },
          {
            id: "p1",
            series: [{ metric: "shipment.count" }],
          },
        ]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    const codes = repaired.repairs.map((r) => r.code);
    expect(codes).toContain("repaired_duplicate_panel_id");
    expect(codes).toContain("invalid_relationship_state");
    expect(new Set(repaired.panels.map((p) => p.id)).size).toBe(2);
    expect(repaired.panels[0]!.relationship).toEqual({ lag: 2 });
  });

  it("assigns stable non-colliding series keys before repair and preserves them across deletion and serialization (#1)", () => {
    const collided = assignStableSeriesKeys([
      { metric: "expense.spending_net" },
      { seriesKey: "s0", metric: "expense.spending_gross" },
      { seriesKey: "s0", metric: "expense.spending_credits" },
    ]);
    expect(collided.map((s) => s.seriesKey)).toEqual(["s1", "s0", "s2"]);

    // Add three unkeyed same-unit measures, reference s1, then remove the first.
    const initial = assignStableSeriesKeys([
      { metric: "expense.spending_net" },
      { metric: "expense.spending_gross" },
      { metric: "expense.spending_credits" },
    ]);
    expect(initial.map((s) => s.seriesKey)).toEqual(["s0", "s1", "s2"]);

    const afterDeleteFirst = assignStableSeriesKeys(initial.slice(1));
    expect(afterDeleteFirst.map((s) => s.seriesKey)).toEqual(["s1", "s2"]);
    expect(afterDeleteFirst.map((s) => s.metric)).toEqual([
      "expense.spending_gross",
      "expense.spending_credits",
    ]);

    const refS1Formula: PlotFormulaRequest = {
      id: "gross-change",
      label: "Gross change",
      expression: {
        nodes: [
          { op: "ref", requestId: "s1" },
          { op: "change", input: 0, offset: 1, mode: "absolute" },
        ],
        root: 1,
      },
    };
    const refRemovedS0Formula: PlotFormulaRequest = {
      id: "removed-net",
      label: "Removed net",
      expression: {
        nodes: [
          { op: "ref", requestId: "s0" },
          { op: "abs", input: 0 },
        ],
        root: 1,
      },
    };

    const builtAfterDelete = buildExploreLink(
      {
        version: 2,
        deskLayout: "focus",
        panels: [
          {
            id: "p1",
            series: afterDeleteFirst,
            formulas: [refS1Formula, refRemovedS0Formula],
            layout: "overlay",
            trendline: "none",
          },
        ],
        activePanelId: "p1",
        granularity: "month",
        compare: "none",
        filters: [],
        view: "chart",
        overlays: [],
        repairs: [],
      },
      PLOT_PRESETS,
    );

    const reparsedAfterDelete = parseExploreQueryString(
      builtAfterDelete.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsedAfterDelete.panels[0]!.series).toEqual(afterDeleteFirst);
    expect(reparsedAfterDelete.panels[0]!.formulas).toEqual([refS1Formula]);
    expect(reparsedAfterDelete.repairs.map((r) => r.code)).toContain(
      "dropped_stale_formula_ref",
    );

    // Parsing an unkeyed URL where index 0 is dropped during repair must not
    // shift s2 into s1 and silently retarget a formula referencing s1.
    const repairedUnkeyed = parseExploreSearch(
      exploreSearchSchema.parse({
        series: JSON.stringify([
          { metric: "coaching.scale_weight" },
          { metric: "expense.spending_net" },
          { metric: "expense.spending_gross" },
        ]),
        formula: JSON.stringify({
          v: 1,
          formulas: [
            {
              id: "net-abs",
              label: "Net abs",
              expression: {
                nodes: [
                  { op: "ref", requestId: "s1" },
                  { op: "abs", input: 0 },
                ],
                root: 1,
              },
            },
            {
              id: "wt-abs",
              label: "Weight abs",
              expression: {
                nodes: [
                  { op: "ref", requestId: "s0" },
                  { op: "abs", input: 0 },
                ],
                root: 1,
              },
            },
          ],
        }),
        fv: "1",
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
      { healthAuthorized: false },
    );

    expect(repairedUnkeyed.panels[0]!.series).toEqual([
      { seriesKey: "s1", metric: "expense.spending_net" },
      { seriesKey: "s2", metric: "expense.spending_gross" },
    ]);
    expect(repairedUnkeyed.panels[0]!.formulas?.map((f) => f.id)).toEqual([
      "net-abs",
    ]);
    expect(repairedUnkeyed.repairs.map((r) => r.code)).toContain(
      "unauthorized_metric",
    );
    expect(repairedUnkeyed.repairs.map((r) => r.code)).toContain(
      "dropped_unauthorized_formula",
    );
  });

  it("intersects linked filters, reports conflicts instead of overwriting scope or disjoint dates, and labels partially affected panels (#3)", () => {
    const carrierA = testShortcode("vendor", "carrier-a");
    const carrierB = testShortcode("vendor", "carrier-b");

    const scopedPanel: ExplorePanelState = {
      id: "p1",
      series: [
        {
          seriesKey: "s0",
          metric: "shipment.count",
          filters: { carrier: carrierA },
        },
      ],
      layout: "overlay",
      trendline: "none",
    };

    const carrierBFilter: ExploreReportFilter = {
      id: `carrier:${carrierB}`,
      filterKey: "carrier",
      value: carrierB,
      label: "Carrier: Parcel Beta",
    };
    const conflictRes = evaluatePanelFilters(
      scopedPanel,
      [carrierBFilter],
      "2026-01-01",
      "2026-06-30",
      METRIC_BY_ID,
    );
    expect(conflictRes.effectiveSeries[0]!.filters?.carrier).toBe(carrierA);
    expect(conflictRes.appliedFilters).toEqual([]);
    expect(conflictRes.conflicts).toHaveLength(1);
    expect(conflictRes.conflicts[0]!.seriesKeys).toEqual(["s0"]);
    expect(conflictRes.seriesStatus[0]!.conflictingFilterIds).toEqual([
      carrierBFilter.id,
    ]);

    // Matching restriction intersects cleanly without conflict
    const carrierAFilter: ExploreReportFilter = {
      id: `carrier:${carrierA}`,
      filterKey: "carrier",
      value: carrierA,
      label: "Carrier: Parcel Alpha",
    };
    const sameRes = evaluatePanelFilters(
      scopedPanel,
      [carrierAFilter],
      "2026-01-01",
      "2026-06-30",
      METRIC_BY_ID,
    );
    expect(sameRes.conflicts).toEqual([]);
    expect(sameRes.appliedFilters).toEqual([carrierAFilter]);
    expect(sameRes.effectiveSeries[0]!.filters?.carrier).toBe(carrierA);

    // Mixed-domain panel marks carrier filter as partially applied and labels unaffected series
    const mixedPanel: ExplorePanelState = {
      id: "p-mixed",
      series: assignStableSeriesKeys([
        { metric: "shipment.count" },
        { metric: "expense.spending_net" },
      ]),
      layout: "lanes",
      trendline: "none",
    };
    const mixedRes = evaluatePanelFilters(
      mixedPanel,
      [carrierBFilter],
      "2026-01-01",
      "2026-06-30",
      METRIC_BY_ID,
    );
    expect(mixedRes.appliedFilters).toEqual([carrierBFilter]);
    expect(mixedRes.partiallyAppliedFilters).toEqual([carrierBFilter]);
    expect(mixedRes.effectiveSeries[0]!.filters?.carrier).toBe(carrierB);
    expect(mixedRes.effectiveSeries[1]!.filters).toBeUndefined();
    expect(mixedRes.seriesStatus[0]!.appliedFilterIds).toEqual([
      carrierBFilter.id,
    ]);
    expect(mixedRes.seriesStatus[1]!.unaffectedFilterIds).toEqual([
      carrierBFilter.id,
    ]);

    // Disjoint date filters report a conflict instead of replacing with the last filter's range
    const febFilter: ExploreReportFilter = {
      id: "date:shipment_activity:2026-02-01..2026-02-28",
      label: "Feb 2026",
      dateSpan: {
        from: "2026-02-01",
        to: "2026-02-28",
        basis: "shipment_activity",
        label: "Feb 2026",
      },
    };
    const aprFilter: ExploreReportFilter = {
      id: "date:shipment_activity:2026-04-01..2026-04-30",
      label: "Apr 2026",
      dateSpan: {
        from: "2026-04-01",
        to: "2026-04-30",
        basis: "shipment_activity",
        label: "Apr 2026",
      },
    };
    const disjointRes = evaluatePanelFilters(
      scopedPanel,
      [febFilter, aprFilter],
      "2026-01-01",
      "2026-06-30",
      METRIC_BY_ID,
    );
    expect(disjointRes.effectiveDateFrom).toBe("2026-02-01");
    expect(disjointRes.effectiveDateTo).toBe("2026-02-28");
    expect(disjointRes.appliedFilters).toEqual([febFilter]);
    expect(disjointRes.conflicts).toHaveLength(1);
    expect(disjointRes.conflicts[0]!.filter.id).toBe(aprFilter.id);
  });

  it("rejects series with invalid linked filters without restoring unrestricted data (#5)", () => {
    for (const rawSearch of [
      {
        preset: "shipments-carrier-volume",
        series: JSON.stringify([
          {
            metric: "shipment.count",
            filters: { carrier: "not-a-valid-shortcode" },
          },
        ]),
      },
      {
        series: JSON.stringify([
          {
            metric: "health.steps",
            filters: { member: "invalid-member" },
          },
        ]),
      },
      // Unknown filter keys must not be silently stripped to unrestricted data
      {
        series: JSON.stringify([
          {
            metric: "shipment.count",
            filters: { unknownFilter: "abc" },
          },
        ]),
      },
    ]) {
      const parsed = parseExploreSearch(
        exploreSearchSchema.parse(rawSearch),
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(parsed.panels[0]!.series).toEqual([]);
      expect(parsed.repairs.map((r) => r.code)).toContain(
        "dropped_invalid_series_filter",
      );
      expect(parsed.repairs.map((r) => r.code)).not.toContain(
        "repaired_series_dimensions",
      );
    }

    // Mixed series: invalid-filter series is dropped while valid sibling keeps its stable key
    const validCarrier = testShortcode("vendor", "carrier-valid");
    const mixedInvalid = parseExploreSearch(
      exploreSearchSchema.parse({
        series: JSON.stringify([
          {
            metric: "shipment.count",
            filters: { carrier: "malformed" },
          },
          {
            metric: "shipment.order_to_delivery_p50_days",
            filters: { carrier: validCarrier },
          },
        ]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(mixedInvalid.panels[0]!.series).toEqual([
      {
        seriesKey: "s1",
        metric: "shipment.order_to_delivery_p50_days",
        filters: { carrier: validCarrier },
      },
    ]);
    expect(mixedInvalid.repairs.map((r) => r.code)).toContain(
      "dropped_invalid_series_filter",
    );

    // Multi-panel: invalid-filter panel stays empty without restoring preset fallback
    const multiInvalid = parseExploreSearch(
      exploreSearchSchema.parse({
        v: 2,
        desk: "pair",
        panels: JSON.stringify([
          {
            id: "p1",
            presetId: "shipments-carrier-volume",
            series: [
              {
                metric: "shipment.count",
                filters: { carrier: "malformed" },
              },
            ],
          },
          {
            id: "p2",
            series: [{ metric: "expense.spending_net" }],
          },
        ]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(multiInvalid.panels[0]!.series).toEqual([]);
    expect(multiInvalid.panels[1]!.series).toEqual([
      { seriesKey: "s0", metric: "expense.spending_net" },
    ]);
    expect(multiInvalid.repairs.map((r) => r.code)).toContain(
      "dropped_invalid_series_filter",
    );
  });

  it("serializes explicit compare:none and layout:auto overrides relative to matched preset defaults (#10)", () => {
    const ytdPreset = PLOT_PRESETS.find(
      (p) => p.id === "finance-ytd-cumulative",
    )!;
    expect(ytdPreset.compare).toBe("prior_year");
    expect(ytdPreset.layout).toBe("overlay");

    const panel = panelFromPreset("p1", ytdPreset);
    expect(panelDisplayTitle(panel, PLOT_PRESETS, METRIC_BY_ID)).toBe(
      ytdPreset.title,
    );

    // Preset defaults are omitted cleanly
    const defaultState: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [panel],
      activePanelId: "p1",
      granularity: ytdPreset.granularity,
      compare: ytdPreset.compare,
      filters: [],
      view: "chart",
      overlays: [],
      repairs: [],
    };
    const defaultSerialized = serializeExploreState(defaultState, PLOT_PRESETS);
    expect(defaultSerialized.preset).toBe(ytdPreset.id);
    expect(defaultSerialized.compare).toBeUndefined();
    expect(defaultSerialized.layout).toBeUndefined();

    // Explicit overrides (compare: "none", layout: "auto") survive round-trip
    const overriddenState: ExploreDeskState = {
      ...defaultState,
      panels: [{ ...panel, layout: "auto", trendline: "none" }],
      compare: "none",
      report: {
        id: "forgotten-favorites",
        recipePool: "all",
        maxRank: 25,
        minDaysSinceEaten: 45,
      },
    };
    const built = buildExploreLink(overriddenState, PLOT_PRESETS);
    expect(built.search.preset).toBe(ytdPreset.id);
    expect(built.search.compare).toBe("none");
    expect(built.search.layout).toBe("auto");

    const reparsed = parseExploreQueryString(
      built.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(reparsed.repairs).toEqual([]);
    expect(reparsed.compare).toBe("none");
    expect(reparsed.panels[0]!.layout).toBe("auto");
    expect(reparsed.panels[0]!.presetId).toBe(ytdPreset.id);
    expect(reparsed.report).toEqual(overriddenState.report);
  });
});

describe("scope after unrelated desk edits", () => {
  it("resolves mixed legacy keys by original position and rejects ambiguous operands", () => {
    const parse = (key: string) =>
      parseExploreSearch(
        {
          series: JSON.stringify([
            { metric: "expense.spending_gross", seriesKey: key },
            { metric: "expense.spending_net" },
            { metric: "expense.spending_credits" },
          ]),
          formula: JSON.stringify({
            v: 1,
            formulas: [
              {
                id: "linked",
                label: "Linked",
                expression: { nodes: [{ op: "ref", requestId: "s1" }] },
              },
            ],
          }),
        },
        PLOT_PRESETS,
        PLOT_METRICS,
      );
    const good = parse("gross").panels[0]!;
    expect(good.series.map((s) => s.seriesKey)).toEqual(["gross", "s1", "s2"]);
    expect(good.formulas?.[0]?.id).toBe("linked");
    const collided = parse("s1");
    expect(collided.repairs.map((r) => r.code)).toContain(
      "ambiguous_series_key",
    );
    expect(collided.panels[0]?.series.map((s) => s.seriesKey)).toEqual(["s2"]);
    expect(collided.panels[0]?.formulas).toEqual([]);
  });
  it.each([
    {
      series: JSON.stringify([
        { metric: "shipment.count", filters: { carrier: "invalid" } },
      ]),
    },
    {
      series: JSON.stringify([
        {
          metric: "ai.calls_count",
          filters: { carrier: testShortcode("vendor", "valid") },
        },
      ]),
    },
    { filters: "{bad" },
    {
      filters: JSON.stringify([
        { id: "f", k: "unsupported", v: "foo", l: "Filter" },
      ]),
    },
  ])("does not repopulate blocked data on view changes", (search) => {
    const original = parseExploreSearch(search, PLOT_PRESETS, PLOT_METRICS);
    expect(original.panels[0]?.series).toEqual([]);
    const url = buildExploreLink({ ...original, view: "pivot" });
    expect(
      parseExploreQueryString(url.queryString, PLOT_PRESETS, PLOT_METRICS)
        .panels[0]?.series,
    ).toEqual([]);
  });
  it("retains ledger controls and breakdown display through focus, pair and pivot navigation", () => {
    const ledger = {
      sort: { column: "total" as const, direction: "desc" as const },
      search: "synthetic",
      flipped: true,
      heat: true,
      page: 2,
      selectedKey: "c",
      columnPage: 2,
      periodOrder: "desc" as const,
      expandedKeys: ["*", "a"],
    };
    const original = parseExploreSearch(
      {
        view: "pivot",
        ledger,
        seriesDisplay: { s0: { trendline: "linear", showCompare: false } },
        facets: { display: "volume", choiceKey: "synthetic" },
        breakdown: "percent",
      },
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    for (const deskLayout of ["focus", "pair"] as const) {
      const changed = {
        ...original,
        deskLayout,
        panels: resizeDeskPanels(original.panels, deskLayout, PLOT_PRESETS),
        view: "rows" as const,
      };
      const reparsed = parseExploreQueryString(
        buildExploreLink(changed).queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(reparsed.panels[0]).toMatchObject({
        ledger,
        seriesDisplay: { s0: { trendline: "linear", showCompare: false } },
        facets: { display: "volume", choiceKey: "synthetic" },
        breakdown: "percent",
      });
    }
  });

  it.each([
    {
      name: "truncated series JSON with preset",
      raw: {
        preset: "finance-spending-by-category",
        series: '[{"metric":"shipment.count","filters":{"carrier":"vnd_trunc',
      },
      expectedCode: "malformed_series_json",
    },
    {
      name: "empty series param",
      raw: { preset: "shipments-carrier-volume", series: "" },
      expectedCode: "malformed_series_json",
    },
    {
      name: "non-array series JSON",
      raw: { starter: "shipping-carrier-volume", series: '{"metric":"x"}' },
      expectedCode: "invalid_series_param",
    },
    {
      name: "non-string raw series from router parser",
      raw: { preset: "shipments-carrier-volume", series: 123 },
      expectedCode: "invalid_series_param",
    },
    {
      name: "truncated panels JSON in pair desk",
      raw: {
        v: 2,
        desk: "pair",
        panels: '[{"id":"p1","series":[{"metric":"shipment.count"',
      },
      expectedCode: "malformed_panels_json",
    },
    {
      name: "empty panels param",
      raw: { v: 2, desk: "focus", panels: "" },
      expectedCode: "malformed_panels_json",
    },
    {
      name: "schema-invalid panels payload",
      raw: {
        v: 2,
        desk: "pair",
        panels: JSON.stringify([{ id: "p1", series: "not-an-array" }]),
      },
      expectedCode: "invalid_panels_param",
    },
    {
      name: "empty panels array payload",
      raw: { v: 2, desk: "focus", panels: "[]" },
      expectedCode: "invalid_panels_param",
    },
    {
      name: "non-string raw panels from router parser",
      raw: { v: 2, desk: "pair", panels: { bad: true } },
      expectedCode: "invalid_panels_param",
    },
    {
      name: "empty filters param",
      raw: { preset: "shipments-carrier-volume", filters: "" },
      expectedCode: "malformed_filters_json",
    },
    {
      name: "non-string raw filters from router parser",
      raw: { preset: "shipments-carrier-volume", filters: null },
      expectedCode: "invalid_filters_param",
    },
  ])(
    "fails closed for $name across edits, layout resizes, and re-serialization",
    ({ raw, expectedCode }) => {
      const shippingRows = JSON.stringify({
        metric: "shipment.count",
        from: "2026-01-01",
        to: "2026-03-31",
      });
      const validated = exploreSearchSchema.parse({
        ...raw,
        overlays: "outings",
        report: JSON.stringify({
          id: "entertainment_spending",
          spendingDateBasis: "purchase",
        }),
        shippingRows,
      });
      const blocked = parseExploreSearch(validated, PLOT_PRESETS, PLOT_METRICS);

      expect(blocked.panels.length).toBeGreaterThan(0);
      expect(
        blocked.panels.every(
          (p) =>
            p.series.length === 0 &&
            p.formulas === undefined &&
            p.presetId === undefined &&
            p.starterId === undefined,
        ),
      ).toBe(true);
      expect(blocked.overlays).toEqual([]);
      expect(blocked.report).toBeUndefined();
      expect(blocked.shippingRows).toBeUndefined();
      expect(blocked.repairs.map((r) => r.code)).toEqual(
        expect.arrayContaining([expectedCode, "blocked_report"]),
      );

      // Simulate unrelated edits + layout resize + re-serialization
      const editedPair: ExploreDeskState = {
        ...blocked,
        deskLayout: "pair",
        panels: resizeDeskPanels(blocked.panels, "pair", PLOT_PRESETS),
        view: "pivot",
        from: "2026-02-01",
        to: "2026-04-30",
      };
      const pairLink = buildExploreLink(editedPair, PLOT_PRESETS);
      const reparsedPair = parseExploreQueryString(
        pairLink.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(reparsedPair.panels).toHaveLength(2);
      expect(reparsedPair.panels.every((p) => p.series.length === 0)).toBe(
        true,
      );

      const editedFocus: ExploreDeskState = {
        ...reparsedPair,
        deskLayout: "focus",
        panels: resizeDeskPanels(reparsedPair.panels, "focus", PLOT_PRESETS),
        view: "rows",
      };
      const focusLink = buildExploreLink(editedFocus, PLOT_PRESETS);
      const reparsedFocus = parseExploreQueryString(
        focusLink.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(reparsedFocus.panels).toHaveLength(1);
      expect(reparsedFocus.panels[0]!.series).toEqual([]);
    },
  );

  it("preserves legacy valid series arrays and absent-param defaults", () => {
    const absent = parseExploreSearch(
      exploreSearchSchema.parse({}),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(absent.repairs).toEqual([]);
    expect(absent.panels[0]!.series.length).toBeGreaterThan(0);

    // Router-parsed valid series array still succeeds cleanly
    const arrayFromRouter = parseExploreSearch(
      exploreSearchSchema.parse({
        series: [{ metric: "shipment.count", groupBy: "carrier" }],
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(arrayFromRouter.repairs).toEqual([]);
    expect(arrayFromRouter.panels[0]!.series).toEqual([
      { seriesKey: "s0", metric: "shipment.count", groupBy: "carrier" },
    ]);
  });

  it("preserves top-level shippingRows across parsing and serialization in legacy, starter, and multi-panel layouts", () => {
    const shippingRows = JSON.stringify({
      metric: "shipment.order_to_delivery_p50_days",
      from: "2026-01-01",
      to: "2026-03-31",
      carrier: testShortcode("vendor", "carrier"),
    });

    // 1. Legacy v1 preset focus layout
    const legacyState = parseExploreSearch(
      exploreSearchSchema.parse({
        preset: "shipments-carrier-volume",
        from: "2026-01-01",
        to: "2026-03-31",
        shippingRows,
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(legacyState.repairs).toEqual([]);
    expect(legacyState.shippingRows).toBe(shippingRows);
    const legacyBuilt = buildExploreLink(legacyState, PLOT_PRESETS);
    expect(legacyBuilt.search.v).toBeUndefined();
    expect(legacyBuilt.search.preset).toBe("shipments-carrier-volume");
    expect(legacyBuilt.search.shippingRows).toBe(shippingRows);
    expect(
      parseExploreQueryString(
        legacyBuilt.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      ).shippingRows,
    ).toBe(shippingRows);

    // 2. Starter / formula focus layout
    const starter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.id === "shipping-transit-spread",
    )!;
    const starterState: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [panelFromStarter("p1", starter)],
      activePanelId: "p1",
      granularity: starter.granularity,
      compare: starter.compare,
      filters: [],
      view: "chart",
      overlays: [],
      shippingRows,
      repairs: [],
    };
    const starterBuilt = buildExploreLink(starterState, PLOT_PRESETS);
    expect(starterBuilt.search.starter).toBe(starter.id);
    expect(starterBuilt.search.shippingRows).toBe(shippingRows);
    expect(
      parseExploreQueryString(
        starterBuilt.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      ).shippingRows,
    ).toBe(shippingRows);

    // 3. Multi-panel pair & main-2 layouts
    for (const deskLayout of ["pair", "main-2"] as const) {
      const multiState: ExploreDeskState = {
        ...legacyState,
        deskLayout,
        panels: resizeDeskPanels(legacyState.panels, deskLayout, PLOT_PRESETS),
        shippingRows,
      };
      const multiBuilt = buildExploreLink(multiState, PLOT_PRESETS);
      expect(multiBuilt.search.v).toBe(2);
      expect(multiBuilt.search.desk).toBe(deskLayout);
      expect(multiBuilt.search.shippingRows).toBe(shippingRows);
      const multiReparsed = parseExploreQueryString(
        multiBuilt.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(multiReparsed.repairs).toEqual([]);
      expect(multiReparsed.shippingRows).toBe(shippingRows);
    }

    // 4. Router-parsed object shippingRows coerces back to JSON string; absent stays omitted
    const parsedFromObj = parseExploreSearch(
      exploreSearchSchema.parse({
        preset: "shipments-carrier-volume",
        shippingRows: JSON.parse(shippingRows),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(parsedFromObj.shippingRows).toBe(shippingRows);
    expect(
      serializeExploreState(
        { ...legacyState, shippingRows: undefined },
        PLOT_PRESETS,
      ).shippingRows,
    ).toBeUndefined();
  });
});

it("never fills an incomplete linked panel with default spending", () => {
  for (const panel of [
    { id: "p1", title: "Shipping" },
    { id: "p1", presetId: "not-a-preset" },
  ]) {
    const state = parseExploreSearch(
      { v: 2, panels: JSON.stringify([panel]) },
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(state.panels[0]?.series).toEqual([]);
    expect(
      state.repairs.some((item) => item.code === "invalid_panels_param"),
    ).toBe(true);
  }
});

describe("incomplete explicit panels and bounded all-time comparisons", () => {
  it("never fills missing slots of an incomplete explicit panels array across load, switch, and reload while preserving intended layout expansion", () => {
    // Load: ?v=2&desk=pair&panels=[{"id":"p1","series":[{"metric":"shipment.count"}]}]
    const pairLoaded = parseExploreQueryString(
      `v=2&desk=pair&panels=${encodeURIComponent(
        JSON.stringify([{ id: "p1", series: [{ metric: "shipment.count" }] }]),
      )}`,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(pairLoaded.deskLayout).toBe("focus");
    expect(pairLoaded.panels).toHaveLength(1);
    expect(pairLoaded.panels[0]?.series).toEqual([
      { seriesKey: "s0", metric: "shipment.count" },
    ]);
    expect(pairLoaded.repairs.map((r) => r.code)).toContain(
      "invalid_panels_param",
    );

    // Reload: re-serializing and reparsing keeps only shipment.count (no unrelated spending)
    const pairReloaded = parseExploreQueryString(
      buildExploreLink(pairLoaded, PLOT_PRESETS).queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(pairReloaded.deskLayout).toBe("focus");
    expect(pairReloaded.panels).toHaveLength(1);
    expect(pairReloaded.panels[0]?.series).toEqual([
      { seriesKey: "s0", metric: "shipment.count" },
    ]);

    // Main+2 with 1 explicit panel downgrades to focus; with 2 explicit panels downgrades to pair
    const main2Single = parseExploreSearch(
      exploreSearchSchema.parse({
        v: 2,
        desk: "main-2",
        panels: JSON.stringify([
          { id: "p1", series: [{ metric: "shipment.count" }] },
        ]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(main2Single.deskLayout).toBe("focus");
    expect(main2Single.panels).toHaveLength(1);
    expect(main2Single.panels[0]?.series).toEqual([
      { seriesKey: "s0", metric: "shipment.count" },
    ]);
    expect(main2Single.repairs.map((r) => r.code)).toContain(
      "invalid_panels_param",
    );

    const main2Two = parseExploreSearch(
      exploreSearchSchema.parse({
        v: 2,
        desk: "main-2",
        panels: JSON.stringify([
          { id: "p1", series: [{ metric: "shipment.count" }] },
          { id: "p2", series: [{ metric: "shipment.transit_p50_hours" }] },
        ]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(main2Two.deskLayout).toBe("pair");
    expect(main2Two.panels).toHaveLength(2);
    expect(main2Two.panels.map((p) => p.series[0]?.metric)).toEqual([
      "shipment.count",
      "shipment.transit_p50_hours",
    ]);
    expect(main2Two.repairs.map((r) => r.code)).toContain(
      "invalid_panels_param",
    );

    // Switch view on reloaded state and reload again -> still no unrelated spending
    const switchedToRows = parseExploreQueryString(
      buildExploreLink({ ...pairReloaded, view: "rows" }, PLOT_PRESETS)
        .queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(switchedToRows.deskLayout).toBe("focus");
    expect(switchedToRows.view).toBe("rows");
    expect(switchedToRows.panels).toHaveLength(1);
    expect(switchedToRows.panels[0]?.series).toEqual([
      { seriesKey: "s0", metric: "shipment.count" },
    ]);

    // Intended new layout flow 1: expanding from a valid focus panel to pair fills p2
    const expandedToPair: ExploreDeskState = {
      ...pairReloaded,
      deskLayout: "pair",
      panels: resizeDeskPanels(pairReloaded.panels, "pair", PLOT_PRESETS),
    };
    expect(expandedToPair.panels).toHaveLength(2);
    expect(expandedToPair.panels[1]?.series.length).toBeGreaterThan(0);
    const expandedReloaded = parseExploreQueryString(
      buildExploreLink(expandedToPair, PLOT_PRESETS).queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(expandedReloaded.repairs).toEqual([]);
    expect(expandedReloaded.panels).toHaveLength(2);
    expect(expandedReloaded.panels[1]?.series.length).toBeGreaterThan(0);

    // Intended new layout flow 2: ?preset=...&desk=pair without explicit panels expands p2
    const implicitPair = parseExploreSearch(
      exploreSearchSchema.parse({
        preset: "shipments-carrier-volume",
        desk: "pair",
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(implicitPair.repairs).toEqual([]);
    expect(implicitPair.panels).toHaveLength(2);
    expect(implicitPair.panels[1]?.series.length).toBeGreaterThan(0);
  });

  it("preserves bounded activity comparison across focus rows, pivot, and chart switches and reloads", () => {
    const activityFilter = {
      id: "activity",
      l: "Shipment activity",
      d: {
        from: "2025-03-01",
        to: "2025-03-31",
        basis: "shipment_activity" as const,
        label: "March",
      },
    };

    // Load: all-time report bounded by an activity dateSpan filter with previous_period
    const loaded = parseExploreSearch(
      exploreSearchSchema.parse({
        v: 2,
        from: "all",
        panels: JSON.stringify([
          {
            id: "p1",
            compare: "previous_period",
            series: [{ metric: "shipment.count", groupBy: "carrier" }],
          },
        ]),
        filters: JSON.stringify([activityFilter]),
      }),
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(loaded.from).toBe("all");
    expect(loaded.panels[0]?.compare).toBe("previous_period");
    expect(loaded.filters[0]?.dateSpan).toEqual(activityFilter.d);

    // Switch through rows -> pivot -> chart, serializing and reloading each step
    let current = loaded;
    for (const nextView of ["rows", "pivot", "chart"] as const) {
      const built = buildExploreLink(
        { ...current, view: nextView },
        PLOT_PRESETS,
      );
      expect(built.search.from).toBe("all");
      expect(built.search.compare).toBe("previous_period");
      expect(built.search.view).toBe(
        nextView === "chart" ? undefined : nextView,
      );

      const reloaded = parseExploreQueryString(
        built.queryString,
        PLOT_PRESETS,
        PLOT_METRICS,
      );
      expect(reloaded.repairs).toEqual([]);
      expect(reloaded.from).toBe("all");
      expect(reloaded.view).toBe(nextView);
      expect(reloaded.compare).toBe("previous_period");
      expect(reloaded.filters[0]?.dateSpan).toEqual(activityFilter.d);
      current = reloaded;
    }

    // Starter-backed focus link also preserves bounded activity comparison across views
    const starter = SHIPPED_PLOT_STARTERS.find(
      (s) => s.id === "shipping-carrier-volume",
    )!;
    const starterBounded: ExploreDeskState = {
      version: 2,
      deskLayout: "focus",
      panels: [panelFromStarter("p1", starter)],
      activePanelId: "p1",
      from: "all",
      granularity: starter.granularity,
      compare: "previous_period",
      filters: [
        {
          id: activityFilter.id,
          label: activityFilter.l,
          dateSpan: activityFilter.d,
        },
      ],
      view: "rows",
      overlays: [],
      repairs: [],
    };
    const starterBuilt = buildExploreLink(starterBounded, PLOT_PRESETS);
    expect(starterBuilt.search.compare).toBe("previous_period");
    expect(starterBuilt.search.view).toBe("rows");
    const starterReloaded = parseExploreQueryString(
      starterBuilt.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(starterReloaded.compare).toBe("previous_period");
    expect(starterReloaded.view).toBe("rows");
    const starterResolution = evaluatePanelFilters(
      starterReloaded.panels[0]!,
      starterReloaded.filters,
      "2016-01-01",
      "2026-12-31",
      METRIC_BY_ID,
    );
    expect(starterResolution.appliedFilters).toHaveLength(1);
    expect(starterResolution.effectiveDateFrom).toBe(activityFilter.d.from);
    expect(starterResolution.effectiveDateTo).toBe(activityFilter.d.to);

    // Removing the bounding dateSpan filter restores unbounded all-time compare=none
    const unboundedBuilt = buildExploreLink(
      { ...current, filters: [] },
      PLOT_PRESETS,
    );
    expect(unboundedBuilt.search.compare).toBeUndefined();
    const unboundedReloaded = parseExploreQueryString(
      unboundedBuilt.queryString,
      PLOT_PRESETS,
      PLOT_METRICS,
    );
    expect(unboundedReloaded.compare).toBe("none");
  });
});

describe("metricDateBasis catalog-driven resolution", () => {
  it("reads timeBasis.basis from descriptor data instead of metric ID prefixes", () => {
    expect(metricDateBasis("expense.spending_net")).toBe("expense");
    expect(metricDateBasis("shipment.count")).toBe("shipment_activity");
    expect(metricDateBasis("shipment.order_to_delivery_p50_days")).toBe(
      "shipment_delivery",
    );
    expect(metricDateBasis("health.sleep_duration")).toBe("health_day");
    expect(metricDateBasis("coaching.intake")).toBe("coaching_day");
    expect(metricDateBasis("ai.charged_cost")).toBe("ai_usage");
    expect(metricDateBasis("meal.count")).toBe("entity_record");

    // Explicit descriptor timeBasis wins even when the ID has a different prefix.
    const customDesc: PlotMetricDescriptor = {
      ...METRIC_BY_ID.get("shipment.count")!,
      timeBasis: {
        basis: "entity_record",
        label: "Record date",
        field: "activityDate",
      },
    };
    expect(metricDateBasis(customDesc)).toBe("entity_record");

    // Legacy descriptor without timeBasis derives from source metadata rather than ID prefix.
    const legacyDesc: PlotMetricDescriptor = {
      ...METRIC_BY_ID.get("expense.spending_net")!,
      timeBasis: undefined,
    };
    expect(metricDateBasis(legacyDesc)).toBe("expense");
  });
});

it("repairs duplicate filter IDs without losing either filter", () => {
  const filters = [
    { id: "f0", k: "costType", v: "materials", l: "Materials" },
    { id: "f0", k: "costType", v: "services", l: "Services" },
    { id: "filter-1", k: "costType", v: "tools", l: "Tools" },
  ];
  const state = parseExploreSearch(
    { filters: JSON.stringify(filters) },
    PLOT_PRESETS,
    PLOT_METRICS,
  );
  expect(state.filters.map((filter) => filter.label)).toEqual(
    filters.map((filter) => filter.l),
  );
  expect(new Set(state.filters.map((filter) => filter.id)).size).toBe(3);
  expect(state.filters[2]?.id).toBe("filter-1");
  expect(
    parseExploreSearch(
      serializeExploreState(state, PLOT_PRESETS),
      PLOT_PRESETS,
      PLOT_METRICS,
    ).filters,
  ).toEqual(state.filters);
});

it("guards the report filter limit and serialized field lengths before navigation", () => {
  const filter = {
    id: "new",
    filterKey: "costType",
    value: "materials",
    label: "Materials",
  } as const;
  const existing = Array.from({ length: 12 }, (_, i) => ({
    ...filter,
    id: `filter-${i}`,
  }));
  expect(validateReportFilterAddition(filter, existing.slice(1))).toBeNull();
  expect(validateReportFilterAddition(filter, existing)).toMatch(/up to 12/);
  expect(
    validateReportFilterAddition({ ...filter, label: "x".repeat(121) }, []),
  ).toMatch(/cannot be saved/);
});
