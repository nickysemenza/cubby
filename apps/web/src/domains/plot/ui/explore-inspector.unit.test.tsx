import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import type {
  PlotBucket,
  PlotMetricDescriptor,
  PlotMetricId,
  PlotQueryOutput,
  PlotShipmentRowsInput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  ExploreInspector,
  resolveHighlightSampleText,
  resolveInspectorCrossPanelMatches,
  resolveRequestExclusions,
} from "./explore-inspector";
import {
  buildHighlightFromTarget,
  type ExploreHighlight,
  type ExplorePanelState,
} from "./explore-state";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

function bucket(
  key: string,
  label: string,
  start: string,
  end: string,
): PlotBucket {
  return { key, label, start, end, isPartial: false };
}

function makePanel(
  id: string,
  metric: PlotMetricId,
  overrides: Partial<ExplorePanelState> = {},
): ExplorePanelState {
  return {
    id,
    series: [{ metric }],
    layout: "auto",
    trendline: "none",
    scaleMode: "auto",
    gapMode: "open",
    ...overrides,
  };
}

function makeMetricDescriptor(
  id: PlotMetricId,
  label: string,
  overrides: Partial<PlotMetricDescriptor> = {},
): PlotMetricDescriptor {
  return {
    ...PLOT_METRIC_BY_ID.get(id)!,
    label,
    countNoun: ["delivery", "deliveries"],
    ...overrides,
  };
}

describe("resolveHighlightSampleText", () => {
  it("uses indexed per-bucket sampleCounts when a bucket is highlighted instead of whole-window counts", () => {
    const timingSeries = makeSeries({
      id: "timing:all",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      countNoun: ["delivery", "deliveries"],
      values: [3.2, 4.5, 2.8],
      total: 3.5,
      count: 42,
      drill: null,
      meta: {
        sampleCount: 42,
        sampleCounts: [18, 1, 23],
        eligibleCounts: [20, 3, 25],
      },
    });

    expect(
      resolveHighlightSampleText({ series: timingSeries, bucketIndex: 1 }),
    ).toBe("1 delivery of 3");
    expect(
      resolveHighlightSampleText({ series: timingSeries, bucketIndex: 0 }),
    ).toBe("18 deliveries of 20");
    expect(
      resolveHighlightSampleText({ series: timingSeries, bucketIndex: null }),
    ).toBe("42 deliveries");
  });

  it("never synthesizes per-bucket sample counts from whole-window totals when sampleCounts is absent", () => {
    const timingSeries = makeSeries({
      id: "timing:no-per-bucket",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      countNoun: ["delivery", "deliveries"],
      values: [3.2, 4.5, 2.8],
      total: 3.5,
      count: 42,
      drill: null,
      meta: { sampleCount: 42 },
    });

    expect(
      resolveHighlightSampleText({ series: timingSeries, bucketIndex: 1 }),
    ).toBeNull();
    expect(
      resolveHighlightSampleText({ series: timingSeries, bucketIndex: null }),
    ).toBe("42 deliveries");
  });
});

describe("resolveInspectorCrossPanelMatches", () => {
  const metricById = new Map<PlotMetricId, PlotMetricDescriptor>([
    [
      "shipment.count",
      makeMetricDescriptor("shipment.count", "Shipments", {
        unit: "count",
        defaultAggregation: "sum",
        additive: true,
        countNoun: ["shipment", "shipments"],
      }),
    ],
    [
      "shipment.order_to_delivery_p50_days",
      makeMetricDescriptor(
        "shipment.order_to_delivery_p50_days",
        "Order to delivery",
      ),
    ],
    [
      "expense.spending_net",
      makeMetricDescriptor("expense.spending_net", "Net spend", {
        domain: "finance",
        unit: "currency_cents",
        defaultAggregation: "sum",
        additive: true,
        supportedGroupBys: ["spendingCategory"],
        countNoun: ["expense", "expenses"],
      }),
    ],
    [
      "expense.spending_gross",
      makeMetricDescriptor("expense.spending_gross", "Gross spend", {
        domain: "finance",
        unit: "currency_cents",
        defaultAggregation: "sum",
        additive: true,
        supportedGroupBys: ["spendingCategory"],
        countNoun: ["expense", "expenses"],
      }),
    ],
  ]);

  it("does not cross-match activity and delivery cohorts by bucket alone", () => {
    const activitySeries = makeSeries({
      id: "ship:cnt",
      metric: "shipment.count",
      label: "Shipments",
      unit: "count",
      values: [4, 7, 5],
      total: 16,
    });
    const deliverySeries = makeSeries({
      id: "ship:del",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      values: [3.1, 4.8, 2.9],
      total: 3.6,
      drill: null,
    });
    const p1 = makePanel("p1", "shipment.count");
    const p2 = makePanel("p2", "shipment.order_to_delivery_p50_days");
    const d1 = makePlotData([activitySeries]);
    const d2 = makePlotData([deliverySeries]);

    const matches = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        series: activitySeries,
        label: "Shipments",
        bucketIndex: 1,
        bucket: d1.buckets[1],
        value: 7,
        dateBasis: "shipment_activity",
      },
      panels: [p1, p2],
      dataByPanelId: new Map<string, PlotQueryOutput>([
        ["p1", d1],
        ["p2", d2],
      ]),
      presets: [],
      metricById,
    });

    expect(matches).toEqual([]);
  });

  it("matches shared carrier across activity and delivery cohorts using window total rather than activity bucket", () => {
    const activityCarrierA = makeSeries({
      id: "cnt:a",
      metric: "shipment.count",
      label: "Carrier A",
      unit: "count",
      breakdownKey: "CAR-A",
      breakdownLabel: "Carrier A",
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [2, 9, 3],
      total: 14,
    });
    const deliveryCarrierA = makeSeries({
      id: "del:a",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier A",
      unit: "days",
      aggregation: "p50",
      additive: false,
      breakdownKey: "CAR-A",
      breakdownLabel: "Carrier A",
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [2.0, 9.5, 3.0],
      total: 3.4,
      drill: null,
    });
    const deliveryCarrierB = makeSeries({
      id: "del:b",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier B",
      unit: "days",
      aggregation: "p50",
      additive: false,
      breakdownKey: "CAR-B",
      breakdownLabel: "Carrier B",
      path: [{ dimension: "carrier", key: "CAR-B", label: "Carrier B" }],
      values: [5.0, 6.0, 5.5],
      total: 5.5,
      drill: null,
    });

    const p1 = makePanel("p1", "shipment.count");
    const p2 = makePanel("p2", "shipment.order_to_delivery_p50_days");
    const d1 = makePlotData([activityCarrierA]);
    const d2 = makePlotData([deliveryCarrierB, deliveryCarrierA]);

    const matches = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        dimension: "carrier",
        key: "CAR-A",
        series: activityCarrierA,
        label: "Carrier A",
        bucketIndex: 1,
        bucket: d1.buckets[1],
        value: 9,
        dateBasis: "shipment_activity",
      },
      panels: [p1, p2],
      dataByPanelId: new Map<string, PlotQueryOutput>([
        ["p1", d1],
        ["p2", d2],
      ]),
      presets: [],
      metricById,
    });

    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      panelId: "p2",
      seriesLabel: "Carrier A",
      valueText: "3.4 days",
    });
  });

  it("rejects day-vs-week bucket key collisions, Other cross-matching, and first-series fallback", () => {
    const dayBuckets = [
      bucket("2030-01-07", "Jan 7", "2030-01-07", "2030-01-07"),
    ];
    const weekBuckets = [
      bucket("2030-01-07", "Jan 7–13", "2030-01-07", "2030-01-13"),
    ];

    const foodNet = makeSeries({
      id: "net:food",
      metric: "expense.spending_net",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [12000],
      total: 12000,
    });
    const otherNet = makeSeries({
      id: "net:other",
      metric: "expense.spending_net",
      label: "Other",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
      values: [5000],
      total: 5000,
      drill: null,
    });
    const rentGross = makeSeries({
      id: "gross:rent",
      metric: "expense.spending_gross",
      label: "Rent",
      breakdownKey: "CAT-RENT",
      breakdownLabel: "Rent",
      path: [{ dimension: "spendingCategory", key: "CAT-RENT", label: "Rent" }],
      values: [90000],
      total: 90000,
    });
    const otherGross = makeSeries({
      id: "gross:other",
      metric: "expense.spending_gross",
      label: "Other",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
      values: [8000],
      total: 8000,
      drill: null,
    });

    const p1 = makePanel("p1", "expense.spending_net");
    const p2 = makePanel("p2", "expense.spending_gross");
    const d1: PlotQueryOutput = {
      ...makePlotData([foodNet, otherNet]),
      buckets: dayBuckets,
    };
    const d2: PlotQueryOutput = {
      ...makePlotData([rentGross, otherGross]),
      buckets: weekBuckets,
    };

    // Missing category in p2 must not fall back to rentGross (series[0]).
    const missingCatMatches = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        dimension: "spendingCategory",
        key: "CAT-FOOD",
        series: foodNet,
        label: "Food",
        bucketIndex: 0,
        bucket: dayBuckets[0],
        value: 12000,
        dateBasis: "expense",
      },
      panels: [p1, p2],
      dataByPanelId: new Map([
        ["p1", d1],
        ["p2", d2],
      ]),
      presets: [],
      metricById,
    });
    expect(missingCatMatches).toEqual([]);

    // Other must never match Other across panels.
    const otherMatches = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        dimension: "spendingCategory",
        key: "__other__",
        series: otherNet,
        label: "Other",
        bucketIndex: 0,
        bucket: dayBuckets[0],
        value: 5000,
        dateBasis: "expense",
      },
      panels: [p1, p2],
      dataByPanelId: new Map([
        ["p1", d1],
        ["p2", d2],
      ]),
      presets: [],
      metricById,
    });
    expect(otherMatches).toEqual([]);

    // Same key "2030-01-07" with day vs week span must not match by bucket.
    const ungroupedNet = makeSeries({
      id: "net:total",
      metric: "expense.spending_net",
      label: "Net spend",
      values: [17000],
      total: 17000,
    });
    const ungroupedGross = makeSeries({
      id: "gross:total",
      metric: "expense.spending_gross",
      label: "Gross spend",
      values: [98000],
      total: 98000,
    });
    const spanMismatch = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        series: ungroupedNet,
        label: "Net spend",
        bucketIndex: 0,
        bucket: dayBuckets[0],
        value: 17000,
        dateBasis: "expense",
      },
      panels: [p1, p2],
      dataByPanelId: new Map([
        ["p1", { ...makePlotData([ungroupedNet]), buckets: dayBuckets }],
        ["p2", { ...makePlotData([ungroupedGross]), buckets: weekBuckets }],
      ]),
      presets: [],
      metricById,
    });
    expect(spanMismatch).toEqual([]);
  });

  it("never sums overlapping additive populations from distinct requests, while preserving disjoint slice sums", () => {
    const sourceFood = makeSeries({
      id: "src:food",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [10000, 12000, 8000],
      total: 30000,
    });
    // Panel 2 has two overlapping requests (net + gross spend) both matching Food.
    const overlapNet = makeSeries({
      id: "s0:food",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net · Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [10000, 12000, 8000],
      total: 30000,
    });
    const overlapGross = makeSeries({
      id: "s1:food",
      requestId: "s1",
      metric: "expense.spending_gross",
      label: "Gross · Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [11000, 13000, 8000],
      total: 32000,
    });
    // Panel 3 has one single additive request split into two disjoint vendor slices under Food.
    const disjointA = makeSeries({
      id: "s0:food:v1",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Food · Vendor One",
      breakdownKey: "CAT-FOOD|VND-1",
      breakdownLabel: "Vendor One",
      path: [
        { dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" },
        { dimension: "vendor", key: "VND-1", label: "Vendor One" },
      ],
      values: [4000, 5000, 3000],
      total: 12000,
    });
    const disjointB = makeSeries({
      id: "s0:food:v2",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Food · Vendor Two",
      breakdownKey: "CAT-FOOD|VND-2",
      breakdownLabel: "Vendor Two",
      path: [
        { dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" },
        { dimension: "vendor", key: "VND-2", label: "Vendor Two" },
      ],
      values: [6000, 7000, 5000],
      total: 18000,
    });

    const p1 = makePanel("p1", "expense.spending_net");
    const p2 = makePanel("p2", "expense.spending_net", {
      series: [
        {
          seriesKey: "s0",
          metric: "expense.spending_net",
          groupBy: "spendingCategory",
        },
        {
          seriesKey: "s1",
          metric: "expense.spending_gross",
          groupBy: "spendingCategory",
        },
      ],
    });
    const p3 = makePanel("p3", "expense.spending_net", {
      series: [
        {
          seriesKey: "s0",
          metric: "expense.spending_net",
          dimensions: ["spendingCategory", "vendor"],
        },
      ],
    });

    const matches = resolveInspectorCrossPanelMatches({
      highlight: {
        sourcePanelId: "p1",
        dimension: "spendingCategory",
        key: "CAT-FOOD",
        series: sourceFood,
        label: "Food",
        bucketIndex: null,
        bucket: null,
        value: 30000,
        dateBasis: "expense",
      },
      panels: [p1, p2, p3],
      dataByPanelId: new Map<string, PlotQueryOutput>([
        ["p1", makePlotData([sourceFood])],
        ["p2", makePlotData([overlapNet, overlapGross])],
        ["p3", makePlotData([disjointA, disjointB])],
      ]),
      presets: [],
      metricById,
    });

    const p2Match = matches.find((m) => m.panelId === "p2");
    const p3Match = matches.find((m) => m.panelId === "p3");
    // Overlapping net + gross requests must NEVER be summed ($620); show count instead.
    expect(p2Match?.valueText).toBe("2 matching series");
    // Disjoint slices within a single additive request may be summed ($120 + $180 = $300).
    expect(p3Match?.valueText).toBe("$300");
  });

  it("matches ungrouped cross-panel requests only when effective scopes are proven equivalent", () => {
    const srcSeries = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net spend (Vendor One)",
      breakdownKey: null,
      breakdownLabel: null,
      values: [5000, 6000, 7000],
      total: 18000,
    });
    const sameScopeSeries = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net spend (Vendor One)",
      breakdownKey: null,
      breakdownLabel: null,
      values: [5000, 6000, 7000],
      total: 18000,
    });
    const diffScopeSeries = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net spend (Vendor Two)",
      breakdownKey: null,
      breakdownLabel: null,
      values: [9000, 9000, 9000],
      total: 27000,
    });

    const p1 = makePanel("p1", "expense.spending_net", {
      series: [
        {
          seriesKey: "s0",
          metric: "expense.spending_net",
          filters: { vendor: "VND-1" as never },
        },
      ],
    });
    const p2 = makePanel("p2", "expense.spending_net", {
      series: [
        {
          seriesKey: "s0",
          metric: "expense.spending_net",
          filters: { vendor: "VND-1" as never },
        },
      ],
    });
    const p3 = makePanel("p3", "expense.spending_net", {
      series: [
        {
          seriesKey: "s0",
          metric: "expense.spending_net",
          filters: { vendor: "VND-2" as never },
        },
      ],
    });

    const highlight = buildHighlightFromTarget(
      "p1",
      p1,
      {
        series: srcSeries,
        bucket: null,
        bucketIndex: null,
        value: 18000,
      },
      metricById,
      { effectiveSeries: p1.series },
    );

    const matches = resolveInspectorCrossPanelMatches({
      highlight,
      panels: [p1, p2, p3],
      dataByPanelId: new Map<string, PlotQueryOutput>([
        ["p1", makePlotData([srcSeries])],
        ["p2", makePlotData([sameScopeSeries])],
        ["p3", makePlotData([diffScopeSeries])],
      ]),
      presets: [],
      metricById,
      filters: [],
      dateFrom: "2030-01-01",
      dateTo: "2030-03-31",
    });

    expect(matches.map((m) => m.panelId)).toEqual(["p2"]);
    expect(matches[0]?.valueText).toBe("$180");
  });
});

describe("resolveRequestExclusions", () => {
  it("resolves exclusions strictly by requestId and prefers rollup when present", () => {
    const req0Series = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "shipment.order_to_delivery_p50_days",
      meta: { exclusions: [{ reason: "missing_order_date", count: 2 }] },
    });
    const req1Rollup = makeSeries({
      id: "s1:rollup",
      requestId: "s1",
      role: "rollup",
      metric: "shipment.order_to_delivery_p50_days",
      meta: { exclusions: [{ reason: "missing_delivery_date", count: 7 }] },
    });
    const req1Slice = makeSeries({
      id: "s1:car-a",
      requestId: "s1",
      metric: "shipment.order_to_delivery_p50_days",
      meta: { exclusions: [{ reason: "missing_delivery_date", count: 3 }] },
    });

    const allSeries = [req0Series, req1Slice, req1Rollup];
    expect(resolveRequestExclusions(allSeries, "s0")).toEqual([
      { reason: "missing_order_date", count: 2 },
    ]);
    expect(resolveRequestExclusions(allSeries, "s1")).toEqual([
      { reason: "missing_delivery_date", count: 7 },
    ]);
    expect(resolveRequestExclusions(allSeries, "s2")).toEqual([]);
  });
});

describe("ExploreInspector UI", () => {
  it("expands a row's records in place without changing its total, one row at a time", async () => {
    const carriers = ["VND-AAA", "VND-BBB"].map((seed, index) => {
      const key = testShortcode("vendor", seed);
      return makeSeries({
        id: `s0:${key}`,
        requestId: "s0",
        metric: "shipment.order_to_delivery_p50_days",
        label: `Carrier ${index + 1}`,
        unit: "days",
        aggregation: "p50",
        additive: false,
        breakdownKey: key,
        breakdownLabel: `Carrier ${index + 1}`,
        path: [{ dimension: "carrier", key, label: `Carrier ${index + 1}` }],
        total: 3 + index,
        drill: null,
      });
    });
    const panel = makePanel("p1", "shipment.order_to_delivery_p50_days", {
      series: [
        {
          seriesKey: "s0",
          metric: "shipment.order_to_delivery_p50_days",
          groupBy: "carrier",
        },
      ],
    });
    const plotData = makePlotData(carriers);
    const requests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    const restoreDispatch = overrideOperationDispatch(
      async (operationId, input) => {
        if (operationId !== "plot.shipmentRows")
          throw new Error(`Unexpected operation: ${operationId}`);
        const typed = input as PlotShipmentRowsInput;
        requests.push(typed);
        return {
          ok: true,
          data: {
            basis: typed.basis,
            unit: "days",
            dateFrom: typed.dateFrom,
            dateTo: typed.dateTo,
            totalCohort: 0,
            eligibleCount: 0,
            excludedCount: 0,
            legacyTimeBasisCount: 0,
            p50: null,
            p90: null,
            exclusions: [],
            filteredTotal: 0,
            page: typed.page,
            pageSize: typed.pageSize,
            rows: [],
          },
        };
      },
    );
    const onWindowKeyDown = vi.fn();
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      const Wrapper = harness.wrapper;
      render(
        <Wrapper>
          <ExploreInspector
            view="rows"
            onViewChange={vi.fn()}
            panels={[panel]}
            activePanel={panel}
            dataByPanelId={new Map([["p1", plotData]])}
            dateFrom={plotData.dateFrom}
            dateTo={plotData.dateTo}
            granularity="month"
            presets={[]}
            metricById={PLOT_METRIC_BY_ID}
            highlight={null}
            filterPreview={{
              filter: null,
              matchingPanelIds: [],
              unaffectedPanelIds: [],
              reason: "",
            }}
            filters={[]}
            onApplyHighlightFilter={vi.fn()}
            onClearHighlight={vi.fn()}
            onInspectHighlight={vi.fn()}
            onSelectSeriesRow={vi.fn()}
          />
        </Wrapper>,
      );
      const toggles = await screen.findAllByRole("button", {
        name: "Inspect",
      });
      const rowText = () =>
        toggles.map((toggle) => toggle.closest("li > div")!.textContent);
      const before = rowText();

      fireEvent.click(toggles[0]!);
      const firstRow = toggles[0]!.closest("li")!;
      expect(toggles[0]!.getAttribute("aria-expanded")).toBe("true");
      expect(
        within(firstRow).getByRole("region", { name: "Selected slice" }),
      ).toBeTruthy();
      await waitFor(() =>
        expect(requests).toEqual([
          expect.objectContaining({
            carrier: carriers[0]!.breakdownKey,
            dateFrom: plotData.dateFrom,
            dateTo: plotData.dateTo,
          }),
        ]),
      );
      expect(rowText()).toEqual(before);

      fireEvent.click(toggles[1]!);
      expect(
        screen.getAllByRole("region", { name: "Selected slice" }),
      ).toHaveLength(1);
      expect(toggles[0]!.getAttribute("aria-expanded")).toBe("false");

      // Escape closes the records and stays out of the desk's own shortcuts.
      fireEvent.keyDown(
        screen.getByRole("region", { name: "Selected slice" }),
        { key: "Escape" },
      );
      expect(
        screen.queryByRole("region", { name: "Selected slice" }),
      ).toBeNull();
      expect(document.activeElement).toBe(toggles[1]);
      expect(onWindowKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
      restoreDispatch();
      harness.dispose();
    }
  });

  it("renders indexed per-bucket sample count and enables Inspect for timing and Other series", () => {
    const timingSeries = makeSeries({
      id: "timing:carrier-a",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier A",
      unit: "days",
      aggregation: "p50",
      additive: false,
      countNoun: ["delivery", "deliveries"],
      breakdownKey: "CAR-A",
      breakdownLabel: "Carrier A",
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [3.0, 4.2, 2.9],
      total: 3.4,
      count: 42,
      drill: null,
      meta: {
        sampleCount: 42,
        sampleCounts: [19, 1, 22],
      },
    });
    const otherExpense = makeSeries({
      id: "exp:other",
      metric: "expense.spending_net",
      label: "Other",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
      values: [1000, 2000, 3000],
      total: 6000,
      drill: null,
    });
    const healthSeries = makeSeries({
      id: "health:sleep",
      metric: "health.sleep_duration",
      label: "Sleep",
      unit: "hours",
      aggregation: "avg",
      additive: false,
      values: [7.5, 7.2, 8.0],
      total: 7.6,
      drill: null,
    });

    const plotData = makePlotData([timingSeries, otherExpense, healthSeries]);
    const panel = makePanel("p1", "shipment.order_to_delivery_p50_days");
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      dimension: "carrier",
      key: "CAR-A",
      series: timingSeries,
      label: "Carrier A",
      bucketIndex: 1,
      bucket: plotData.buckets[1],
      value: 4.2,
      dateBasis: "shipment_delivery",
    };

    render(
      <ExploreInspector
        view="rows"
        onViewChange={vi.fn()}
        panels={[panel]}
        activePanel={panel}
        dataByPanelId={new Map([["p1", plotData]])}
        dateFrom="2030-01-01"
        dateTo="2030-03-31"
        granularity="month"
        presets={[]}
        metricById={
          new Map([
            [
              "shipment.order_to_delivery_p50_days",
              makeMetricDescriptor(
                "shipment.order_to_delivery_p50_days",
                "Order to delivery",
              ),
            ],
          ])
        }
        highlight={highlight}
        filterPreview={{
          filter: null,
          matchingPanelIds: [],
          unaffectedPanelIds: [],
          reason: "Single panel",
        }}
        filters={[]}
        onApplyHighlightFilter={vi.fn()}
        onClearHighlight={vi.fn()}
        onInspectHighlight={vi.fn()}
        onSelectSeriesRow={vi.fn()}
      />,
    );

    // Highlight bar shows bucket sample count (1 delivery), NOT whole-window 42 deliveries.
    expect(screen.getByText("1 delivery")).toBeTruthy();
    expect(screen.queryByText("42 deliveries")).toBeNull();

    // Highlight bar shows Inspect records for timing series even though drill is null.
    expect(
      screen.getByRole("button", { name: /Inspect records/i }),
    ).toBeTruthy();

    // Rows ledger shows Inspect for timing, Other expense, and authorized health evidence.
    const rowInspectButtons = screen.getAllByRole("button", {
      name: /^Inspect$/,
    });
    expect(rowInspectButtons).toHaveLength(3);
  });

  it("displays partial and conflicting series details in the filter preview before application", () => {
    const netSeries = makeSeries({
      id: "s0:CAT-FOOD",
      metric: "expense.spending_net",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [5000, 6000, 7000],
      total: 18000,
    });
    const plotData = makePlotData([netSeries]);
    const panel = makePanel("p1", "expense.spending_net", {
      series: [
        { seriesKey: "s0", metric: "expense.spending_net" },
        { seriesKey: "s1", metric: "health.sleep_duration" },
        {
          seriesKey: "s2",
          metric: "expense.spending_gross",
          filters: { spendingCategory: "CAT-RENT" as never },
        },
      ],
    });
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      dimension: "spendingCategory",
      key: "CAT-FOOD",
      series: netSeries,
      label: "Food",
      bucketIndex: null,
      bucket: null,
      value: 18000,
      dateBasis: "expense",
    };

    render(
      <ExploreInspector
        view="chart"
        onViewChange={vi.fn()}
        panels={[panel]}
        activePanel={panel}
        dataByPanelId={new Map([["p1", plotData]])}
        dateFrom="2030-01-01"
        dateTo="2030-03-31"
        granularity="month"
        presets={[]}
        metricById={
          new Map([
            [
              "expense.spending_net",
              makeMetricDescriptor("expense.spending_net", "Net spend", {
                shortLabel: "Net spend",
              }),
            ],
            [
              "health.sleep_duration",
              makeMetricDescriptor("health.sleep_duration", "Sleep", {
                shortLabel: "Sleep",
              }),
            ],
            [
              "expense.spending_gross",
              makeMetricDescriptor("expense.spending_gross", "Gross spend", {
                shortLabel: "Gross spend",
              }),
            ],
          ])
        }
        highlight={highlight}
        filterPreview={{
          filter: {
            id: "spendingCategory:CAT-FOOD",
            filterKey: "spendingCategory",
            value: "CAT-FOOD",
            label: "Category: Food",
          },
          matchingPanelIds: ["p1"],
          partialPanelIds: ["p1"],
          conflictingPanelIds: ["p1"],
          unaffectedPanelIds: [],
          panelPreviews: [
            {
              panelId: "p1",
              status: "partial",
              appliedSeriesKeys: ["s0"],
              unaffectedSeriesKeys: ["s1"],
              conflictingSeriesKeys: ["s2"],
              conflictReasons: [
                'Cannot apply "Category: Food" to Gross spend because it conflicts with existing spendingCategory scope.',
              ],
            },
          ],
        }}
        filters={[]}
        onApplyHighlightFilter={vi.fn()}
        onClearHighlight={vi.fn()}
        onInspectHighlight={vi.fn()}
        onSelectSeriesRow={vi.fn()}
      />,
    );

    const filterBtn = screen.getByRole("button", { name: /Filter report/i });
    expect((filterBtn as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/1 partial; 1 conflicting/i)).toBeTruthy();
    expect(
      screen.getByText(/conflicts with existing spendingCategory scope/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/Partial — unaffected series: Sleep/i),
    ).toBeTruthy();
  });

  it("disables Filter report when candidate conflicts on every panel", () => {
    const netSeries = makeSeries({
      id: "s0:all",
      metric: "expense.spending_net",
      label: "Net spend",
      values: [5000, 6000, 7000],
      total: 18000,
    });
    const plotData = makePlotData([netSeries]);
    const panel = makePanel("p1", "expense.spending_net");
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      series: netSeries,
      label: "Apr 2030",
      bucketIndex: 0,
      bucket: bucket("2030-04", "Apr 2030", "2030-04-01", "2030-04-30"),
      value: 5000,
      dateBasis: "expense",
    };

    render(
      <ExploreInspector
        view="chart"
        onViewChange={vi.fn()}
        panels={[panel]}
        activePanel={panel}
        dataByPanelId={new Map([["p1", plotData]])}
        dateFrom="2030-01-01"
        dateTo="2030-03-31"
        granularity="month"
        presets={[]}
        metricById={
          new Map([
            [
              "expense.spending_net",
              makeMetricDescriptor("expense.spending_net", "Net spend"),
            ],
          ])
        }
        highlight={highlight}
        filterPreview={{
          filter: {
            id: "date:expense:2030-04-01..2030-04-30",
            label: "Apr 2030 (Expense date)",
            dateSpan: {
              from: "2030-04-01",
              to: "2030-04-30",
              basis: "expense",
              label: "Apr 2030",
            },
          },
          matchingPanelIds: [],
          partialPanelIds: [],
          conflictingPanelIds: ["p1"],
          unaffectedPanelIds: [],
          panelPreviews: [
            {
              panelId: "p1",
              status: "conflict",
              appliedSeriesKeys: [],
              unaffectedSeriesKeys: [],
              conflictingSeriesKeys: ["s0"],
              conflictReasons: [
                'Date filter "Apr 2030 (Expense date)" does not overlap the active date range (2030-01-01 to 2030-03-31).',
              ],
            },
          ],
        }}
        filters={[]}
        onApplyHighlightFilter={vi.fn()}
        onClearHighlight={vi.fn()}
        onInspectHighlight={vi.fn()}
        onSelectSeriesRow={vi.fn()}
      />,
    );

    const filterBtn = screen.getByRole("button", { name: /Filter report/i });
    expect((filterBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/0 of 1 panel will filter/i)).toBeTruthy();
    expect(
      screen.getByText(/does not overlap the active date range/i),
    ).toBeTruthy();
  });

  it("highlights only the selected ungrouped row and resolves How calculated exclusions by requestId", () => {
    const seriesA = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery (Carrier A)",
      unit: "days",
      aggregation: "p50",
      additive: false,
      breakdownKey: null,
      breakdownLabel: null,
      values: [3.1, 3.4, 3.2],
      total: 3.2,
      meta: {
        exclusions: [{ reason: "missing_order_date", count: 2 }],
      },
    });
    const seriesB = makeSeries({
      id: "s1:all",
      requestId: "s1",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery (Carrier B)",
      unit: "days",
      aggregation: "p50",
      additive: false,
      breakdownKey: null,
      breakdownLabel: null,
      values: [5.0, 5.2, 5.1],
      total: 5.1,
      meta: {
        exclusions: [{ reason: "missing_delivery_date", count: 9 }],
      },
    });
    const plotData = makePlotData([seriesA, seriesB]);
    const panel = makePanel("p1", "shipment.order_to_delivery_p50_days", {
      series: [
        {
          seriesKey: "s0",
          metric: "shipment.order_to_delivery_p50_days",
          filters: { carrier: "CAR-A" as never },
        },
        {
          seriesKey: "s1",
          metric: "shipment.order_to_delivery_p50_days",
          filters: { carrier: "CAR-B" as never },
        },
      ],
    });
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      sourceRequestId: "s0",
      sourceScope: {
        requestId: "s0",
        metric: "shipment.order_to_delivery_p50_days",
        filters: { carrier: "CAR-A" as never },
      },
      series: seriesA,
      label: "Order to delivery (Carrier A)",
      bucketIndex: null,
      bucket: null,
      value: 3.2,
      dateBasis: "shipment_delivery",
    };

    const { container } = render(
      <ExploreInspector
        view="rows"
        onViewChange={vi.fn()}
        panels={[panel]}
        activePanel={panel}
        dataByPanelId={new Map([["p1", plotData]])}
        dateFrom="2030-01-01"
        dateTo="2030-03-31"
        granularity="month"
        presets={[]}
        metricById={
          new Map([
            [
              "shipment.order_to_delivery_p50_days",
              makeMetricDescriptor(
                "shipment.order_to_delivery_p50_days",
                "Order to delivery",
              ),
            ],
          ])
        }
        highlight={highlight}
        filterPreview={{
          filter: null,
          matchingPanelIds: [],
          unaffectedPanelIds: [],
          reason: "Single panel",
        }}
        filters={[]}
        onApplyHighlightFilter={vi.fn()}
        onClearHighlight={vi.fn()}
        onInspectHighlight={vi.fn()}
        onSelectSeriesRow={vi.fn()}
      />,
    );

    // Only the selected row (Carrier A) gets highlighted in Rows, never Carrier B.
    const rowItems = Array.from(container.querySelectorAll("ul > li"));
    expect(rowItems).toHaveLength(2);
    expect(rowItems[0]!.className).toContain("bg-well/70");
    expect(rowItems[1]!.className).not.toContain("bg-well/70");

    // Open "How calculated" and verify each request shows its own exclusions by requestId.
    fireEvent.click(screen.getByRole("button", { name: /How calculated/i }));
    expect(screen.getByText("missing_order_date (2)")).toBeTruthy();
    expect(screen.getByText("missing_delivery_date (9)")).toBeTruthy();
  });

  it("includes mounted specialized report in Filter report count, status, reason, and drops it on removal", () => {
    const netSeries = makeSeries({
      id: "s0:CAT-FOOD",
      metric: "expense.spending_net",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [5000, 6000, 7000],
      total: 18000,
    });
    const plotData = makePlotData([netSeries]);
    const panel = makePanel("p1", "expense.spending_net", {
      series: [{ seriesKey: "s0", metric: "expense.spending_net" }],
    });
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      dimension: "spendingCategory",
      key: "CAT-FOOD",
      series: netSeries,
      label: "Food",
      bucketIndex: null,
      bucket: null,
      value: 18000,
      dateBasis: "expense",
    };
    const metricById = new Map([
      [
        "expense.spending_net" as const,
        makeMetricDescriptor("expense.spending_net", "Net spend", {
          shortLabel: "Net spend",
        }),
      ],
    ]);
    const baseFilter = {
      id: "spendingCategory:CAT-FOOD",
      filterKey: "spendingCategory" as const,
      value: "CAT-FOOD",
      label: "Category: Food",
    };

    const baseProps = {
      view: "chart" as const,
      onViewChange: vi.fn(),
      panels: [panel],
      activePanel: panel,
      dataByPanelId: new Map([["p1", plotData]]),
      dateFrom: "2030-01-01",
      dateTo: "2030-03-31",
      granularity: "month" as const,
      presets: [],
      metricById,
      highlight,
      filters: [],
      onApplyHighlightFilter: vi.fn(),
      onClearHighlight: vi.fn(),
      onInspectHighlight: vi.fn(),
      onSelectSeriesRow: vi.fn(),
    };

    // 1. Compatible mounted report: count is (2/2), notice shows report title + will filter.
    const { rerender } = render(
      <ExploreInspector
        {...baseProps}
        filterPreview={{
          filter: baseFilter,
          matchingPanelIds: ["p1"],
          partialPanelIds: [],
          conflictingPanelIds: [],
          unaffectedPanelIds: [],
          panelPreviews: [
            {
              panelId: "p1",
              status: "applied",
              appliedSeriesKeys: ["s0"],
              unaffectedSeriesKeys: [],
              conflictingSeriesKeys: [],
              conflictReasons: [],
            },
          ],
          reportPreview: {
            reportId: "entertainment_spending",
            title: "Entertainment spending",
            status: "applied",
            reasons: [],
          },
        }}
      />,
    );

    const compatibleBtn = screen.getByRole("button", {
      name: /Filter report/i,
    });
    expect((compatibleBtn as HTMLButtonElement).disabled).toBe(false);
    expect(compatibleBtn.textContent).toContain("(2/2)");
    expect(screen.getByText(/2 of 2 panels will filter by/i)).toBeTruthy();
    expect(
      screen.getByText("Entertainment spending: will filter."),
    ).toBeTruthy();

    // 2. Incompatible mounted report: count is (1/2), notice discloses unaffected report + reason.
    rerender(
      <ExploreInspector
        {...baseProps}
        filterPreview={{
          filter: baseFilter,
          matchingPanelIds: ["p1"],
          partialPanelIds: [],
          conflictingPanelIds: [],
          unaffectedPanelIds: [],
          panelPreviews: [
            {
              panelId: "p1",
              status: "applied",
              appliedSeriesKeys: ["s0"],
              unaffectedSeriesKeys: [],
              conflictingSeriesKeys: [],
              conflictReasons: [],
            },
          ],
          reportPreview: {
            reportId: "year_in_music",
            title: "My year in music",
            status: "unaffected",
            reasons: ["My year in music does not filter by spending category."],
          },
        }}
      />,
    );

    const incompatibleBtn = screen.getByRole("button", {
      name: /Filter report/i,
    });
    expect((incompatibleBtn as HTMLButtonElement).disabled).toBe(false);
    expect(incompatibleBtn.textContent).toContain("(1/2)");
    expect(
      screen.getByText(
        /1 of 2 panels will filter by.*1 will remain unfiltered/i,
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "My year in music does not filter by spending category.",
      ),
    ).toBeTruthy();

    // 3. Removed mounted report: badge and preview notice disappear for clean single-panel apply.
    rerender(
      <ExploreInspector
        {...baseProps}
        filterPreview={{
          filter: baseFilter,
          matchingPanelIds: ["p1"],
          partialPanelIds: [],
          conflictingPanelIds: [],
          unaffectedPanelIds: [],
          panelPreviews: [
            {
              panelId: "p1",
              status: "applied",
              appliedSeriesKeys: ["s0"],
              unaffectedSeriesKeys: [],
              conflictingSeriesKeys: [],
              conflictReasons: [],
            },
          ],
        }}
      />,
    );

    const removedBtn = screen.getByRole("button", { name: /Filter report/i });
    expect((removedBtn as HTMLButtonElement).disabled).toBe(false);
    expect(removedBtn.textContent).not.toContain("(1/2)");
    expect(removedBtn.textContent).not.toContain("(2/2)");
    expect(screen.queryByText(/My year in music does not filter/i)).toBeNull();
    expect(screen.queryByText(/Preview:/i)).toBeNull();
  });

  it("renders catalog grain, time basis, eligibility, drill capability, and freshness in How calculated", () => {
    const entitySeries = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "financialTransaction.count",
      label: "Financial transactions",
      unit: "count",
      aggregation: "count",
      additive: true,
      values: [4, 6, 5],
      total: 15,
    });
    const aiSeries = makeSeries({
      id: "s1:all",
      requestId: "s1",
      metric: "ai.charged_cost",
      label: "AI charged cost",
      unit: "usd",
      aggregation: "sum",
      additive: true,
      values: [1.2, 0.8, 1.5],
      total: 3.5,
    });
    const plotData = makePlotData([entitySeries, aiSeries]);
    const panel = makePanel("p1", "financialTransaction.count", {
      series: [
        { seriesKey: "s0", metric: "financialTransaction.count" },
        { seriesKey: "s1", metric: "ai.charged_cost" },
      ],
    });
    const metricById = new Map<PlotMetricId, PlotMetricDescriptor>([
      [
        "financialTransaction.count",
        PLOT_METRIC_BY_ID.get("financialTransaction.count")!,
      ],
      ["ai.charged_cost", PLOT_METRIC_BY_ID.get("ai.charged_cost")!],
    ]);

    render(
      <ExploreInspector
        view="chart"
        onViewChange={vi.fn()}
        panels={[panel]}
        activePanel={panel}
        dataByPanelId={new Map([["p1", plotData]])}
        dateFrom="2030-01-01"
        dateTo="2030-03-31"
        granularity="month"
        presets={[]}
        metricById={metricById}
        highlight={null}
        filterPreview={{
          filter: null,
          matchingPanelIds: [],
          unaffectedPanelIds: [],
          reason: "Select a mark first.",
        }}
        filters={[]}
        onApplyHighlightFilter={vi.fn()}
        onClearHighlight={vi.fn()}
        onInspectHighlight={vi.fn()}
        onSelectSeriesRow={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /How calculated/i }));

    expect(screen.getByText(/Record date \(posted date\)/)).toBeTruthy();
    expect(
      screen.getByText("Grain: Financial transaction record"),
    ).toBeTruthy();
    expect(screen.getByText("Drill: Entity list + pivot")).toBeTruthy();
    expect(screen.getByText("Freshness: Live database read")).toBeTruthy();
    expect(
      screen.getByText(
        "Eligibility: Records dated within the selected period.",
      ),
    ).toBeTruthy();

    expect(screen.getByText("Grain: AI call")).toBeTruthy();
    expect(screen.getByText("Drill: Summary only")).toBeTruthy();
    expect(screen.getByText("Freshness: Live + archived usage")).toBeTruthy();
  });
});
