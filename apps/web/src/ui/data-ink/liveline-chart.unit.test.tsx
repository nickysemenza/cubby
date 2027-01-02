import { act, fireEvent, render } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { LivelineCard, retainLivelinePoints } from "./liveline-chart";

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

describe("retainLivelinePoints", () => {
  it("bounds points to window lookback plus left anchor and hard maxPoints cap without mutating", () => {
    const input = [
      { time: 100, value: 1 },
      { time: 140, value: 2 },
      { time: 155, value: 3 },
      { time: 170, value: 4 },
      { time: 200, value: 5 },
    ];
    const snapshot = structuredClone(input);

    expect(retainLivelinePoints(input, { windowSecs: 30 })).toEqual([
      { time: 140, value: 2 },
      { time: 155, value: 3 },
      { time: 170, value: 4 },
      { time: 200, value: 5 },
    ]);
    expect(input).toEqual(snapshot);

    expect(retainLivelinePoints(input, { maxPoints: 2 })).toEqual([
      { time: 170, value: 4 },
      { time: 200, value: 5 },
    ]);
  });
});

describe("LivelineCard lifecycle and accessibility", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("stops live streaming when paused and freezes the displayed snapshot until resumed", () => {
    const initial = [
      { time: 10, value: 100 },
      { time: 20, value: 140 },
    ];
    const view = render(
      <LivelineCard
        ariaLabel="Live context tokens"
        data={initial}
        value={140}
        paused
        formatValue={(v) => `${v} tok`}
      />,
    );

    const card = view.getByRole("region", { name: "Live context tokens" });
    expect(card.getAttribute("data-streaming")).toBe("idle");
    expect(
      view.container.querySelector('[data-slot="liveline-static"]'),
    ).not.toBeNull();
    expect(card.textContent).toContain("140 tok · paused");

    view.rerender(
      <LivelineCard
        ariaLabel="Live context tokens"
        data={[...initial, { time: 30, value: 999 }]}
        value={999}
        paused
        formatValue={(v) => `${v} tok`}
      />,
    );
    expect(card.textContent).toContain("140 tok · paused");

    view.rerender(
      <LivelineCard
        ariaLabel="Live context tokens"
        data={[...initial, { time: 30, value: 999 }]}
        value={999}
        paused={false}
        formatValue={(v) => `${v} tok`}
      />,
    );
    expect(card.getAttribute("data-streaming")).toBe("active");
    expect(
      view.container.querySelector('[data-slot="liveline-static"]'),
    ).toBeNull();
  });

  it("defers live canvas while offscreen or in a hidden tab and resumes on reactivation", () => {
    const io = createIntersectionObserverMock();
    vi.stubGlobal("IntersectionObserver", io.FakeIntersectionObserver);

    const view = render(
      <LivelineCard
        ariaLabel="Operation latency"
        data={[
          { time: 1, value: 12 },
          { time: 2, value: 18 },
        ]}
        value={18}
      />,
    );

    const card = view.getByRole("region", { name: "Operation latency" });
    expect(card.getAttribute("data-streaming")).toBe("idle");

    io.trigger(true);
    expect(card.getAttribute("data-streaming")).toBe("active");

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(card.getAttribute("data-streaming")).toBe("idle");

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(card.getAttribute("data-streaming")).toBe("active");
  });

  it("provides accessible summary, keyboard scrubber, and optional pause toggle", () => {
    const hovered: Array<{ time: number; value: number } | null> = [];
    const pausedChanges: boolean[] = [];
    const view = render(
      <LivelineCard
        ariaLabel="Token stream"
        data={[
          { time: 100, value: 10 },
          { time: 105, value: 25 },
          { time: 110, value: 40 },
        ]}
        value={40}
        allowPauseToggle
        onPausedChange={(next) => pausedChanges.push(next)}
        onHover={(pt) =>
          hovered.push(pt ? { time: pt.time, value: pt.value } : null)
        }
        formatValue={(v) => `${v}ms`}
        formatTime={(t) => `t=${t}`}
      />,
    );

    const card = view.getByRole("region", { name: "Token stream" });
    const descId = card.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toContain(
      "Latest 40ms, range 10ms to 40ms across 3 observations.",
    );

    const slider = view.getByRole("slider", {
      name: "Token stream observations",
    });
    const sliderDescId = slider.getAttribute("aria-describedby");
    expect(sliderDescId).toBeTruthy();
    const sliderDesc = document.getElementById(sliderDescId!);
    expect(sliderDesc).not.toHaveAttribute("aria-live");
    fireEvent.change(slider, { target: { value: "1" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("t=105: 25ms");
    expect(sliderDesc?.textContent).toBe("t=105: 25ms");
    fireEvent.focus(slider);
    expect(sliderDesc).not.toHaveAttribute("aria-live");
    fireEvent.blur(slider);
    expect(sliderDesc).not.toHaveAttribute("aria-live");
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(hovered).toEqual([
      { time: 105, value: 25 },
      { time: 105, value: 25 },
      null,
      null,
    ]);

    const toggle = view.getByRole("button", { name: "Pause" });
    fireEvent.click(toggle);
    expect(pausedChanges).toEqual([true]);
    fireEvent.focus(slider);
    expect(sliderDesc).toHaveAttribute("aria-live", "polite");
    expect(card.getAttribute("data-streaming")).toBe("idle");
    expect(view.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("supports header title, range labels, axis bounds, and pointer hover/lock in paused mode", () => {
    const hovered: Array<{ time: number; value: number } | null> = [];
    const view = render(
      <LivelineCard
        title="Records read"
        ariaLabel="Records read"
        data={[
          { time: 100, value: 10 },
          { time: 150, value: 45 },
          { time: 200, value: 80 },
        ]}
        value={80}
        paused
        onHover={(pt) =>
          hovered.push(pt ? { time: pt.time, value: pt.value } : null)
        }
        formatValue={(v) => `${v} rec`}
        formatTime={(t) => `t=${t}`}
      />,
    );

    expect(
      view.container.querySelector('[data-slot="liveline-range"]')?.textContent,
    ).toBe("10 rec–80 rec");
    expect(
      view.container.querySelector('[data-slot="liveline-y-axis"]')
        ?.textContent,
    ).toBe("80 rec10 rec");
    expect(
      view.container.querySelector('[data-slot="liveline-x-axis"]')
        ?.textContent,
    ).toBe("t=100t=200");

    const plot = view.container.querySelector(
      '[data-slot="liveline-static"] .cursor-crosshair',
    ) as HTMLElement;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 100,
      width: 100,
      top: 0,
      bottom: 80,
      height: 80,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerMove(plot, { clientX: 50 });
    expect(
      view.container.querySelector('[data-slot="liveline-readout"]')
        ?.textContent,
    ).toBe("t=150: 45 rec");
    expect(
      view.container.querySelector('[data-slot="liveline-cursor-line"]'),
    ).not.toBeNull();

    fireEvent.click(plot, { clientX: 50 });
    const unlock = view.getByRole("button", { name: "Locked · Esc" });
    fireEvent.pointerLeave(plot);
    expect(
      view.container.querySelector('[data-slot="liveline-readout"]')
        ?.textContent,
    ).toBe("t=150: 45 rec");

    fireEvent.click(unlock);
    expect(
      view.container.querySelector('[data-slot="liveline-readout"]')
        ?.textContent,
    ).toBe("80 rec · paused");
    expect(hovered.at(-1)).toBeNull();
  });

  it("clamps focusedIndex in static mode when displayed data shrinks", () => {
    const view = render(
      <LivelineCard
        ariaLabel="Throughput"
        data={[
          { time: 100, value: 10 },
          { time: 110, value: 20 },
          { time: 120, value: 30 },
          { time: 130, value: 40 },
        ]}
        value={40}
        formatValue={(v) => `${v} ops`}
        formatTime={(t) => `t=${t}`}
      />,
    );

    const scrubber = view.getByRole("slider", {
      name: "Throughput observations",
    });
    fireEvent.focus(scrubber);
    fireEvent.keyDown(scrubber, { key: "End" });
    expect(
      view.container.querySelector('[data-slot="liveline-readout"]')
        ?.textContent,
    ).toBe("t=130: 40 ops");

    // Shrink data and switch to static (paused) mode while focusedIndex was 3.
    view.rerender(
      <LivelineCard
        ariaLabel="Throughput"
        data={[
          { time: 100, value: 10 },
          { time: 110, value: 20 },
        ]}
        value={20}
        paused
        formatValue={(v) => `${v} ops`}
        formatTime={(t) => `t=${t}`}
      />,
    );

    expect(
      view.container.querySelector('[data-slot="liveline-readout"]')
        ?.textContent,
    ).toBe("t=110: 20 ops");
  });
});
