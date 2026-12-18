import type {
  PlotBucket,
  PlotMetricDescriptor,
  PlotMetricId,
  PlotQueryOutput,
} from "@cubby/schemas/plot";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  ExploreInspector,
  resolveHighlightSampleText,
  resolveInspectorCrossPanelMatches,
} from "./explore-inspector";
import type { ExploreHighlight, ExplorePanelState } from "./explore-state";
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
    id,
    label,
    description: `${label} description`,
    domain: "shipment",
    unit: "days",
    defaultAggregation: "p50",
    missingPolicy: "null",
    additive: false,
    supportedGroupBys: ["carrier"],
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
});

describe("ExploreInspector UI", () => {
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
      metric: "health.sleep_hours",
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
        onInspectTarget={vi.fn()}
      />,
    );

    // Highlight bar shows bucket sample count (1 delivery), NOT whole-window 42 deliveries.
    expect(screen.getByText("1 delivery")).toBeTruthy();
    expect(screen.queryByText("42 deliveries")).toBeNull();

    // Highlight bar shows Inspect records for timing series even though drill is null.
    expect(
      screen.getByRole("button", { name: /Inspect records/i }),
    ).toBeTruthy();

    // Rows ledger shows Inspect for timing + Other expense (2 buttons), NOT for health.
    const rowInspectButtons = screen.getAllByRole("button", {
      name: /^Inspect$/,
    });
    expect(rowInspectButtons).toHaveLength(2);
  });
});
