import { describe, expect, it } from "vite-plus/test";

import { buildRunHealth, summarizeStepDurations } from "./run-health";

const now = new Date("2026-01-15T20:00:00.000Z");
const minutesAgo = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000);

const emptyHealthRows = {
  passes: [],
  waitingOn: null,
  stallReason: null,
};

const base = {
  now,
  status: "running",
  failureCode: null,
  endedAt: null,
  lastTool: undefined,
  cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
};

describe("buildRunHealth on a long step", () => {
  const stepStarted = {
    eventId: "synthetic:step-started",
    generation: "job:1",
    sequence: 0,
    phase: "step_started",
    currentItem: "Stale Runs",
    awaitingApproval: false,
    detail: null,
    createdAt: minutesAgo(146).toISOString(),
  };

  it("dates last progress from the latest step page, not the step's start event", () => {
    const health = buildRunHealth(emptyHealthRows, {
      ...base,
      heartbeat: minutesAgo(1),
      progress: [stepStarted],
      lastStepAt: minutesAgo(1),
    });
    expect(health.verdict).toBe("progressing");
    expect(health.heartbeatAgeS).toBe(60);
    expect(health.lastProgressAgeS).toBe(60);
    expect(health.lease).toBeNull();
    expect(health.nextWakeAt).toBeNull();
    expect(health.wakeSource).toBeNull();
  });

  it("falls back to the step's start event without a recorded page", () => {
    const health = buildRunHealth(emptyHealthRows, {
      ...base,
      heartbeat: minutesAgo(146),
      progress: [stepStarted],
    });
    expect(health.lastProgressAgeS).toBe(146 * 60);
  });

  it("reports stalled when heartbeat staleness is present without a wait, and yields to an active wait", () => {
    const stalled = buildRunHealth(
      { ...emptyHealthRows, stallReason: "Run heartbeat stalled" },
      {
        ...base,
        heartbeat: minutesAgo(30),
        progress: [stepStarted],
      },
    );
    expect(stalled.verdict).toBe("stalled");
    expect(stalled.stallReason).toBe("Run heartbeat stalled");
    expect(stalled.nextWakeAt).toBeNull();

    const waitingUntil = new Date(now.getTime() + 10 * 60_000).toISOString();
    const waiting = buildRunHealth(
      {
        passes: [],
        waitingOn: {
          cause: "timer",
          until: waitingUntil,
          detail: "Scheduled retry",
        },
        stallReason: "Run heartbeat stalled",
      },
      {
        ...base,
        heartbeat: minutesAgo(30),
        progress: [stepStarted],
      },
    );
    expect(waiting.verdict).toBe("waiting");
    expect(waiting.stallReason).toBeNull();
    expect(waiting.nextWakeAt).toBe(waitingUntil);
  });
});

it("reports measured step samples without creating claims, phases or wake times", () => {
  const stepDurations = summarizeStepDurations([
    { key: "scan", label: "Scan", at: now.toISOString(), ms: 8 },
    { key: "scan", label: "Scan", at: minutesAgo(1).toISOString(), ms: 0 },
  ]);
  const health = buildRunHealth(
    { passes: stepDurations, waitingOn: null, stallReason: null },
    {
      ...base,
      heartbeat: null,
      progress: [],
    },
  );
  expect(health.debug).toEqual({
    passes: [
      {
        key: "scan",
        source: "step",
        label: "Scan",
        sampleCount: 2,
        lastDurationMs: 8,
        p50DurationMs: 4,
        durationHistory: [
          { at: minutesAgo(1).toISOString(), ms: 0 },
          { at: now.toISOString(), ms: 8 },
        ],
      },
    ],
  });
  expect(health.phases).toEqual([]);
  expect(health.lease).toBeNull();
  expect(health.nextWakeAt).toBeNull();
  expect(summarizeStepDurations([])).toEqual([]);
});
