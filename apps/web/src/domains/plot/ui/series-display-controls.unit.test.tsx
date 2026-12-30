import { PLOT_METRICS, type PlotQueryOutput } from "@cubby/schemas/plot";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ExploreWatchlist } from "./explore-watchlist";
import { PlotLegend } from "./plot-legend";
import { resolveOverlayLegendState } from "./plot-options";
import { series as makeSeries } from "./plot-readout.fixtures";
import type { SeriesDisplay } from "./series-display";
import { SeriesDisplayControls } from "./series-display-controls";

describe("SeriesDisplayControls", () => {
  it("inherits panel settings by default and updates overrides keyed by requestId", () => {
    const onChange = vi.fn<(next: SeriesDisplay) => void>();
    const initial: SeriesDisplay = {
      r_other: { scaleMode: "zero" },
    };

    render(
      <SeriesDisplayControls
        requestId="r_main"
        display={initial}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Series display settings",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const fitGroup = screen.getByRole("group", { name: "Smoothing & fit" });
    expect(
      within(fitGroup)
        .getByRole("button", { name: "Inherit" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(within(fitGroup).getByRole("button", { name: "Linear" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { trendline: "linear" },
    });

    const scaleGroup = screen.getByRole("group", { name: "Scale" });
    fireEvent.click(within(scaleGroup).getByRole("button", { name: "Log" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { scaleMode: "log" },
    });

    const gapGroup = screen.getByRole("group", { name: "Gaps" });
    fireEvent.click(
      within(gapGroup).getByRole("button", { name: "Bridge 1-gap" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { gapMode: "bridge_single" },
    });

    const compareGroup = screen.getByRole("group", { name: "Comparison" });
    fireEvent.click(within(compareGroup).getByRole("button", { name: "Hide" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { showCompare: false },
    });
  });

  it("resets overrides for requestId back to inherit without touching other series", () => {
    const onChange = vi.fn<(next: SeriesDisplay) => void>();
    render(
      <SeriesDisplayControls
        requestId="r_main"
        seriesLabel="Metric A"
        display={{
          r_main: { trendline: "linear", showCompare: false },
          r_other: { scaleMode: "focus" },
        }}
        onChange={onChange}
      />,
    );

    expect(screen.getByText(/Linear · Compare off/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Display settings for Metric A" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset to panel" }));

    expect(onChange).toHaveBeenCalledWith({
      r_other: { scaleMode: "focus" },
    });
  });

  it("explicitly indicates overlay scale incompatibility and unavailable comparison baseline", () => {
    render(
      <SeriesDisplayControls
        requestId="r_main"
        display={{ r_main: { scaleMode: "log", showCompare: true } }}
        onChange={vi.fn()}
        layout="overlay"
        sharedOverlayAxis
        compareAvailable={false}
        compareMode="none"
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Series display settings" }),
    );

    expect(
      screen.getByText(
        "Per-series scale applies in synced lanes; overlay shares one Y-axis.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Comparison baseline unavailable: enable Compare on the panel.",
      ),
    ).toBeTruthy();
  });

  it("warns on gap bridging in non-lane layouts and all-null comparison baselines via ExploreWatchlist", () => {
    const metricById = new Map(PLOT_METRICS.map((m) => [m.id, m]));
    const data: PlotQueryOutput = {
      dateFrom: "2030-01-01",
      dateTo: "2030-01-03",
      granularity: "day",
      compare: "previous_period",
      compareRange: { dateFrom: "2029-12-29", dateTo: "2029-12-31" },
      buckets: [
        {
          key: "2030-01-01",
          label: "Jan 1",
          start: "2030-01-01",
          end: "2030-01-01",
          isPartial: false,
        },
        {
          key: "2030-01-02",
          label: "Jan 2",
          start: "2030-01-02",
          end: "2030-01-02",
          isPartial: false,
        },
        {
          key: "2030-01-03",
          label: "Jan 3",
          start: "2030-01-03",
          end: "2030-01-03",
          isPartial: false,
        },
      ],
      series: [
        makeSeries({
          id: "s0",
          requestId: "r0",
          metric: "shipment.count",
          unit: "count",
          missingPolicy: "gap",
          additive: true,
          aggregation: "sum",
          values: [10, null, 20],
          compareValues: [null, null, null],
          total: 30,
        }),
      ],
      warnings: [],
    };

    render(
      <ExploreWatchlist
        panels={[
          {
            id: "p1",
            series: [{ seriesKey: "r0", metric: "shipment.count" }],
            layout: "donut",
            breakdown: "amount",
            trendline: "none",
            scaleMode: "auto",
            gapMode: "open",
            seriesDisplay: {
              r0: { gapMode: "bridge_single", showCompare: true },
            },
          },
        ]}
        activePanelId="p1"
        activePanelData={data}
        sharedGranularity="day"
        unaffectedByPanelId={new Map()}
        presets={[]}
        metricById={metricById}
        domainStarters={[]}
        onDisplayChange={vi.fn()}
        onSelectPanel={vi.fn()}
        onSwapPanelWithMain={vi.fn()}
        onRemoveSeries={vi.fn()}
        onUpdateSeriesDimensions={vi.fn()}
        onApplyStarter={vi.fn()}
        onOpenAllStarters={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Display settings for/i }),
    );

    expect(
      screen.getByText("Gap bridging applies in synced lanes or overlay."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Comparison baseline unavailable for this series in this window.",
      ),
    ).toBeTruthy();
  });

  it("derives PlotLegend overlay keys from actual emitted comparison and trend overlays", () => {
    const lineSeries = makeSeries({
      id: "s0",
      requestId: "r0",
      metric: "coaching.scale_weight",
      label: "Weight",
      values: [10, 15, 20],
      compareValues: [9, 14, 19],
      total: 15,
      additive: false,
      aggregation: "avg",
    });
    const failedFitSeries = makeSeries({
      id: "s1",
      requestId: "r1",
      metric: "coaching.scale_weight",
      label: "Sparse",
      values: [12, null, null],
      compareValues: [11, null, null],
      total: 12,
      additive: false,
      aggregation: "avg",
    });
    const bandHigh = makeSeries({
      id: "s_high",
      requestId: "r_high",
      metric: "coaching.trend_weight",
      label: "Band high",
      values: [11, 16, 21],
      compareValues: [10, 15, 20],
      total: 16,
      additive: false,
      aggregation: "avg",
    });
    const data: PlotQueryOutput = {
      dateFrom: "2030-01-01",
      dateTo: "2030-01-03",
      granularity: "day",
      compare: "previous_period",
      compareRange: { dateFrom: "2029-12-29", dateTo: "2029-12-31" },
      buckets: [
        {
          key: "2030-01-01",
          label: "Jan 1",
          start: "2030-01-01",
          end: "2030-01-01",
          isPartial: false,
        },
        {
          key: "2030-01-02",
          label: "Jan 2",
          start: "2030-01-02",
          end: "2030-01-02",
          isPartial: false,
        },
        {
          key: "2030-01-03",
          label: "Jan 3",
          start: "2030-01-03",
          end: "2030-01-03",
          isPartial: false,
        },
      ],
      series: [lineSeries, failedFitSeries, bandHigh],
      warnings: [],
    };

    // Suppress compare on visible lines (bandHigh is omitted as a band edge),
    // enable linear trend on r0, and verify failed fit on r1 is ignored.
    const overlayLegend = resolveOverlayLegendState({
      data,
      plotted: [lineSeries, failedFitSeries, bandHigh],
      trendline: "none",
      seriesDisplay: {
        r0: { showCompare: false, trendline: "linear" },
        r1: { showCompare: false, trendline: "linear" },
      },
      bandPairs: [
        {
          lowMetric: "coaching.scale_weight",
          highMetric: "coaching.trend_weight",
        },
      ],
    });
    expect(overlayLegend).toEqual({
      hasCompare: false,
      trendlines: ["linear"],
    });

    // When only sparse r1 requests linear fit (too few points), no trend key is emitted.
    const failedFitLegend = resolveOverlayLegendState({
      data,
      plotted: [failedFitSeries],
      trendline: "linear",
      seriesDisplay: { r1: { showCompare: false } },
    });
    expect(failedFitLegend).toEqual({ hasCompare: false, trendlines: [] });

    render(
      <PlotLegend
        series={[lineSeries]}
        styles={new Map([["s0", { color: "#123456", pattern: null }]])}
        layout="overlay"
        breakdownMode="amount"
        rollingLabel="7-day avg"
        showNetTotal={false}
        showCompareTotal={false}
        compareMode="previous_period"
        showOverlayCompare={overlayLegend.hasCompare}
        overlayTrendlines={overlayLegend.trendlines}
        partialBucket={null}
        dateTo="2030-01-03"
      />,
    );

    expect(screen.queryByText("Prior period")).toBeNull();
    expect(screen.getByText("Linear trend")).toBeTruthy();
  });
});
