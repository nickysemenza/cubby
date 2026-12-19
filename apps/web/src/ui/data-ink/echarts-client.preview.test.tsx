import { act, render, screen, waitFor } from "@testing-library/react";
import { getInstanceByDom } from "echarts/core";
import type { EChartsCoreOption } from "echarts/core";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import EChartClient from "./echarts-client";

function hasPaintedPixels(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx || canvas.width === 0 || canvas.height === 0) return false;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 4) {
    if (data[i]! > 0) return true;
  }
  return false;
}

function captureWindowErrors() {
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => {
    errors.push(`error: ${event.message || String(event.error)}`);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    errors.push(`rejection: ${String(event.reason)}`);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return {
    errors,
    cleanup() {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    },
  };
}

async function nextFrames(count = 3) {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  }
}

describe("EChartClient real ECharts browser lifecycle", () => {
  afterEach(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("renders a cold pie specialist chart and handles resize without undefined r0 errors", async () => {
    const tracker = captureWindowErrors();
    try {
      const option: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "pie",
            radius: ["55%", "85%"],
            data: [
              { name: "Alpha", value: 42 },
              { name: "Beta", value: 28 },
              { name: "Gamma", value: 30 },
            ],
          },
        ],
      };

      function Harness() {
        const [width, setWidth] = useState(360);
        return (
          <>
            <button type="button" onClick={() => setWidth(440)}>
              Widen
            </button>
            <div style={{ width, height: 220 }}>
              <EChartClient
                option={option}
                ariaLabel="Synthetic share donut"
                deferOffscreen={false}
              />
            </div>
          </>
        );
      }

      render(<Harness />);
      const plot = await screen.findByRole("img", {
        name: "Synthetic share donut",
      });

      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      const chart = getInstanceByDom(plot);
      expect(chart).toBeTruthy();

      screen.getByRole("button", { name: "Widen" }).click();
      await waitFor(() => expect(chart?.getWidth()).toBe(440));
      await nextFrames(3);

      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("renders a cold boxplot specialist chart and handles resize without undefined ends errors", async () => {
    const tracker = captureWindowErrors();
    try {
      const option: EChartsCoreOption = {
        animation: false,
        grid: { top: 16, right: 16, bottom: 24, left: 36 },
        xAxis: { type: "category", data: ["2024", "2025", "2026"] },
        yAxis: { type: "value", min: 0, max: 10 },
        series: [
          {
            type: "boxplot",
            data: [
              [2, 4, 5, 7, 9],
              [1, 3, 6, 8, 9],
              [3, 5, 6, 7, 10],
            ],
          },
        ],
      };

      function Harness() {
        const [width, setWidth] = useState(380);
        return (
          <>
            <button type="button" onClick={() => setWidth(460)}>
              Resize boxplot
            </button>
            <div style={{ width, height: 220 }}>
              <EChartClient
                option={option}
                ariaLabel="Synthetic boxplot"
                deferOffscreen={false}
              />
            </div>
          </>
        );
      }

      render(<Harness />);
      const plot = await screen.findByRole("img", {
        name: "Synthetic boxplot",
      });

      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      const chart = getInstanceByDom(plot);
      expect(chart).toBeTruthy();

      screen.getByRole("button", { name: "Resize boxplot" }).click();
      await waitFor(() => expect(chart?.getWidth()).toBe(460));
      await nextFrames(3);

      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("renders a cold sankey specialist chart and handles resize without undefined width errors", async () => {
    const tracker = captureWindowErrors();
    try {
      const option: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "sankey",
            left: 8,
            right: 8,
            top: 8,
            bottom: 8,
            data: [
              { name: "Source A" },
              { name: "Stage B" },
              { name: "Target C" },
            ],
            links: [
              { source: "Source A", target: "Stage B", value: 12 },
              { source: "Stage B", target: "Target C", value: 12 },
            ],
          },
        ],
      };

      function Harness() {
        const [width, setWidth] = useState(400);
        return (
          <>
            <button type="button" onClick={() => setWidth(480)}>
              Resize sankey
            </button>
            <div style={{ width, height: 240 }}>
              <EChartClient
                option={option}
                ariaLabel="Synthetic flow"
                deferOffscreen={false}
              />
            </div>
          </>
        );
      }

      render(<Harness />);
      const plot = await screen.findByRole("img", { name: "Synthetic flow" });

      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      const chart = getInstanceByDom(plot);
      expect(chart).toBeTruthy();

      screen.getByRole("button", { name: "Resize sankey" }).click();
      await waitFor(() => expect(chart?.getWidth()).toBe(480));
      await nextFrames(3);

      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("safely upgrades a pre-existing line instance when switching to a newly registered specialist", async () => {
    const tracker = captureWindowErrors();
    try {
      const lineOption: EChartsCoreOption = {
        animation: false,
        xAxis: { type: "category", data: ["A", "B", "C"] },
        yAxis: { type: "value" },
        series: [{ type: "line", data: [10, 20, 15] }],
      };
      const treemapOption: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "treemap",
            data: [
              { name: "Group 1", value: 40 },
              { name: "Group 2", value: 60 },
            ],
          },
        ],
      };
      const sunburstOption: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "sunburst",
            data: [
              {
                name: "Root",
                children: [
                  { name: "Leaf A", value: 10 },
                  { name: "Leaf B", value: 20 },
                ],
              },
            ],
          },
        ],
      };

      const view = render(
        <div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={lineOption}
              ariaLabel="Primary switchable"
              deferOffscreen={false}
            />
          </div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={lineOption}
              ariaLabel="Secondary switchable"
              deferOffscreen={false}
            />
          </div>
        </div>,
      );

      const primary = await screen.findByRole("img", {
        name: "Primary switchable",
      });
      const secondary = await screen.findByRole("img", {
        name: "Secondary switchable",
      });

      await waitFor(() => {
        expect(getInstanceByDom(primary)).toBeTruthy();
        expect(getInstanceByDom(secondary)).toBeTruthy();
      });

      // Primary loads treemap (registering treemap after Secondary was already initialized).
      // Secondary switches directly to an unloaded sunburst specialist.
      view.rerender(
        <div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={treemapOption}
              ariaLabel="Primary switchable"
              deferOffscreen={false}
            />
          </div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={sunburstOption}
              ariaLabel="Secondary switchable"
              deferOffscreen={false}
            />
          </div>
        </div>,
      );

      await waitFor(() => {
        const primaryChart = getInstanceByDom(primary);
        const secondaryChart = getInstanceByDom(secondary);
        expect(primaryChart?.getOption().series).toMatchObject([
          { type: "treemap" },
        ]);
        expect(secondaryChart?.getOption().series).toMatchObject([
          { type: "sunburst" },
        ]);
      });

      // Now Secondary switches to treemap — already globally loaded by Primary,
      // but AFTER Secondary's original line instance had been initialized.
      view.rerender(
        <div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={treemapOption}
              ariaLabel="Primary switchable"
              deferOffscreen={false}
            />
          </div>
          <div style={{ width: 360, height: 200 }}>
            <EChartClient
              option={treemapOption}
              ariaLabel="Secondary switchable"
              deferOffscreen={false}
            />
          </div>
        </div>,
      );

      await waitFor(() => {
        const secondaryChart = getInstanceByDom(secondary);
        expect(secondaryChart?.getOption().series).toMatchObject([
          { type: "treemap" },
        ]);
        const canvas = secondary.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      await nextFrames(3);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("preserves dataZoom across cursor, pin, highlight, repeated renders and hide/show without replacing the chart", async () => {
    const tracker = captureWindowErrors();
    try {
      const option: EChartsCoreOption = {
        animation: false,
        tooltip: { trigger: "axis" },
        axisPointer: { type: "line" },
        dataZoom: [{ type: "inside", start: 0, end: 100 }],
        xAxis: {
          type: "category",
          data: ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8"],
        },
        yAxis: { type: "value" },
        series: [{ type: "bar", data: [4, 7, 3, 9, 5, 8, 6, 10] }],
      };

      const zoomEvents: Array<{ start?: number; end?: number }> = [];

      const view = render(
        <div style={{ width: 420, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend"
            deferOffscreen={false}
            activeBucketIndex={null}
            cursorLocked={false}
            onDataZoom={(e) => zoomEvents.push(e)}
          />
        </div>,
      );

      const plot = await screen.findByRole("img", { name: "Zoomable trend" });
      await waitFor(() => expect(getInstanceByDom(plot)).toBeTruthy());
      const initialChart = getInstanceByDom(plot)!;

      // Apply a zoom window.
      initialChart.dispatchAction({ type: "dataZoom", start: 25, end: 75 });
      await waitFor(() => expect(zoomEvents.length).toBeGreaterThan(0));

      const readZoom = () => {
        const dz = (
          initialChart.getOption().dataZoom as
            | Array<{ start?: number; end?: number }>
            | undefined
        )?.[0];
        return { start: dz?.start, end: dz?.end };
      };
      expect(readZoom()).toEqual({ start: 25, end: 75 });

      // Cursor move, pin/unpin, highlight targets, and repeated renders keep the same instance and zoom window.
      view.rerender(
        <div style={{ width: 420, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend"
            deferOffscreen={false}
            activeBucketIndex={3}
            cursorLocked={true}
            highlightTargets={[{ seriesIndex: 0, dataIndex: 3 }]}
            onDataZoom={(e) => zoomEvents.push(e)}
          />
        </div>,
      );
      await waitFor(() =>
        expect(initialChart.getOption().axisPointer).toMatchObject([
          { triggerOn: "none" },
        ]),
      );
      expect(getInstanceByDom(plot)).toBe(initialChart);
      expect(readZoom()).toEqual({ start: 25, end: 75 });

      // Document hide -> unhide + repeated render keeps the same instance and zoom window.
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      view.rerender(
        <div style={{ width: 420, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend"
            deferOffscreen={false}
            activeBucketIndex={4}
            cursorLocked={false}
            highlightTargets={null}
            onDataZoom={(e) => zoomEvents.push(e)}
          />
        </div>,
      );
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await waitFor(() =>
        expect(initialChart.getOption().axisPointer).toMatchObject([
          { triggerOn: "mousemove|click" },
        ]),
      );
      expect(getInstanceByDom(plot)).toBe(initialChart);
      expect(readZoom()).toEqual({ start: 25, end: 75 });

      // Hide container via display:none, then show again and remount cleanly.
      view.rerender(
        <div style={{ display: "none", width: 420, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend"
            deferOffscreen={false}
            activeBucketIndex={4}
            cursorLocked={false}
          />
        </div>,
      );
      await nextFrames(2);
      view.rerender(
        <div style={{ width: 460, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend"
            deferOffscreen={false}
            activeBucketIndex={4}
            cursorLocked={false}
          />
        </div>,
      );
      await waitFor(() => expect(initialChart.getWidth()).toBe(460));
      expect(getInstanceByDom(plot)).toBe(initialChart);
      expect(readZoom()).toEqual({ start: 25, end: 75 });

      // Unmount and remount cleanly.
      view.unmount();
      expect(initialChart.isDisposed()).toBe(true);

      render(
        <div style={{ width: 420, height: 220 }}>
          <EChartClient
            option={option}
            ariaLabel="Zoomable trend remounted"
            deferOffscreen={false}
            activeBucketIndex={2}
          />
        </div>,
      );
      const remounted = await screen.findByRole("img", {
        name: "Zoomable trend remounted",
      });
      await waitFor(() => {
        const canvas = remounted.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      await nextFrames(2);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("handles initial activeBucketIndex and highlightTargets safely while a specialist loads", async () => {
    const tracker = captureWindowErrors();
    try {
      const treeOption: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "tree",
            data: [
              {
                name: "Root",
                children: [{ name: "Branch A" }, { name: "Branch B" }],
              },
            ],
          },
        ],
      };

      render(
        <div style={{ width: 380, height: 220 }}>
          <EChartClient
            option={treeOption}
            ariaLabel="Synthetic hierarchy"
            deferOffscreen={false}
            activeBucketIndex={0}
            highlightTargets={[{ seriesIndex: 0, dataIndex: 0 }]}
          />
        </div>,
      );

      const plot = await screen.findByRole("img", {
        name: "Synthetic hierarchy",
      });
      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      await nextFrames(2);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("applies visualMap encoding when upgrading a line chart to a cold heatmap with visualMap", async () => {
    const tracker = captureWindowErrors();
    try {
      const lineOption: EChartsCoreOption = {
        animation: false,
        xAxis: { type: "category", data: ["A", "B"] },
        yAxis: { type: "value" },
        series: [{ type: "line", data: [1, 2] }],
      };
      const heatmapOption: EChartsCoreOption = {
        animation: false,
        grid: { left: 0, right: 0, top: 0, bottom: 0 },
        xAxis: { type: "category", data: ["Left", "Right"], show: false },
        yAxis: { type: "category", data: ["Row"], show: false },
        visualMap: {
          min: 0,
          max: 100,
          show: false,
          inRange: { color: ["#ff0000", "#0000ff"] },
        },
        series: [
          {
            type: "heatmap",
            data: [
              [0, 0, 0],
              [1, 0, 100],
            ],
          },
        ],
      };

      const view = render(
        <div style={{ width: 200, height: 100 }}>
          <EChartClient
            option={lineOption}
            ariaLabel="Heat upgrade"
            deferOffscreen={false}
          />
        </div>,
      );

      const plot = await screen.findByRole("img", { name: "Heat upgrade" });
      await waitFor(() => expect(getInstanceByDom(plot)).toBeTruthy());

      view.rerender(
        <div style={{ width: 200, height: 100 }}>
          <EChartClient
            option={heatmapOption}
            ariaLabel="Heat upgrade"
            deferOffscreen={false}
          />
        </div>,
      );

      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        const ctx = canvas?.getContext("2d");
        if (!canvas || !ctx || canvas.width === 0 || canvas.height === 0) {
          throw new Error("Missing canvas");
        }
        const left = ctx.getImageData(
          Math.floor(canvas.width * 0.25),
          Math.floor(canvas.height * 0.5),
          1,
          1,
        ).data;
        const right = ctx.getImageData(
          Math.floor(canvas.width * 0.75),
          Math.floor(canvas.height * 0.5),
          1,
          1,
        ).data;
        // Left cell should be red (high R, low B); right cell should be blue (low R, high B).
        expect(left[0]).toBeGreaterThan(200);
        expect(left[2]).toBeLessThan(50);
        expect(right[2]).toBeGreaterThan(200);
        expect(right[0]).toBeLessThan(50);
      });

      await nextFrames(2);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });

  it("recovers cleanly when initially mounted inside a display:none container", async () => {
    const tracker = captureWindowErrors();
    try {
      const option: EChartsCoreOption = {
        animation: false,
        series: [
          {
            type: "pie",
            radius: ["50%", "85%"],
            data: [
              { name: "One", value: 60 },
              { name: "Two", value: 40 },
            ],
          },
        ],
      };

      const view = render(
        <div style={{ display: "none", width: 320, height: 200 }}>
          <EChartClient
            option={option}
            ariaLabel="Initially hidden pie"
            deferOffscreen={false}
          />
        </div>,
      );

      await nextFrames(2);

      view.rerender(
        <div style={{ width: 320, height: 200 }}>
          <EChartClient
            option={option}
            ariaLabel="Initially hidden pie"
            deferOffscreen={false}
          />
        </div>,
      );

      const plot = await screen.findByRole("img", {
        name: "Initially hidden pie",
      });
      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas).toBeTruthy();
        expect(hasPaintedPixels(canvas!)).toBe(true);
      });

      await nextFrames(2);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });
});
