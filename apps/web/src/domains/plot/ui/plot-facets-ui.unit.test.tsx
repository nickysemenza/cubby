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
import type { PlotCanvasProps, PlotInspectTarget } from "./plot-canvas";
import { PlotFacets } from "./plot-facets";
import { FACET_OTHER_KEY } from "./plot-facets-model";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

const capturedCharts: echart.EChartProps[] = [];

function markClick(seriesId: string, dataIndex: number) {
  return { seriesId, dataIndex } as echart.EChartClickEvent;
}

function twoDimSeries(opts: {
  id: string;
  carrierKey: string;
  carrierLabel: string;
  statusKey: string;
  statusLabel: string;
  values: (number | null)[];
  total: number;
  role?: PlotSeriesOut["role"];
  metric?: PlotSeriesOut["metric"];
  unit?: PlotSeriesOut["unit"];
  aggregation?: PlotSeriesOut["aggregation"];
  additive?: boolean;
}): PlotSeriesOut {
  return makeSeries({
    id: opts.id,
    requestId: "r0",
    metric: opts.metric ?? "shipment.count",
    label: `${opts.carrierLabel} › ${opts.statusLabel}`,
    unit: opts.unit ?? "count",
    aggregation: opts.aggregation ?? "sum",
    additive: opts.additive ?? true,
    role: opts.role ?? "named",
    countNoun: ["shipment", "shipments"],
    breakdownKey: `${opts.carrierKey}|${opts.statusKey}`,
    breakdownLabel: `${opts.carrierLabel} › ${opts.statusLabel}`,
    values: opts.values,
    total: opts.total,
    count: Math.round(Math.abs(opts.total)),
    path: [
      { dimension: "carrier", key: opts.carrierKey, label: opts.carrierLabel },
      {
        dimension: "shipmentStatus",
        key: opts.statusKey,
        label: opts.statusLabel,
      },
    ],
    drill: {
      entity: "shipment",
      filters: [
        { id: "carrierId", value: [opts.carrierKey] },
        { id: "status", value: [opts.statusKey] },
      ],
      supportsPivot: true,
      dateFilterId: "activityDate",
    },
  });
}

describe("PlotFacets UI", () => {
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

  it("renders synchronized panes, swaps roles, toggles raw plot, and preserves original series on click", () => {
    const s1 = twoDimSeries({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [5, 4, 2],
      total: 11,
    });
    const s2 = twoDimSeries({
      id: "c2|del",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [2, 3, 1],
      total: 6,
    });
    const s3 = twoDimSeries({
      id: "c1|trn",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "in_transit",
      statusLabel: "In transit",
      values: [1, 2, 1],
      total: 4,
    });
    const onChange = vi.fn();
    const onSeriesClick = vi.fn<(target: PlotInspectTarget) => void>();

    const canvas: PlotCanvasProps = {
      data: makePlotData([s1, s2, s3]),
      layout: "auto",
      title: "Shipments",
      subtitle: "Jan – Mar 2030",
      onSeriesClick,
    };

    const { rerender } = render(
      <PlotFacets canvas={canvas} onChange={onChange} />,
    );
    expect(screen.getByLabelText("Facet display mode")).toBeInTheDocument();
    expect(
      screen.queryByLabelText("Chart display mode"),
    ).not.toBeInTheDocument();

    // Two synchronized panes (Delivered and In transit)
    expect(
      document.querySelectorAll('[data-slot="plot-facet-pane"]'),
    ).toHaveLength(2);
    expect(capturedCharts).toHaveLength(2);

    // Swap roles calls onChange with color/panel swapped
    fireEvent.click(screen.getByRole("button", { name: "Swap roles" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        raw: false,
        color: "shipmentStatus",
        panel: "carrier",
      }),
    );

    // Clicking a mark in the first pane returns the untouched original PlotSeriesOut
    act(() => {
      capturedCharts[0]?.onClick?.(markClick("c1|del", 1));
    });
    expect(onSeriesClick).toHaveBeenCalledTimes(1);
    const clicked = onSeriesClick.mock.calls[0]?.[0];
    expect(clicked?.series).toBe(s1);
    expect(clicked?.bucketIndex).toBe(1);

    // Clear back to raw plot
    onChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Raw plot" }));
    expect(onChange).toHaveBeenCalledWith({ raw: true });

    // In raw mode, renders a single PlotCanvas with a return path to Guided facets
    capturedCharts.length = 0;
    rerender(
      <PlotFacets canvas={canvas} state={{ raw: true }} onChange={onChange} />,
    );
    expect(
      document.querySelectorAll('[data-slot="plot-facet-pane"]'),
    ).toHaveLength(0);
    expect(capturedCharts).toHaveLength(1);

    onChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Guided facets" }));
    expect(onChange).toHaveBeenCalledWith({ raw: false });
  });

  it("preserves exact-reference Other highlight in its own pane without leaking to other panes", () => {
    const otherDelivered = twoDimSeries({
      id: "other|del",
      carrierKey: FACET_OTHER_KEY,
      carrierLabel: "Other (3)",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [3, 2, 1],
      total: 6,
      role: "other",
    });
    const otherTransit = twoDimSeries({
      id: "other|trn",
      carrierKey: FACET_OTHER_KEY,
      carrierLabel: "Other (2)",
      statusKey: "in_transit",
      statusLabel: "In transit",
      values: [1, 1, 1],
      total: 3,
      role: "other",
    });
    const namedDelivered = twoDimSeries({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [5, 5, 5],
      total: 15,
    });

    const highlight: ExploreHighlight = {
      sourcePanelId: "p0",
      dimension: "carrier",
      key: FACET_OTHER_KEY,
      label: "Other (3)",
      series: otherDelivered,
      bucket: null,
      value: null,
      dateBasis: "shipment_activity",
    };

    render(
      <PlotFacets
        canvas={{
          data: makePlotData([namedDelivered, otherDelivered, otherTransit]),
          layout: "auto",
          highlight,
        }}
        onChange={vi.fn()}
      />,
    );

    expect(capturedCharts).toHaveLength(2);
    // Pane 0 (Delivered) highlights only `other|del`
    expect(capturedCharts[0]!.highlightTargets).toEqual([
      { seriesId: "other|del" },
    ]);
    // Pane 1 (In transit) does NOT falsely highlight `other|trn`
    expect(capturedCharts[1]!.highlightTargets ?? []).toEqual([]);
  });

  it("shows exact ledger cue when density is capped and omits Volume/Share on non-additive metrics", () => {
    const p50Series: PlotSeriesOut[] = [];
    for (let s = 0; s < 7; s++) {
      for (let c = 0; c < 2; c++) {
        p50Series.push(
          twoDimSeries({
            id: `p50:c${c}:s${s}`,
            carrierKey: `C${c}`,
            carrierLabel: `Carrier ${c}`,
            statusKey: `S${s}`,
            statusLabel: `Status ${s}`,
            values: [3 + c, 4 + c, 2 + c],
            total: 3 + c,
            metric: "shipment.order_to_delivery_p50_days",
            unit: "days",
            aggregation: "p50",
            additive: false,
          }),
        );
      }
    }

    render(
      <PlotFacets
        canvas={{ data: makePlotData(p50Series), layout: "auto" }}
        onChange={vi.fn()}
      />,
    );

    // Density cue reports exact 6 of 7 panes
    const cue = screen.getByRole("status");
    expect(cue.textContent).toContain("6 of 7 Status panes");
    expect(cue.textContent).toContain("Pivot or Rows");

    // Non-additive metric offers Overlay & Separate, never Volume or Share
    expect(screen.queryByRole("button", { name: "Volume" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.getByRole("button", { name: "Overlay" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Separate" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("passes through directly to raw PlotCanvas for 1D queries", () => {
    const oneDim = makePlotData([
      makeSeries({
        id: "c1",
        path: [{ dimension: "carrier", key: "C1", label: "Carrier Alpha" }],
      }),
    ]);

    render(
      <PlotFacets
        canvas={{ data: oneDim, layout: "auto" }}
        onChange={vi.fn()}
      />,
    );

    expect(
      document.querySelectorAll('[data-slot="plot-facet-pane"]'),
    ).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Swap roles" })).toBeNull();
    expect(capturedCharts).toHaveLength(1);
  });

  it("links Y-axis extents across small-multiple panes in volume/share/separate and explains local log exceptions", () => {
    const p1Pos = twoDimSeries({
      id: "c1|p1",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p1",
      statusLabel: "Delivered",
      values: [12, 14, 8],
      total: 34,
    });
    const p1Beta = twoDimSeries({
      id: "c2|p1",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "p1",
      statusLabel: "Delivered",
      values: [6, 4, 2],
      total: 12,
    });
    const p2Pos = twoDimSeries({
      id: "c1|p2",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p2",
      statusLabel: "In transit",
      values: [1, 2, 1],
      total: 4,
    });

    const data = makePlotData([p1Pos, p1Beta, p2Pos]);
    const { rerender } = render(
      <PlotFacets
        canvas={{ data, layout: "auto" }}
        state={{ display: "volume" }}
        onChange={vi.fn()}
      />,
    );

    expect(capturedCharts).toHaveLength(2);
    const volY0 = (
      capturedCharts[0]!.option as { yAxis?: { min?: number; max?: number } }
    ).yAxis;
    const volY1 = (
      capturedCharts[1]!.option as { yAxis?: { min?: number; max?: number } }
    ).yAxis;
    expect(volY0?.min).toBe(0);
    expect(volY0?.max).toBeGreaterThanOrEqual(18);
    expect(volY1).toMatchObject({ min: volY0?.min, max: volY0?.max });

    // Share mode preserves 0–100 across panes.
    capturedCharts.length = 0;
    rerender(
      <PlotFacets
        canvas={{ data, layout: "auto" }}
        state={{ display: "share" }}
        onChange={vi.fn()}
      />,
    );
    expect(capturedCharts).toHaveLength(2);
    for (const chart of capturedCharts) {
      expect(
        (chart.option as { yAxis?: { min?: number; max?: number } }).yAxis,
      ).toMatchObject({ min: 0, max: 100 });
    }

    // Separate mode links all lanes across both panes to one shared Y extent.
    capturedCharts.length = 0;
    rerender(
      <PlotFacets
        canvas={{ data, layout: "auto" }}
        state={{ display: "separate" }}
        onChange={vi.fn()}
      />,
    );
    expect(capturedCharts).toHaveLength(3);
    const laneAxes = capturedCharts.map(
      (chart) =>
        (chart.option as { yAxis?: { min?: number; max?: number } }).yAxis,
    );
    expect(laneAxes[0]?.min).toBe(0);
    expect(laneAxes[0]?.max).toBeGreaterThanOrEqual(14);
    expect(laneAxes[1]).toMatchObject({
      min: laneAxes[0]?.min,
      max: laneAxes[0]?.max,
    });
    expect(laneAxes[2]).toMatchObject({
      min: laneAxes[0]?.min,
      max: laneAxes[0]?.max,
    });

    // Mixed log eligibility explains the local-scale exception in the facet header.
    const logPos = twoDimSeries({
      id: "d1|p1",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p1",
      statusLabel: "Delivered",
      values: [2, 8, 24],
      total: 11.3,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const logZero = twoDimSeries({
      id: "d1|p2",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p2",
      statusLabel: "In transit",
      values: [0, 3, 6],
      total: 3,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    capturedCharts.length = 0;
    rerender(
      <PlotFacets
        canvas={{
          data: makePlotData([logPos, logZero]),
          layout: "auto",
          scaleMode: "log",
        }}
        state={{ display: "overlay" }}
        onChange={vi.fn()}
      />,
    );
    const scaleNote = document.querySelector(
      '[data-slot="plot-facets-scale-note"]',
    );
    expect(scaleNote?.textContent).toContain("Local Y scales");
    expect(scaleNote?.textContent).toContain("log");
    expect(
      (capturedCharts[0]!.option as { yAxis?: { type?: string } }).yAxis?.type,
    ).toBe("log");
    expect(
      (capturedCharts[1]!.option as { yAxis?: { type?: string } }).yAxis?.type,
    ).toBe("value");
  });
});
