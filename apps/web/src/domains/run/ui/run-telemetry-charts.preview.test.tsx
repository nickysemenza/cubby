import type { RunHealth } from "@cubby/schemas/run-health";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { RunPhaseWaterfall } from "./run-phase-waterfall";
import {
  DeckTelemetryReadings,
  RunTelemetryCharts,
} from "./run-telemetry-charts";
import {
  clockBucket,
  operationSamples,
  telemetrySamples,
} from "./run-telemetry-series";

const clock = { start: 0, end: 120_000 };
const iso = (atMs: number) => new Date(atMs).toISOString();
const operations = [
  {
    operationId: "synthetic",
    kind: "record_read",
    state: "completed",
    startedAt: iso(1_000),
    completedAt: iso(4_000),
    error: null,
  },
];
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
  lastWatchdogNudgeAt: null,
  externalGate: null,
  debug: { passes: [] },
  cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
  phases: [
    {
      phase: "review",
      label: "Review",
      startedAt: iso(0),
      endedAt: iso(120_000),
      durationMs: 120_000,
      state: "completed",
      waitCause: null,
    },
  ],
};
const settled = operationSamples(operations);
const samples = telemetrySamples(
  clock,
  [
    {
      atMs: 3_000,
      calls: 1,
      inputTokens: 40,
      outputTokens: 10,
      cacheReadTokens: 8,
      cacheWriteTokens: 0,
      chargedCost: 0.01,
      chargedUnpricedCount: 0,
    },
    {
      atMs: 6_000,
      calls: 1,
      inputTokens: 100,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      chargedCost: 0,
      chargedUnpricedCount: 1,
    },
  ],
  settled,
  [],
);

function Fixture() {
  const [index, select] = useState<number | null>(null);
  const selected = index === null ? undefined : samples[index];
  return (
    <ColorSchemeOverrideProvider value="dark">
      <div data-theme="dark" className="min-w-0 bg-background text-foreground">
        <DeckTelemetryReadings
          reading={selected ?? samples.at(-1)}
          atWindowEnd={index === null}
        />
        <RunPhaseWaterfall
          health={health}
          operations={operations}
          clock={clock}
          now={clock.end}
          waitUntil={null}
          cursorMs={selected?.atMs}
          onSelectTime={(at) =>
            select(at === null ? null : clockBucket(clock, at))
          }
          onLockTime={(at) => select(clockBucket(clock, at))}
        />
        <RunTelemetryCharts
          live={false}
          active={false}
          clock={clock}
          samples={samples}
          operations={settled}
          selected={index}
          locked={index !== null}
          onPreview={() => undefined}
          onLock={select}
          onClear={() => select(null)}
        />
      </div>
    </ColorSchemeOverrideProvider>
  );
}

it.each([390, 1440])(
  "synchronizes the chart, waterfall, and readings at %ipx",
  async (width) => {
    await page.viewport(width, 900);
    const harness = createBrowserTestHarness();
    const { container, unmount } = render(<Fixture />, {
      wrapper: harness.wrapper,
    });
    try {
      await waitFor(() =>
        expect(container.querySelector("canvas")).not.toBeNull(),
      );
      const waterfall = screen.getByRole("slider", {
        name: "Review timeline position",
      });
      const chart = screen.getByRole("slider", { name: "Clock position" });
      fireEvent.change(chart, { target: { value: "4" } });
      expect(waterfall).toHaveAttribute("aria-valuetext", "4.0s");
      expect(screen.getByText("48")).toBeVisible();
      expect(
        screen.getByText("Tool latency · last").parentElement,
      ).toHaveTextContent("3.0s");
      fireEvent.change(waterfall, { target: { value: "6000" } });
      expect(chart).toHaveAttribute("aria-valuetext", "6.0s");
      expect(screen.getByText(/1 unpriced/u)).toBeVisible();
      fireEvent.keyDown(chart, { key: "Escape" });
      expect(chart).toHaveValue("120");
      expect(container.scrollWidth).toBeLessThanOrEqual(width);
    } finally {
      unmount();
      harness.dispose();
    }
  },
);
