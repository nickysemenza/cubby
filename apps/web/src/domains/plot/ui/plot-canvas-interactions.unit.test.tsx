import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as echart from "~/ui/data-ink/echarts";

import type { ExploreHighlight } from "./explore-state";
import { PlotCanvas, type PlotInspectTarget } from "./plot-canvas";
import { canInspectPlotSeries } from "./plot-evidence-inspector-model";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

// Only the identifier and bucket are read by the synthetic chart adapter.
function markClick(seriesId: string, dataIndex: number) {
  return { seriesId, dataIndex } as echart.EChartClickEvent;
}

const capturedCharts: echart.EChartProps[] = [];

describe("canInspectPlotSeries", () => {
  it("supports expense metrics (including Other), shipment timing (including Other), and generic drill targets", () => {
    const expenseOther = makeSeries({
      id: "exp:other",
      metric: "expense.spending_net",
      role: "other",
      breakdownKey: "__other__",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
      drill: null,
    });
    const expenseBadDim = makeSeries({
      id: "exp:bad-dim",
      metric: "expense.spending_net",
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      drill: null,
    });
    const timingUngrouped = makeSeries({
      id: "timing:order",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
      drill: null,
    });
    const timingOther = makeSeries({
      id: "timing:other",
      metric: "shipment.transit_p90_hours",
      unit: "hours",
      aggregation: "p90",
      additive: false,
      role: "other",
      breakdownKey: "__other__",
      path: [{ dimension: "carrier", key: "__other__", label: "Other" }],
      drill: null,
    });
    const shipmentCountNamed = makeSeries({
      id: "ship:cnt",
      metric: "shipment.count",
      unit: "count",
      drill: {
        entity: "shipment",
        filters: [],
        supportsPivot: false,
        dateFilterId: "activityDate",
      },
    });
    const shipmentCountOther = makeSeries({
      id: "ship:cnt:other",
      metric: "shipment.count",
      unit: "count",
      role: "other",
      breakdownKey: "__other__",
      drill: null,
    });
    const healthSleep = makeSeries({
      id: "health:sleep",
      metric: "health.sleep_duration",
      unit: "hours",
      aggregation: "avg",
      additive: false,
      drill: null,
    });

    expect(canInspectPlotSeries(expenseOther)).toBe(true);
    expect(canInspectPlotSeries(expenseBadDim)).toBe(false);
    expect(canInspectPlotSeries(timingUngrouped)).toBe(true);
    expect(canInspectPlotSeries(timingOther)).toBe(true);
    expect(canInspectPlotSeries(shipmentCountNamed)).toBe(true);
    expect(canInspectPlotSeries(shipmentCountOther)).toBe(false);
    expect(canInspectPlotSeries(healthSleep)).toBe(true);
  });
});

describe("PlotCanvas unified pointer, second-tap, and keyboard interactions", () => {
  beforeEach(() => {
    capturedCharts.length = 0;
    vi.spyOn(echart, "EChart").mockImplementation((props) => {
      capturedCharts.push(props);
      return (
        <span
          aria-label={props.ariaLabel ?? "Mock chart"}
          data-testid={`mock-echart-${capturedCharts.length - 1}`}
        />
      );
    });
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("preserves hover vs highlight vs drill on keyboard Enter for timing series (drill: null) when both onSeriesClick and onInspect are wired", () => {
    const timingSeries = makeSeries({
      id: "timing:order",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      countNoun: ["delivery", "deliveries"],
      values: [3.2, 4.1, 2.9],
      total: 3.4,
      drill: null,
    });
    const plotData = makePlotData([timingSeries]);
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();
    const onInspect = vi.fn<(target: PlotInspectTarget) => void>();

    render(
      <PlotCanvas
        data={plotData}
        layout="overlay"
        title="Delivery time"
        onSeriesClick={onSeriesClick}
        onInspect={onInspect}
      />,
    );

    const slider = screen.getByRole("slider", { name: "Delivery time period" });

    // Scrubbing with arrows only previews — never highlights or drills.
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(onSeriesClick).not.toHaveBeenCalled();
    expect(onInspect).not.toHaveBeenCalled();

    // First Enter locks bucket and highlights (onSeriesClick), does NOT drill yet.
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
    expect(onSeriesClick.mock.calls[0]?.[0].bucketIndex).toBe(1);
    expect(onInspect).not.toHaveBeenCalled();

    // Readout shows drill action even though timingSeries.drill is null.
    const showButton = screen.getByRole("button", { name: /Show deliveries/i });
    expect(showButton).toBeTruthy();

    // Second Enter on the locked bucket drills via onInspect.
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0].series.id).toBe("timing:order");
    expect(onInspect.mock.calls[0]?.[0].bucketIndex).toBe(1);

    // Clicking the readout drill button also drills via onInspect.
    fireEvent.click(showButton);
    expect(onInspect).toHaveBeenCalledTimes(2);
  });

  it("supports keyboard Enter drill even when only onSeriesClick is supplied (fallback to second selection)", () => {
    const expenseOther = makeSeries({
      id: "exp:other",
      metric: "expense.spending_net",
      label: "Other",
      role: "other",
      breakdownKey: "__other__",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
      values: [1000, 2000, 3000],
      total: 6000,
      drill: null,
    });
    const plotData = makePlotData([expenseOther]);
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();

    render(
      <PlotCanvas
        data={plotData}
        layout="overlay"
        title="Other spend"
        onSeriesClick={onSeriesClick}
      />,
    );

    const slider = screen.getByRole("slider", { name: "Other spend period" });
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
    expect(onSeriesClick.mock.calls[0]?.[0].bucketIndex).toBe(2);

    // Second Enter drills via onSeriesClick fallback instead of unlocking.
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSeriesClick).toHaveBeenCalledTimes(2);
    expect(onSeriesClick.mock.calls[1]?.[0].bucketIndex).toBe(2);
  });

  it("delivers second pointer/touch tap on a locked inspectable bar to onSeriesClick without prematurely unlocking", () => {
    const food = makeSeries({
      id: "cat:food",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [10000, 25000, 5000],
      total: 40000,
    });
    const rent = makeSeries({
      id: "cat:rent",
      label: "Rent",
      breakdownKey: "CAT-RENT",
      breakdownLabel: "Rent",
      path: [{ dimension: "spendingCategory", key: "CAT-RENT", label: "Rent" }],
      values: [60000, 60000, 60000],
      total: 180000,
    });
    const plotData = makePlotData([food, rent]);
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();
    const onInspect = vi.fn<(target: PlotInspectTarget) => void>();

    render(
      <PlotCanvas
        data={plotData}
        layout="breakdown"
        title="Spending"
        onSeriesClick={onSeriesClick}
        onInspect={onInspect}
      />,
    );

    const chart = capturedCharts.at(-1)!;
    expect(chart.onClick).toBeDefined();

    // First tap highlights (locks bucket 1, calls onSeriesClick, does not call onInspect).
    act(() => {
      chart.onClick!(markClick("cat:food", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
    expect(onSeriesClick.mock.calls[0]?.[0].series.id).toBe("cat:food");
    expect(onSeriesClick.mock.calls[0]?.[0].bucketIndex).toBe(1);
    expect(onInspect).not.toHaveBeenCalled();

    // Second tap on the SAME bar still reaches onSeriesClick (for workbench second-tap drill).
    act(() => {
      capturedCharts.at(-1)!.onClick!(markClick("cat:food", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(2);
    expect(onSeriesClick.mock.calls[1]?.[0].series.id).toBe("cat:food");
    expect(onSeriesClick.mock.calls[1]?.[0].bucketIndex).toBe(1);
    expect(onInspect).not.toHaveBeenCalled();

    // Tapping a different series in the same locked bucket switches selection to rent.
    act(() => {
      capturedCharts.at(-1)!.onClick!(markClick("cat:rent", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(3);
    expect(onSeriesClick.mock.calls[2]?.[0].series.id).toBe("cat:rent");
  });

  it("unlocks on second tap of an already-highlighted non-inspectable series", () => {
    const usageSeries: PlotSeriesOut = makeSeries({
      id: "ai:calls",
      metric: "ai.calls_count",
      label: "Calls",
      unit: "count",
      aggregation: "count",
      additive: true,
      values: [7, 7, 8],
      total: 22,
      drill: null,
    });
    const plotData = makePlotData([usageSeries]);
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      series: usageSeries,
      label: "Calls",
      bucketIndex: 1,
      bucket: plotData.buckets[1],
      value: 7,
      dateBasis: "ai_usage",
    };

    render(
      <PlotCanvas
        data={plotData}
        layout="overlay"
        title="Calls"
        highlight={highlight}
        onSeriesClick={onSeriesClick}
      />,
    );

    // First tap locks bucket 1 and calls onSeriesClick.
    act(() => {
      capturedCharts.at(-1)!.onClick!(markClick("ai:calls", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);

    // Second tap on same already-highlighted non-inspectable mark unlocks instead of dead-ending.
    act(() => {
      capturedCharts.at(-1)!.onClick!(markClick("ai:calls", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard Enter highlight -> drill and second tap in lanes layout", () => {
    const timingA = makeSeries({
      id: "timing:order",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      values: [3.0, 4.0, 3.5],
      total: 3.5,
      drill: null,
    });
    const timingB = makeSeries({
      id: "timing:notice",
      metric: "shipment.notice_to_delivery_p50_days",
      label: "Notice to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      values: [2.0, 2.5, 2.1],
      total: 2.2,
      drill: null,
    });
    const plotData = makePlotData([timingA, timingB]);
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();
    const onInspect = vi.fn<(target: PlotInspectTarget) => void>();

    render(
      <PlotCanvas
        data={plotData}
        layout="lanes"
        title="Delivery lanes"
        onSeriesClick={onSeriesClick}
        onInspect={onInspect}
      />,
    );

    const slider = screen.getByRole("slider", {
      name: "Delivery lanes period",
    });
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
    expect(onInspect).not.toHaveBeenCalled();

    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0].series.id).toBe("timing:order");

    // Second pointer tap on the first lane at the already-locked bucket still reaches onSeriesClick.
    const firstLaneChart = [...capturedCharts]
      .reverse()
      .find((c) => c.ariaLabel === "Order to delivery timeline lane")!;
    act(() => {
      firstLaneChart.onClick!(markClick("timing:order", 2));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(2);
  });

  it("supports direct-inspect mode (onInspect only) for timing and Other series via click, readout action, and keyboard Enter", () => {
    const timingSeries = makeSeries({
      id: "timing:order",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      countNoun: ["delivery", "deliveries"],
      values: [3.2, 4.1, 2.9],
      total: 3.4,
      drill: null,
    });
    const plotData = makePlotData([timingSeries]);
    const onInspect = vi.fn<(target: PlotInspectTarget) => void>();

    render(
      <PlotCanvas
        data={plotData}
        layout="overlay"
        title="Direct timing"
        onInspect={onInspect}
      />,
    );

    const slider = screen.getByRole("slider", {
      name: "Direct timing period",
    });

    // Hover/scrub never inspects.
    act(() => {
      capturedCharts.at(-1)!.onBucketFocus?.(1);
    });
    expect(onInspect).not.toHaveBeenCalled();

    // First Enter locks bucket without opening evidence immediately.
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onInspect).not.toHaveBeenCalled();

    // Readout button and second Enter both open evidence for timing series.
    const showButton = screen.getByRole("button", { name: /Show deliveries/i });
    fireEvent.click(showButton);
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(onInspect.mock.calls[0]?.[0].bucketIndex).toBe(1);

    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onInspect).toHaveBeenCalledTimes(2);
    expect(onInspect.mock.calls[1]?.[0].bucketIndex).toBe(1);
  });

  it("applies per-series display overrides in synced lanes and surfaces unavailable comparison notices", () => {
    const buckets = Array.from({ length: 10 }, (_, i) => ({
      key: `2030-01-${String(i + 1).padStart(2, "0")}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-${String(i + 1).padStart(2, "0")}`,
      end: `2030-01-${String(i + 1).padStart(2, "0")}`,
      isPartial: false,
    }));
    const weight = makeSeries({
      id: "w",
      requestId: "req_w",
      metric: "coaching.scale_weight",
      label: "Series W",
      unit: "pounds",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [170, 170.2, 170.1, 170.3, 170.0, 170.2, 170.1, 170.4, 215, 140],
      compareValues: null,
      total: 171.6,
    });
    const sleep = makeSeries({
      id: "sl",
      requestId: "req_sl",
      metric: "health.sleep_duration",
      label: "Series S",
      unit: "hours",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [7.1, 7.2, 7.0, 7.3, 7.1, 7.2, 7.0, 7.4, 7.2, 7.1],
      compareValues: [7.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0],
      total: 7.16,
    });
    const plotData = {
      ...makePlotData([weight, sleep]),
      compare: "none" as const,
      buckets,
      series: [weight, sleep],
    };

    render(
      <PlotCanvas
        data={plotData}
        layout="lanes"
        title="Synced metrics"
        seriesDisplay={{
          req_w: { scaleMode: "focus", showCompare: true },
        }}
      />,
    );

    expect(screen.getByText(/Focused Y range/i)).toBeTruthy();
    expect(
      screen.getByText(
        /Comparison baseline unavailable: enable Compare on the panel/i,
      ),
    ).toBeTruthy();
  });

  it("explicitly indicates overlay scale incompatibility when a series overrides scaleMode on a shared overlay axis", () => {
    const sA = makeSeries({
      id: "sA",
      requestId: "reqA",
      metric: "coaching.scale_weight",
      label: "Metric A",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [160, 165, 170],
      total: 165,
    });
    const sB = makeSeries({
      id: "sB",
      requestId: "reqB",
      metric: "coaching.trend_weight",
      label: "Metric B",
      unit: "pounds",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      values: [161, 164, 169],
      total: 164.6,
    });

    render(
      <PlotCanvas
        data={makePlotData([sA, sB])}
        layout="overlay"
        title="Overlay metrics"
        seriesDisplay={{
          reqA: { scaleMode: "log" },
        }}
      />,
    );

    expect(
      screen.getByText(
        /Per-series scale applies in synced lanes; overlay shares one Y-axis/i,
      ),
    ).toBeTruthy();
  });

  it("qualifies gap-jumping deltas, isolated state, rolling avg, and sample count in lane headers", () => {
    const labels = [
      "May '30",
      "Jun '30",
      "Jul '30",
      "Aug '30",
      "Sep '30",
      "Oct '30",
      "Nov '30",
      "Dec '30",
    ];
    const buckets = labels.map((label, i) => ({
      key: `2030-${String(i + 5).padStart(2, "0")}`,
      label,
      start: `2030-${String(i + 5).padStart(2, "0")}-01`,
      end: `2030-${String(i + 5).padStart(2, "0")}-28`,
      isPartial: false,
    }));
    const weight = makeSeries({
      id: "w",
      requestId: "req_w",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      missingPolicy: "gap",
      additive: false,
      aggregation: "avg",
      breakdownKey: null,
      countNoun: ["weigh-in", "weigh-ins"],
      values: [166, null, null, null, 174.3, null, 186, 184],
      total: 177.6,
      meta: {
        sampleCounts: [1, 0, 0, 0, 2, 0, 1, 20],
      },
    });
    const plotData = {
      ...makePlotData([weight]),
      granularity: "month" as const,
      buckets,
      series: [weight],
    };

    render(
      <PlotCanvas
        data={plotData}
        layout="lanes"
        defaultTrendline="rolling"
        title="Body trend"
      />,
    );

    const laneChart = [...capturedCharts]
      .reverse()
      .find((c) => c.ariaLabel === "Scale weight timeline lane")!;

    // Hover lone point after a 3-month gap: qualified delta vs May '30, isolated, 2 weigh-ins.
    act(() => {
      laneChart.onBucketFocus?.(4);
    });
    expect(screen.getByText("isolated")).toBeTruthy();
    expect(screen.getByText(/\+8\.3 lb vs May '30/)).toBeTruthy();
    expect(screen.getByText("2 weigh-ins")).toBeTruthy();

    // Hover dense contiguous bucket: shows 3m avg and 20 weigh-ins without gap qualifier.
    act(() => {
      laneChart.onBucketFocus?.(7);
    });
    expect(screen.getByText(/3m avg 185 lb/)).toBeTruthy();
    expect(screen.getByText("20 weigh-ins")).toBeTruthy();
  });

  it("treats single-series count bar overlays as bar charts for scale and gap controls", () => {
    const shipmentCount = makeSeries({
      id: "ship:cnt",
      requestId: "req_ship",
      metric: "shipment.count",
      label: "Shipments",
      unit: "count",
      missingPolicy: "gap",
      aggregation: "count",
      additive: true,
      breakdownKey: null,
      countNoun: ["shipment", "shipments"],
      values: [4, null, 7],
      total: 11,
    });

    render(
      <PlotCanvas
        data={makePlotData([shipmentCount])}
        layout="overlay"
        title="Shipment count"
      />,
    );

    const chart = capturedCharts.at(-1)!;
    const option = chart.option as {
      series?: Array<{ type?: string }>;
    };
    expect(option.series?.[0]?.type).toBe("bar");

    fireEvent.click(screen.getByRole("button", { name: "Chart options" }));
    const logOption = screen.getByRole("menuitem", {
      name: /Scale: Log \(positive only\)/i,
    });
    expect(logOption).toHaveAttribute("aria-disabled", "true");
    expect(logOption).toHaveAttribute(
      "title",
      "Log scale is unavailable on bar charts",
    );
    expect(
      screen.queryByRole("menuitem", { name: /Connect gaps/i }),
    ).toBeNull();
  });
});
