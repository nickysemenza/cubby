import { act, fireEvent, render } from "@testing-library/react";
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

import EChartClient from "./echarts-client";
import type {
  EChartSpecialistKey,
  EChartSpecialistLoader,
} from "./echarts-specialists";

function createControllableSpecialistLoader() {
  const loaded = new Set<EChartSpecialistKey>();
  const pending = new Map<
    EChartSpecialistKey,
    {
      resolve: () => void;
      reject: (err: Error) => void;
      promise: Promise<void>;
    }
  >();
  const loadCalls: EChartSpecialistKey[][] = [];

  const loader: EChartSpecialistLoader = {
    hasLoaded(keys) {
      return keys.every((k) => loaded.has(k));
    },
    load(keys) {
      const missing = keys.filter((k) => !loaded.has(k));
      loadCalls.push([...missing]);
      if (missing.length === 0) return Promise.resolve();
      return Promise.all(
        missing.map((key) => {
          const existing = pending.get(key);
          if (existing) return existing.promise;
          let resolveLoad!: () => void;
          let rejectLoad!: (err: Error) => void;
          const promise = new Promise<void>((resolve, reject) => {
            resolveLoad = () => {
              loaded.add(key);
              pending.delete(key);
              resolve();
            };
            rejectLoad = (err: Error) => {
              pending.delete(key);
              reject(err);
            };
          });
          pending.set(key, {
            resolve: resolveLoad,
            reject: rejectLoad,
            promise,
          });
          return promise;
        }),
      ).then(() => undefined);
    },
  };

  return {
    loader,
    loadCalls,
    resolve(key: EChartSpecialistKey) {
      const entry = pending.get(key);
      if (!entry) throw new Error(`No pending load for ${key}`);
      entry.resolve();
    },
    reject(key: EChartSpecialistKey, message = "chunk load failed") {
      const entry = pending.get(key);
      if (!entry) throw new Error(`No pending load for ${key}`);
      entry.reject(new Error(message));
    },
  };
}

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

function stubMatchMedia(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return matches;
    },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  return {
    setMatches(next: boolean) {
      matches = next;
      act(() => {
        for (const cb of listeners) cb();
      });
    },
  };
}

function createIntersectionObserverMock() {
  let callback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null =
    null;
  class FakeIntersectionObserver {
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      callback = cb;
    }
    observe = vi.fn();
    disconnect = vi.fn();
    unobserve = vi.fn();
  }
  return {
    FakeIntersectionObserver,
    trigger(isIntersecting: boolean) {
      act(() => {
        callback?.([{ isIntersecting }]);
      });
    },
  };
}

describe("EChartClient rendering lifecycle", () => {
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
    stubMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("enables dirty-rect canvas rendering and avoids option replacement or reinit on cursor and pin", () => {
    const option = {
      xAxis: { type: "category", data: ["Jan", "Feb", "Mar"] },
      yAxis: { type: "value" },
      series: [{ type: "line", data: [10, 20, 30] }],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Monthly trend"
        activeBucketIndex={null}
        cursorLocked={false}
      />,
    );

    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]!.opts).toEqual({
      renderer: "canvas",
      useDirtyRect: true,
    });
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption.mock.calls[0]![1]).toEqual({ notMerge: true });

    // Moving cursor across buckets performs zero setOption calls and zero reinits.
    chart.setOption.mockClear();
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Monthly trend"
        activeBucketIndex={1}
        cursorLocked={false}
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(chart.dispatchAction).toHaveBeenCalledWith({
      type: "showTip",
      x: 24,
      y: 100,
    });

    // Pinning updates ONLY axisPointer.triggerOn via lightweight merge (no notMerge: true).
    chart.dispatchAction.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Monthly trend"
        activeBucketIndex={1}
        cursorLocked={true}
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption).toHaveBeenCalledWith({
      axisPointer: { triggerOn: "none" },
    });
    expect(chart.dispatchAction).not.toHaveBeenCalled();

    // Unpinning restores default triggerOn via lightweight merge.
    chart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={option}
        ariaLabel="Monthly trend"
        activeBucketIndex={1}
        cursorLocked={false}
      />,
    );
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption).toHaveBeenCalledWith({
      axisPointer: { triggerOn: "mousemove|click" },
    });
  });

  it("defers offscreen initialization and updates, then reactivates safely without reinit", () => {
    const io = createIntersectionObserverMock();
    vi.stubGlobal("IntersectionObserver", io.FakeIntersectionObserver);

    const optionA = { series: [{ type: "bar", data: [1, 2, 3] }] };
    const optionB = { series: [{ type: "bar", data: [4, 5, 6] }] };

    const view = render(
      <EChartClient
        initChart={initChart}
        option={optionA}
        ariaLabel="Offscreen chart"
      />,
    );

    expect(initCalls).toHaveLength(0);
    expect(
      view.container.querySelector('[data-echart-deferred="true"]'),
    ).not.toBeNull();

    io.trigger(true);
    expect(initCalls).toHaveLength(1);
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    chart.setOption.mockClear();
    io.trigger(false);
    expect(chart.dispose).not.toHaveBeenCalled();
    view.rerender(
      <EChartClient
        initChart={initChart}
        option={optionB}
        ariaLabel="Offscreen chart"
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();

    io.trigger(true);
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    chart.setOption.mockClear();
    io.trigger(false);
    io.trigger(true);
    expect(chart.setOption).not.toHaveBeenCalled();
  });

  it("pauses updates while document is hidden and flushes on visibilitychange", () => {
    const optionA = { series: [{ type: "line", data: [1, 2] }] };
    const optionB = { series: [{ type: "line", data: [2, 3] }] };

    const view = render(
      <EChartClient
        initChart={initChart}
        option={optionA}
        ariaLabel="Visibility chart"
      />,
    );
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    chart.setOption.mockClear();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    view.rerender(
      <EChartClient
        initChart={initChart}
        option={optionB}
        ariaLabel="Visibility chart"
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(initCalls).toHaveLength(1);
  });

  it("reacts to reduced motion, wires aria-describedby/decal, and supports keyboard navigation", () => {
    const media = stubMatchMedia(false);
    const focused: number[] = [];
    const selected: number[] = [];
    let cleared = 0;

    const view = render(
      <EChartClient
        initChart={initChart}
        option={{ series: [{ type: "bar", data: [5, 10, 15] }] }}
        ariaLabel="Quarterly totals"
        ariaDescription="Three quarters from 5 to 15."
        decal
        activeBucketIndex={1}
        onBucketFocus={(idx) => focused.push(idx)}
        keyboardNavigation={{
          bucketCount: 3,
          describeBucket: (idx) => `Q${idx + 1} value`,
          onSelectBucket: (idx) => selected.push(idx),
          onClear: () => cleared++,
        }}
      />,
    );

    const img = view.getByRole("img", { name: "Quarterly totals" });
    const descId = img.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toBe(
      "Three quarters from 5 to 15.",
    );

    const chart = instances[0]!;
    const firstOpt = chart.setOption.mock.calls[0]![0] as {
      animation?: boolean;
      aria?: {
        enabled?: boolean;
        decal?: { show?: boolean };
        label?: { enabled?: boolean };
      };
    };
    expect(firstOpt.aria?.enabled).toBe(true);
    expect(firstOpt.aria?.decal?.show).toBe(true);
    expect(firstOpt.aria?.label?.enabled).toBe(false);
    expect(firstOpt.animation).toBeUndefined();

    media.setMatches(true);
    const reducedOpt = chart.setOption.mock.calls.at(-1)![0] as {
      animation?: boolean;
    };
    expect(reducedOpt.animation).toBe(false);

    const slider = view.getByRole("slider", { name: "Quarterly totals" });
    expect(slider.getAttribute("aria-valuetext")).toBe("Q2 value");
    const sliderDescId = slider.getAttribute("aria-describedby");
    expect(sliderDescId).toBeTruthy();
    const sliderDesc = document.getElementById(sliderDescId!);
    expect(sliderDesc?.textContent).toBe("Q2 value");
    expect(sliderDesc).not.toHaveAttribute("aria-live");
    fireEvent.focus(slider);
    expect(sliderDesc).toHaveAttribute("aria-live", "polite");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "Home" });
    fireEvent.keyDown(slider, { key: "Enter" });
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(focused).toEqual([2, 0]);
    expect(selected).toEqual([1]);
    expect(cleared).toBe(1);
  });

  it("keeps common canvas charts synchronous and recreates an existing instance once when upgrading to a newly registered specialist", async () => {
    const specialists = createControllableSpecialistLoader();
    const lineOption = {
      xAxis: { type: "category", data: ["Jan", "Feb"] },
      yAxis: { type: "value" },
      series: [{ type: "line", data: [1, 2] }],
    };
    const heatmapOption = {
      visualMap: { min: 0, max: 10 },
      series: [{ type: "heatmap", data: [[0, 0, 5]] }],
    };
    const heatmapOption2 = {
      visualMap: { min: 0, max: 20 },
      series: [{ type: "heatmap", data: [[0, 0, 15]] }],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={lineOption}
        ariaLabel="Trend"
      />,
    );

    // Common chart: synchronous init + setOption, zero specialist loads.
    expect(initCalls).toHaveLength(1);
    expect(specialists.loadCalls).toEqual([]);
    const initialChart = instances[0]!;
    expect(initialChart.setOption).toHaveBeenCalledTimes(1);

    // Switch to heatmap + visualMap: waits for specialist load before replacing the
    // stale Scheduler instance, then applies once.
    initialChart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={heatmapOption}
        ariaLabel="Matrix"
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(initialChart.dispose).not.toHaveBeenCalled();
    expect(initialChart.setOption).not.toHaveBeenCalled();
    expect(specialists.loadCalls).toHaveLength(1);
    expect([...specialists.loadCalls[0]!].sort()).toEqual([
      "heatmap",
      "visualMap",
    ]);

    await act(async () => {
      specialists.resolve("heatmap");
      specialists.resolve("visualMap");
    });

    expect(initialChart.dispose).toHaveBeenCalledTimes(1);
    expect(initCalls).toHaveLength(2);
    const upgradedChart = instances[1]!;
    expect(upgradedChart.setOption).toHaveBeenCalledTimes(1);
    expect(upgradedChart.setOption.mock.calls[0]![0]).toMatchObject({
      series: [{ type: "heatmap" }],
    });

    // Subsequent heatmap update is synchronous with no additional specialist load or reinit.
    upgradedChart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={heatmapOption2}
        ariaLabel="Matrix"
      />,
    );
    expect(initCalls).toHaveLength(2);
    expect(specialists.loadCalls).toHaveLength(1);
    expect(upgradedChart.setOption).toHaveBeenCalledTimes(1);
  });

  it("loads the SVG renderer specialist before initChart without reinitializing", async () => {
    const specialists = createControllableSpecialistLoader();
    const sparkOption = {
      series: [{ type: "line", data: [1, 3, 2] }],
    };

    render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        renderer="svg"
        option={sparkOption}
        ariaLabel="Sparkline"
      />,
    );

    expect(initCalls).toHaveLength(0);
    expect(specialists.loadCalls).toEqual([["svg"]]);

    await act(async () => {
      specialists.resolve("svg");
    });

    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]!.opts).toEqual({
      renderer: "svg",
      useDirtyRect: false,
    });
    expect(instances[0]!.setOption).toHaveBeenCalledTimes(1);
  });

  it("preserves offscreen deferral and visibility pausing while loading specialists before initChart", async () => {
    const io = createIntersectionObserverMock();
    vi.stubGlobal("IntersectionObserver", io.FakeIntersectionObserver);
    const specialists = createControllableSpecialistLoader();
    const boxplotOption = {
      series: [{ type: "boxplot", data: [[1, 2, 3, 4, 5]] }],
    };

    render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={boxplotOption}
        ariaLabel="Rating distribution"
      />,
    );

    // Offscreen: neither initChart nor specialistLoader is triggered.
    expect(initCalls).toHaveLength(0);
    expect(specialists.loadCalls).toEqual([]);

    // Enters viewport: begins boxplot load before calling initChart so the
    // ECharts Scheduler snapshots boxplot's layout handler on first init.
    io.trigger(true);
    expect(initCalls).toHaveLength(0);
    expect(specialists.loadCalls).toEqual([["boxplot"]]);

    // Document becomes hidden before boxplot finishes loading.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await act(async () => {
      specialists.resolve("boxplot");
    });
    // Must not initChart or call setOption while hidden.
    expect(initCalls).toHaveLength(0);

    // Tab becomes visible again: mounts once synchronously with already-loaded specialist.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(initCalls).toHaveLength(1);
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption.mock.calls[0]![0]).toMatchObject({
      series: [{ type: "boxplot" }],
    });
  });

  it("discards stale async specialist resolutions across rapid option switches and unmount", async () => {
    const specialists = createControllableSpecialistLoader();
    const heatmapOption = {
      series: [{ type: "heatmap", data: [[0, 0, 1]] }],
    };
    const boxplotOption = {
      series: [{ type: "boxplot", data: [[1, 2, 3, 4, 5]] }],
    };
    const lineOption = {
      series: [{ type: "line", data: [10, 20] }],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={heatmapOption}
        ariaLabel="Race chart"
      />,
    );
    expect(initCalls).toHaveLength(0);

    // Switch to boxplot while heatmap is still pending.
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={boxplotOption}
        ariaLabel="Race chart"
      />,
    );

    // Boxplot resolves first -> initializes once and renders boxplot.
    await act(async () => {
      specialists.resolve("boxplot");
    });
    expect(initCalls).toHaveLength(1);
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption.mock.calls[0]![0]).toMatchObject({
      series: [{ type: "boxplot" }],
    });

    // Stale heatmap resolves afterwards -> must be ignored.
    await act(async () => {
      specialists.resolve("heatmap");
    });
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    // Switch to another unloaded specialist (sankey), then immediately to common line.
    const sankeyOption = {
      series: [{ type: "sankey", data: [], links: [] }],
    };
    chart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={sankeyOption}
        ariaLabel="Race chart"
      />,
    );
    expect(chart.setOption).not.toHaveBeenCalled();

    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={lineOption}
        ariaLabel="Race chart"
      />,
    );
    // Common line renders synchronously on the same instance without reinit.
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).toHaveBeenCalledTimes(1);
    expect(chart.setOption.mock.calls[0]![0]).toMatchObject({
      series: [{ type: "line" }],
    });

    // Stale sankey resolves later -> ignored.
    await act(async () => {
      specialists.resolve("sankey");
    });
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    // Unmount while a new specialist (treemap) is in flight -> no throw, no reinit, no setOption.
    const treemapOption = {
      series: [{ type: "treemap", data: [] }],
    };
    chart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={treemapOption}
        ariaLabel="Race chart"
      />,
    );
    view.unmount();
    await act(async () => {
      specialists.resolve("treemap");
    });
    expect(initCalls).toHaveLength(1);
    expect(chart.setOption).not.toHaveBeenCalled();
  });

  it("recreates a pre-existing instance when a sibling registered a specialist after its init and applies latest cursorLocked after async load", async () => {
    const specialists = createControllableSpecialistLoader();
    const lineOption = {
      series: [{ type: "line", data: [1, 2] }],
    };
    const pieOption = {
      series: [{ type: "pie", data: [{ name: "A", value: 1 }] }],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={lineOption}
        ariaLabel="Shared loader chart"
        cursorLocked={false}
      />,
    );
    expect(initCalls).toHaveLength(1);
    const first = instances[0]!;

    // Simulate another chart loading `pie` after this chart was initialized.
    const siblingLoad = specialists.loader.load(["pie"]);
    await act(async () => {
      specialists.resolve("pie");
      await siblingLoad;
    });

    // Now this chart switches to `pie`: already globally loaded, but NOT present
    // when `first` was initialized, so it must recreate once.
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={pieOption}
        ariaLabel="Shared loader chart"
        cursorLocked={false}
      />,
    );
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(initCalls).toHaveLength(2);
    expect(instances[1]!.setOption).toHaveBeenCalledTimes(1);

    // Cold specialist chart that toggles cursorLocked while loading applies the latest lock state.
    const sankeyOption = {
      series: [{ type: "sankey", data: [], links: [] }],
    };
    const coldView = render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={sankeyOption}
        ariaLabel="Cold locked chart"
        cursorLocked={false}
      />,
    );
    expect(initCalls).toHaveLength(2);
    coldView.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={sankeyOption}
        ariaLabel="Cold locked chart"
        cursorLocked={true}
      />,
    );
    await act(async () => {
      specialists.resolve("sankey");
    });
    expect(initCalls).toHaveLength(3);
    expect(instances[2]!.setOption.mock.calls[0]![0]).toMatchObject({
      axisPointer: { triggerOn: "none" },
    });
  });

  it("renders an accessible fallback when a specialist fails to load and recovers cleanly without reinit", async () => {
    const specialists = createControllableSpecialistLoader();
    const lineOption = {
      series: [{ type: "line", data: [1, 2, 3] }],
    };
    const heatmapOption = {
      series: [{ type: "heatmap", data: [[0, 0, 4]] }],
    };

    const view = render(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={lineOption}
        ariaLabel="Activity matrix"
      />,
    );
    const chart = instances[0]!;
    expect(chart.setOption).toHaveBeenCalledTimes(1);

    // Switch to heatmap and fail its specialist chunk load.
    chart.setOption.mockClear();
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={heatmapOption}
        ariaLabel="Activity matrix"
      />,
    );
    await act(async () => {
      specialists.reject("heatmap", "network error");
    });

    expect(chart.setOption).not.toHaveBeenCalled();
    const fallback = view.container.querySelector(
      '[data-echart-fallback="specialist-error"]',
    );
    expect(fallback).not.toBeNull();
    expect(fallback?.tagName).toBe("OUTPUT");
    expect(fallback?.textContent).toContain(
      "Activity matrix is currently unavailable.",
    );

    // Switching back to the same working lineOption clears the fallback without reinit.
    view.rerender(
      <EChartClient
        initChart={initChart}
        specialistLoader={specialists.loader}
        option={lineOption}
        ariaLabel="Activity matrix"
      />,
    );
    expect(initCalls).toHaveLength(1);
    expect(
      view.container.querySelector('[data-echart-fallback="specialist-error"]'),
    ).toBeNull();
  });
});
