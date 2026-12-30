import type { ExecutionMetrics } from "@cubby/schemas/ai";
import type { WebFetchSummary } from "@cubby/schemas/web-fetch";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DbLatencyChart } from "~/domains/ai/ui/db-latency-chart";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { QUIET_HOURS_LABEL } from "~/lib/household-schedule";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import * as echart from "~/ui/data-ink/echarts";

import { ExecutionMetricsSection } from "./execution-metrics";
import { FetchTelemetry } from "./pages/fetch-telemetry";

describe("System telemetry windows", () => {
  beforeEach(() => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
  });

  it("shows quiet DB hours at both ends, partial buckets, and SQL active wall", () => {
    render(
      <DbLatencyChart
        windowStart="2026-07-30T09:20:00.000Z"
        windowEnd="2026-07-30T12:20:00.000Z"
        buckets={[
          {
            bucketStart: "2026-07-30T10:00:00.000Z",
            invocations: 3,
            durationMsP50: 50,
            durationMsP95: 90,
            durationMsP99: 100,
            queryActiveWallMsP50: 5,
            queryActiveWallMsP95: 9,
            queryActiveWallMsP99: 10,
            errorCount: 1,
            rateLimitedCount: 1,
          },
        ]}
      />,
    );

    const period = screen.getByRole("slider", {
      name: "Database operation latency · UTC hours period",
    });
    expect(period).toHaveAttribute("max", "3");
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-30 12:00 · No database operations recorded · partial",
    );
    fireEvent.change(period, { target: { value: "0" } });
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-30 09:00 · No database operations recorded · partial, locked",
    );
    fireEvent.change(period, { target: { value: "1" } });
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-30 10:00 · Operation p50 50ms, p95 90ms, p99 100ms · SQL active wall p50 5ms, p95 9ms, p99 10ms · 1 errors · 1 HTTP 429, locked",
    );
    expect(period).toHaveAccessibleDescription(
      period.getAttribute("aria-valuetext")!,
    );
    fireEvent.keyDown(period, { key: "Escape" });
    expect(period).toHaveAccessibleDescription(
      "2026-07-30 12:00 · No database operations recorded · partial",
    );
    expect(
      screen.getByText(/Route totals include HTTP 503 refusals/),
    ).toBeVisible();
  });

  it("distinguishes a quiet DB window from unavailable buckets at exact hour boundaries", () => {
    const bounds = {
      windowStart: "2026-07-30T10:00:00.000Z",
      windowEnd: "2026-07-30T12:00:00.000Z",
    };
    const { rerender } = render(<DbLatencyChart {...bounds} buckets={null} />);
    expect(
      screen.getByText("Hourly database telemetry is unavailable."),
    ).toBeVisible();
    expect(screen.queryByRole("slider")).toBeNull();

    rerender(<DbLatencyChart {...bounds} buckets={[]} />);
    expect(
      screen.getByText("0 operations · 0 errors · 0 HTTP 429"),
    ).toBeVisible();
    const period = screen.getByRole("slider");
    expect(period).toHaveAttribute("max", "1");
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-30 11:00 · No database operations recorded",
    );
  });

  it("counts only displayed fetches and scrubs the same 31 dates across sparse histories", () => {
    const summary: WebFetchSummary = {
      available: true,
      budget: {
        day: "2026-07-31",
        calls: 2,
        browserMs: 50,
        callLimit: 150,
        browserMsLimit: 600_000,
      },
      cooldowns: [],
      total: 999,
      byCaller: [],
      byHost: [],
      byOutcome: [],
      dailyOutcomes: [
        {
          day: "2026-06-30",
          byOutcome: [],
          rateLimitedCount: 100,
          durationMsP50: 1,
          durationMsP95: 1,
          durationMsP99: 1,
        },
        {
          day: "2026-07-01",
          byOutcome: [{ key: "ok", count: 3 }],
          rateLimitedCount: 1,
          durationMsP50: 10,
          durationMsP95: 12,
          durationMsP99: 13,
        },
        {
          day: "2026-07-03",
          byOutcome: [{ key: "budget_exceeded", count: 2 }],
          rateLimitedCount: 0,
          durationMsP50: 0,
          durationMsP95: 0,
          durationMsP99: 0,
        },
      ],
      dailyBudget: [
        { day: "2026-07-01", calls: 7, browserMs: 70 },
        { day: "2026-07-02", calls: 8, browserMs: 80 },
      ],
    };
    render(<FetchTelemetry summary={summary} />);
    expect(screen.getByText("6 retained attempts · 1 HTTP 429")).toBeVisible();
    const period = screen.getByRole("slider", { name: /Fetch volume/ });
    expect(period).toHaveAttribute("max", "30");

    const calls = screen.getByRole("button", {
      name: /^Browser calls by UTC day/,
    });
    const time = screen.getByRole("button", {
      name: /^Browser time by UTC day/,
    });
    fireEvent.keyDown(calls, { key: "Home" });
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-01 · 3 OK · 1 429 · 10ms–12ms p50–p95 · partial",
    );
    expect(calls).toHaveAccessibleName(
      "Browser calls by UTC day, 2026-07-01, 7",
    );
    expect(time).toHaveAccessibleName(
      "Browser time by UTC day, 2026-07-01, 70ms",
    );

    fireEvent.keyDown(calls, { key: "ArrowRight" });
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-02 · No retained attempts",
    );
    fireEvent.change(period, { target: { value: "2" } });
    expect(period).toHaveAttribute(
      "aria-valuetext",
      "2026-07-03 · 0 OK · 2 Other outcomes · No measurable upstream latency, locked",
    );
    expect(time).toHaveAccessibleName(
      "Browser time by UTC day, 2026-07-03, 0ms",
    );
  });

  it("labels Neon scrubbing in Pacific time and shows the quiet-hours schedule", () => {
    const harness = createBrowserTestHarness();
    const { queryKey } = ai.executionMetrics.queryOptions(undefined);
    const snapshot: ExecutionMetrics = {
      passes: [],
      wakes: [],
      neonTimeline: [
        {
          hour: "2026-07-30T06:00:00.000Z",
          pacificHour: 23,
          wakeCount: 2,
          maxAcquireMs: 0,
          quietRoutineWakes: 1,
          quietNoProgressClaims: 0,
        },
        {
          hour: "2026-07-30T07:00:00.000Z",
          pacificHour: 0,
          wakeCount: 0,
          maxAcquireMs: 0,
          quietRoutineWakes: 0,
          quietNoProgressClaims: 0,
        },
      ],
      laneContention: [],
      asks: [],
      quietWakes: [],
      queueWorkloads: [],
      jobWorkloads: [],
      expensiveQueries: [],
      fundingPausedRuns: 0,
      derivedRecompute: {
        health: "ok",
        summary: "Caught up",
        draining: false,
        pending: [],
        sweeps: [],
        drains: null,
      },
    };
    harness.queryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
    harness.queryClient.setQueryData(queryKey, snapshot);
    const view = render(<ExecutionMetricsSection />, {
      wrapper: harness.wrapper,
    });
    try {
      expect(
        screen.getByText(`Quiet hours run ${QUIET_HOURS_LABEL}.`),
      ).toBeVisible();
      const period = screen.getByRole("slider", { name: /Neon wakes/ });
      fireEvent.change(period, { target: { value: "0" } });
      expect(screen.getByText("2026-07-29 23:00 PT")).toBeVisible();
      expect(period).toHaveAttribute(
        "aria-valuetext",
        "2026-07-29 23:00 PT · 0 daytime · 1 quiet interactive · 1 quiet routine, locked",
      );
    } finally {
      view.unmount();
      harness.dispose();
    }
  });
});
