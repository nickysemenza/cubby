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
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "Home" });
    fireEvent.keyDown(slider, { key: "Enter" });
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(focused).toEqual([2, 0]);
    expect(selected).toEqual([1]);
    expect(cleared).toBe(1);
  });
});
