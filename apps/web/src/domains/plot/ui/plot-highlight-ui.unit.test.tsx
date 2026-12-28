import { render, screen } from "@testing-library/react";
import type * as echarts from "echarts/core";
import type { EChartsType } from "echarts/core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import EChartClient from "~/ui/data-ink/echarts-client";

import type { ExploreHighlight } from "./explore-state";
import { PlotCanvas } from "./plot-canvas";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

interface FakeChartInstance {
  setOption: ReturnType<typeof vi.fn>;
  dispatchAction: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  isDisposed: ReturnType<typeof vi.fn>;
  getWidth: ReturnType<typeof vi.fn>;
  getHeight: ReturnType<typeof vi.fn>;
  convertToPixel: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
}

describe("EChartClient linked highlight dispatchAction lifecycle", () => {
  const initCalls: Array<{ el: HTMLElement; opts: unknown }> = [];
  const instances: FakeChartInstance[] = [];

  const initChart = ((el: HTMLElement, _theme?: unknown, opts?: unknown) => {
    initCalls.push({ el, opts });
    let disposed = false;
    const instance: FakeChartInstance = {
      setOption: vi.fn(),
      dispatchAction: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(() => {
        disposed = true;
      }),
      isDisposed: vi.fn(() => disposed),
      getWidth: vi.fn(() => 400),
      getHeight: vi.fn(() => 200),
      convertToPixel: vi.fn((_finder: unknown, idx: number) => idx * 24),
      on: vi.fn(),
      off: vi.fn(),
    };
    instances.push(instance);
    return instance as unknown as EChartsType;
  }) as typeof echarts.init;

  beforeEach(() => {
    initCalls.length = 0;
    instances.length = 0;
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

  it("applies, updates, and clears highlightTargets via dispatchAction with zero setOption or reinit", () => {
    const option = {
      xAxis: { type: "category", data: ["Jan", "Feb", "Mar"] },
      yAxis: { type: "value" },
      series: [
        { id: "s1", type: "bar", data: [10, 20, 30] },
        { id: "s2", type: "bar", data: [5, 15, 25] },
      ],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={null}
        cursorLocked={false}
        highlightTargets={null}
      />,
    );

    expect(initCalls).toHaveLength(1);
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    // Apply single highlight target: zero setOption, zero reinit.
    chart.setOption.mockClear();
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={null}
        cursorLocked={false}
        highlightTargets={[{ seriesId: "s1", dataIndex: 1 }]}
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(chart.dispatchAction).toHaveBeenCalledWith({
      type: "highlight",
      seriesId: "s1",
      dataIndex: 1,
    });

    // Update to batch targets: downplays prior, highlights batch, zero setOption.
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={null}
        cursorLocked={false}
        highlightTargets={[
          { seriesId: "s1", dataIndex: 2 },
          { seriesId: "s2", dataIndex: 2 },
        ]}
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(chart.dispatchAction).toHaveBeenNthCalledWith(1, {
      type: "downplay",
      seriesId: "s1",
      dataIndex: 1,
    });
    expect(chart.dispatchAction).toHaveBeenNthCalledWith(2, {
      type: "highlight",
      batch: [
        { seriesId: "s1", dataIndex: 2 },
        { seriesId: "s2", dataIndex: 2 },
      ],
    });

    // Local hover and leave preserves linked highlight when hover ends.
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={0}
        cursorLocked={false}
        highlightTargets={[
          { seriesId: "s1", dataIndex: 2 },
          { seriesId: "s2", dataIndex: 2 },
        ]}
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={null}
        cursorLocked={false}
        highlightTargets={[
          { seriesId: "s1", dataIndex: 2 },
          { seriesId: "s2", dataIndex: 2 },
        ]}
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(chart.dispatchAction).toHaveBeenCalledWith({
      type: "highlight",
      batch: [
        { seriesId: "s1", dataIndex: 2 },
        { seriesId: "s2", dataIndex: 2 },
      ],
    });

    // Clearing via null downplays batch with zero setOption / reinit.
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Grouped spend"
        activeBucketIndex={null}
        cursorLocked={false}
        highlightTargets={null}
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(chart.dispatchAction).toHaveBeenCalledWith({
      type: "downplay",
      batch: [
        { seriesId: "s1", dataIndex: 2 },
        { seriesId: "s2", dataIndex: 2 },
      ],
    });
  });
});

describe("PlotCanvas highlight prop", () => {
  beforeEach(() => {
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

  it("exposes accessible highlight summary, preserves window totals, and clears on null", () => {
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
    const highlight: ExploreHighlight = {
      sourcePanelId: "p1",
      dimension: "spendingCategory",
      key: "CAT-FOOD",
      label: "Food",
      bucket: plotData.buckets[1],
      bucketIndex: 1,
      series: food,
      value: 25000,
      dateBasis: "expense",
    };

    const view = render(
      <PlotCanvas
        title="Spending by category"
        layout="breakdown"
        data={plotData}
        sideBreakdown
        highlight={highlight}
      />,
    );

    // Accessible status output and slider valuetext include the highlight summary.
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Highlighted: Food");
    expect(status.textContent).toContain("2030-02");

    const slider = screen.getByRole("slider", {
      name: "Spending by category period",
    });
    expect(slider.getAttribute("aria-valuetext")).toContain(
      "Highlighted: Food",
    );

    // Window total ($2,200 = $400 + $1,800) remains unchanged.
    expect(view.container.textContent).toContain("Window total$2,200");

    // Side breakdown marks matching row as highlighted without changing rows.
    const highlightedRows = view.container.querySelectorAll(
      'li[data-highlighted="true"]',
    );
    expect(highlightedRows).toHaveLength(1);
    expect(highlightedRows[0]!.textContent).toContain("Food");

    // Clearing highlight removes status summary and row emphasis.
    view.rerender(
      <PlotCanvas
        title="Spending by category"
        layout="breakdown"
        data={plotData}
        sideBreakdown
        highlight={null}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      view.container.querySelectorAll('li[data-highlighted="true"]'),
    ).toHaveLength(0);
  });

  it("marks only matching compatible lanes in lanes layout", () => {
    const carrierA = makeSeries({
      id: "car:a",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier A",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [3, 4, 3.5],
      total: 3.5,
    });
    const carrierB = makeSeries({
      id: "car:b",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier B",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-B", label: "Carrier B" }],
      values: [5, 6, 5.5],
      total: 5.5,
    });
    const plotData = makePlotData([carrierA, carrierB]);

    const view = render(
      <PlotCanvas
        title="Carrier delivery lanes"
        layout="lanes"
        data={plotData}
        highlight={{
          sourcePanelId: "p1",
          dimension: "carrier",
          key: "CAR-A",
          label: "Carrier A",
          bucket: plotData.buckets[0],
          bucketIndex: 0,
          series: makeSeries({
            id: "cnt:a",
            metric: "shipment.count",
            label: "Carrier A",
            unit: "count",
            path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
          }),
          value: 12,
          dateBasis: "shipment_activity",
        }}
      />,
    );

    const highlightedPanels = view.container.querySelectorAll(
      '[data-highlighted="true"]',
    );
    expect(highlightedPanels).toHaveLength(1);
    expect(highlightedPanels[0]!.textContent).toContain("Carrier A");
    expect(highlightedPanels[0]!.textContent).not.toContain("Carrier B");
    // Accessible summary reflects carrier match without misleadingly claiming the activity date matched.
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Highlighted: Carrier A");
    expect(status.textContent).not.toContain("2030-01");
  });
});
