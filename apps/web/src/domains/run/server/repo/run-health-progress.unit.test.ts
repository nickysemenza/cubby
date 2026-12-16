import { describe, expect, it } from "vite-plus/test";

import { buildRunHealth } from "./run-health";

const now = new Date("2026-01-15T20:00:00.000Z");
const minutesAgo = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000);

/** A RunDO mid-turn, as the household summary reports it. */
function turningActor(updatedAt: Date) {
  return {
    passes: [
      {
        name: "maintenance",
        key: "run-1",
        stage: "working" as const,
        cursor: null,
        claimToken: "run_actor",
        claimDeadline: new Date(
          updatedAt.getTime() + 15 * 60_000,
        ).toISOString(),
        availableAt: null,
        waitCause: null,
        attempts: 0,
        maxAttempts: 1,
        durationHistory: [],
        lastError: null,
      },
    ],
    waitingOn: null,
    stallReason: null,
    ask: undefined,
  };
}

const base = {
  now,
  status: "running",
  failureCode: null,
  endedAt: null,
  lastTool: undefined,
  cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
  lastWatchdogNudgeAt: null,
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
    const health = buildRunHealth(turningActor(minutesAgo(2)), {
      ...base,
      heartbeat: minutesAgo(1),
      progress: [stepStarted],
      lastStepAt: minutesAgo(1),
    });
    expect(health.verdict).toBe("progressing");
    expect(health.heartbeatAgeS).toBe(60);
    expect(health.lastProgressAgeS).toBe(60);
  });

  it("falls back to the step's start event without a recorded page", () => {
    const health = buildRunHealth(turningActor(minutesAgo(2)), {
      ...base,
      heartbeat: minutesAgo(146),
      progress: [stepStarted],
    });
    expect(health.lastProgressAgeS).toBe(146 * 60);
  });

  it("reports the live actor's stall cutoff as its lease, never as a wake", () => {
    const health = buildRunHealth(turningActor(minutesAgo(2)), {
      ...base,
      heartbeat: minutesAgo(1),
      progress: [stepStarted],
      lastStepAt: minutesAgo(1),
    });
    expect(health.lease).toEqual({
      executor: "maintenance",
      deadline: new Date(minutesAgo(2).getTime() + 15 * 60_000).toISOString(),
      expired: false,
    });
    expect(health.nextWakeAt).toBeNull();
    expect(health.wakeSource).toBeNull();
  });
});
