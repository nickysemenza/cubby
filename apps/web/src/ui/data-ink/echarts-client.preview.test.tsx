import { act, render, screen, waitFor } from "@testing-library/react";
import { getInstanceByDom } from "echarts/core";
import type { EChartsCoreOption } from "echarts/core";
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

  it.each([
    {
      name: "pie",
      option: {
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
      },
    },
    {
      name: "boxplot",
      option: {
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
      },
    },
    {
      name: "sankey",
      option: {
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
      },
    },
  ])(
    "paints a cold $name chart and resizes without layout errors",
    async ({ name, option }) => {
      const tracker = captureWindowErrors();
      try {
        const view = (width: number) => (
          <div style={{ width, height: 240 }}>
            <EChartClient
              option={option}
              ariaLabel={name}
              deferOffscreen={false}
            />
          </div>
        );
        const { rerender } = render(view(360));
        const plot = await screen.findByRole("img", { name });
        const assertPainted = () => {
          const canvas = plot.querySelector("canvas");
          expect(canvas && hasPaintedPixels(canvas)).toBe(true);
        };
        await waitFor(assertPainted);
        const chart = getInstanceByDom(plot);
        rerender(view(480));
        await waitFor(() => expect(chart?.getWidth()).toBe(480));
        await nextFrames();
        assertPainted();
        expect(tracker.errors).toEqual([]);
      } finally {
        tracker.cleanup();
      }
    },
  );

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

  it("keeps every bar column painted after sweeping synchronized activeBucketIndex across buckets", async () => {
    const tracker = captureWindowErrors();
    try {
      const count = 51;
      const labels = Array.from({ length: count }, (_, i) => `M${i + 1}`);
      const values = Array.from(
        { length: count },
        (_, i) => 7000 + ((i * 733) % 5000),
      );
      const option: EChartsCoreOption = {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 56, right: 20, top: 10, bottom: 8, containLabel: false },
        tooltip: {
          trigger: "axis",
          showContent: false,
          axisPointer: {
            type: "line",
            snap: true,
            lineStyle: {
              color: "rgb(28, 36, 30)",
              opacity: 0.4,
              width: 1,
              type: "solid",
            },
            label: {
              show: true,
              backgroundColor: "rgb(255, 255, 255)",
              borderColor: "rgb(226, 230, 222)",
              borderWidth: 1,
              borderRadius: 3,
              padding: [2, 5],
              color: "rgb(28, 36, 30)",
              fontSize: 10,
            },
          },
        },
        xAxis: {
          type: "category",
          data: labels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: false },
        },
        yAxis: {
          type: "value",
          min: 0,
          max: 15000,
          splitNumber: 3,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: {
            lineStyle: { color: "rgb(226, 230, 222)", width: 1, type: [2, 3] },
          },
        },
        series: [
          {
            id: "s0",
            name: "Steps",
            type: "bar",
            barMaxWidth: 28,
            itemStyle: {
              color: "rgb(39, 88, 173)",
              borderColor: "rgb(255, 255, 255)",
              borderWidth: 1,
              opacity: 0.35,
              borderRadius: [4, 4, 2, 2],
            },
            emphasis: {
              focus: "self",
              itemStyle: {
                borderColor: "rgb(28, 36, 30)",
                borderWidth: 1.5,
              },
            },
            blur: {
              itemStyle: { opacity: 0.28 },
            },
            data: values.map((v) => ({ value: v })),
          },
          {
            id: "s0__trend",
            name: "Steps (3m avg)",
            type: "line",
            silent: true,
            smooth: 0.2,
            showSymbol: false,
            connectNulls: false,
            z: 8,
            lineStyle: { color: "rgb(39, 88, 173)", width: 2.25 },
            itemStyle: { color: "rgb(39, 88, 173)" },
            data: values,
          },
        ],
      };

      const renderAt = (activeBucketIndex: number | null) => (
        <div style={{ width: 920, height: 112 }}>
          <EChartClient
            option={option}
            ariaLabel="Synced steps lane"
            deferOffscreen={false}
            brushSelect={true}
            activeBucketIndex={activeBucketIndex}
          />
        </div>
      );

      const view = render(renderAt(null));
      const plot = await screen.findByRole("img", {
        name: "Synced steps lane",
      });
      await waitFor(() => {
        const canvas = plot.querySelector("canvas");
        expect(canvas && hasPaintedPixels(canvas)).toBe(true);
      });
      const chart = getInstanceByDom(plot)!;

      const missingColumns = () => {
        const canvases = Array.from(plot.querySelectorAll("canvas"));
        const dpr = canvases[0]!.width / chart.getWidth();
        const missing: number[] = [];
        for (let i = 0; i < count; i++) {
          const x = Math.round(
            chart.convertToPixel({ xAxisIndex: 0 }, i) * dpr,
          );
          const yTop = Math.round(
            chart.convertToPixel({ yAxisIndex: 0 }, values[i]! * 0.5) * dpr,
          );
          const yBot = Math.round(
            chart.convertToPixel({ yAxisIndex: 0 }, values[i]! * 0.15) * dpr,
          );
          let hasBlue = false;
          for (const canvas of canvases) {
            const ctx = canvas.getContext("2d")!;
            const { data } = ctx.getImageData(
              Math.max(0, x - 1),
              Math.min(yTop, yBot),
              3,
              Math.max(1, Math.abs(yBot - yTop)),
            );
            for (let p = 0; p < data.length; p += 4) {
              const [red, green, blue, alpha] = data.subarray(p, p + 4);
              if (
                alpha! > 20 &&
                blue! > 100 &&
                blue! > red! + 20 &&
                blue! > green! + 20
              ) {
                hasBlue = true;
                break;
              }
            }
            if (hasBlue) break;
          }
          if (!hasBlue) missing.push(i);
        }
        return missing;
      };

      await nextFrames(3);
      expect(missingColumns()).toEqual([]);

      // Sweep activeBucketIndex across the chart like hovering a sibling lane.
      const worstMissing: Array<{ idx: number | null; missing: number[] }> = [];
      for (const idx of [
        5,
        6,
        7,
        8,
        9,
        10,
        11,
        12,
        13,
        14,
        15,
        22,
        23,
        24,
        30,
        31,
        32,
        null,
      ]) {
        view.rerender(renderAt(idx));
        await nextFrames(1);
        const m = missingColumns();
        if (m.length > 0) worstMissing.push({ idx, missing: m });
      }

      expect(worstMissing).toEqual([]);
      expect(tracker.errors).toEqual([]);
    } finally {
      tracker.cleanup();
    }
  });
});
