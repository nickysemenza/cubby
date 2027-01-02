import type { RunHealth } from "@cubby/schemas/run-health";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import * as echart from "~/ui/data-ink/echarts";

import { RunPhaseWaterfall } from "./run-phase-waterfall";
import { RunTelemetryCharts } from "./run-telemetry-charts";
import { operationSamples, telemetrySamples } from "./run-telemetry-series";

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

const clock = { start: 0, end: 60_000 };
const iso = (atMs: number) => new Date(atMs).toISOString();
const operations = operationSamples([
  {
    operationId: "op-1",
    kind: "record_read",
    state: "completed",
    startedAt: iso(1_000),
    completedAt: iso(2_500),
    error: null,
  },
]);
const samples = telemetrySamples(
  clock,
  [
    {
      atMs: 2_000,
      calls: 1,
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      chargedCost: 0.01,
      chargedUnpricedCount: 0,
    },
  ],
  operations,
  [],
);

describe("RunTelemetryCharts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pauses and resumes live Liveline streams with zero-rAF static fallback", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const onPausedChange = vi.fn();
    const { container } = render(
      <ColorSchemeOverrideProvider value="dark">
        <RunTelemetryCharts
          live
          active
          clock={clock}
          samples={samples}
          operations={operations}
          selected={null}
          locked={false}
          onPausedChange={onPausedChange}
          onPreview={() => undefined}
          onLock={() => undefined}
          onClear={() => undefined}
        />
      </ColorSchemeOverrideProvider>,
    );

    const button = screen.getByRole("button", { name: "Pause stream" });
    expect(button).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(button);
    expect(onPausedChange).toHaveBeenCalledWith(true);
    expect(
      screen.getByRole("button", { name: "Resume stream" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      container.querySelectorAll(
        '[data-slot="liveline-static"][data-state="paused"]',
      ).length,
    ).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Resume stream" }));
    expect(onPausedChange).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('[data-state="paused"]')).toBeNull();
  });

  it("supplies keyboard navigation and ARIA description on the historical EChart", () => {
    let capturedProps: echart.EChartProps | undefined;
    vi.spyOn(echart, "EChart").mockImplementation((props) => {
      capturedProps = props;
      return <span data-testid="mock-echart" />;
    });

    render(
      <RunTelemetryCharts
        live={false}
        active={false}
        clock={clock}
        samples={samples}
        operations={operations}
        selected={null}
        locked={false}
        onPreview={() => undefined}
        onLock={() => undefined}
        onClear={() => undefined}
      />,
    );

    expect(capturedProps?.ariaDescription).toContain("arrow keys");
    expect(capturedProps?.keyboardNavigation?.bucketCount).toBe(samples.length);
    const desc = capturedProps?.keyboardNavigation?.describeBucket?.(
      samples.length - 1,
    );
    expect(desc).toContain("T+");
    expect(desc).toContain("Context");

    const clockSlider = screen.getByRole("slider", { name: "Clock position" });
    expect(clockSlider.closest("label")).toBeNull();
    const clockDescId = clockSlider.getAttribute("aria-describedby");
    expect(clockDescId).toBeTruthy();
    const clockDesc = document.getElementById(clockDescId!);
    expect(clockDesc?.textContent).toBe(
      clockSlider.getAttribute("aria-valuetext"),
    );
    expect(clockDesc).not.toHaveAttribute("aria-live");
  });

  it("exposes accessible descriptions on RunPhaseWaterfall lanes and only announces the focused lane", () => {
    const health: RunHealth = {
      verdict: "ended",
      waitingOn: null,
      heartbeatAgeS: null,
      lastProgressAgeS: null,
      lease: null,
      nextWakeAt: null,
      wakeSource: null,
      lastTool: null,
      stallReason: null,
      externalGate: null,
      debug: { passes: [] },
      cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
      phases: [
        {
          phase: "fetch",
          label: "Fetch",
          startedAt: iso(0),
          endedAt: iso(30_000),
          durationMs: 30_000,
          state: "completed",
          waitCause: null,
        },
        {
          phase: "review",
          label: "Review",
          startedAt: iso(30_000),
          endedAt: iso(60_000),
          durationMs: 30_000,
          state: "completed",
          waitCause: null,
        },
      ],
    };

    const { rerender } = render(
      <RunPhaseWaterfall
        health={health}
        clock={clock}
        now={clock.end}
        waitUntil={null}
        cursorMs={10_000}
        onSelectTime={() => undefined}
        onLockTime={() => undefined}
      />,
    );

    const fetchSlider = screen.getByRole("slider", {
      name: "Fetch timeline position",
    });
    const reviewSlider = screen.getByRole("slider", {
      name: "Review timeline position",
    });
    const fetchDesc = document.getElementById(
      fetchSlider.getAttribute("aria-describedby")!,
    );
    const reviewDesc = document.getElementById(
      reviewSlider.getAttribute("aria-describedby")!,
    );

    expect(fetchDesc?.textContent).toBe("10.0s");
    expect(reviewDesc?.textContent).toBe("10.0s");
    expect(fetchDesc).not.toHaveAttribute("aria-live");
    expect(reviewDesc).not.toHaveAttribute("aria-live");

    fireEvent.focus(fetchSlider);
    expect(fetchDesc).toHaveAttribute("aria-live", "polite");
    expect(reviewDesc).not.toHaveAttribute("aria-live");

    rerender(
      <RunPhaseWaterfall
        health={health}
        clock={clock}
        now={clock.end}
        waitUntil={null}
        cursorMs={25_000}
        onSelectTime={() => undefined}
        onLockTime={() => undefined}
      />,
    );
    expect(fetchDesc?.textContent).toBe("25.0s");
    expect(reviewDesc?.textContent).toBe("25.0s");
    expect(fetchDesc).toHaveAttribute("aria-live", "polite");
    expect(reviewDesc).not.toHaveAttribute("aria-live");
  });

  it("ignores invalid step and operation timestamps in RunPhaseWaterfall so valid phase lanes still render", () => {
    const health: RunHealth = {
      verdict: "ended",
      waitingOn: null,
      heartbeatAgeS: null,
      lastProgressAgeS: null,
      lease: null,
      nextWakeAt: null,
      wakeSource: null,
      lastTool: null,
      stallReason: null,
      externalGate: null,
      debug: { passes: [] },
      cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
      phases: [
        {
          phase: "fetch",
          label: "Fetch",
          startedAt: iso(0),
          endedAt: iso(30_000),
          durationMs: 30_000,
          state: "completed",
          waitCause: null,
        },
      ],
    };

    render(
      <RunPhaseWaterfall
        health={health}
        operations={[
          {
            operationId: "op-bad",
            kind: "record_read",
            state: "completed",
            startedAt: "not-a-timestamp",
            completedAt: "also-invalid",
            error: null,
          },
        ]}
        now={clock.end}
        waitUntil={null}
      />,
    );

    expect(screen.getByText("Fetch")).toBeVisible();
    expect(screen.getAllByTitle("Computed · 30.0s").length).toBeGreaterThan(0);
  });
});
