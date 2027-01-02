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
    expect(p2Match?.seriesLabel).toBe("Net · Food, Gross · Food");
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
    const sameScopeSeries = { ...srcSeries, values: [...srcSeries.values] };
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
      effectiveSeriesByPanelId: new Map([
        [p1.id, p1.series],
        [p2.id, p2.series],
        [p3.id, p3.series],
      ]),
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
});
