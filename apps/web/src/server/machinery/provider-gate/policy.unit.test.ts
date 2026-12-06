import { describe, expect, it } from "vitest";

import {
  GATE_BASE_BACKOFF_MS,
  GATE_MAX_BACKOFF_MS,
  admission,
  backoffDelayMs,
  gateStatus,
  nextWakeAt,
  quietHoursEndAt,
  settleOutcome,
} from "./policy";

// Noon and 1 a.m. household time (America/Los_Angeles, PDT).
const NOON = Date.parse("2026-06-15T19:00:00Z");
const NIGHT = Date.parse("2026-06-15T08:00:00Z");
const MORNING = Date.parse("2026-06-15T14:00:00Z");
const MINUTE = 60_000;

describe("provider gate policy", () => {
  it("doubles the base per prior limit, caps at four hours, and honors Retry-After", () => {
    expect(backoffDelayMs({ priorStreak: 0, baseMs: MINUTE })).toBe(MINUTE);
    expect(backoffDelayMs({ priorStreak: 3, baseMs: MINUTE })).toBe(8 * MINUTE);
    expect(backoffDelayMs({ priorStreak: 50, baseMs: MINUTE })).toBe(
      GATE_MAX_BACKOFF_MS,
    );
    expect(
      backoffDelayMs({
        priorStreak: 0,
        baseMs: MINUTE,
        retryAfterMs: 10 * MINUTE,
      }),
    ).toBe(10 * MINUTE);
  });

  it("settles a limit into a longer block and an ok into an open gate", () => {
    const limited = settleOutcome(
      { streak: 2, blockedUntilMs: null, upstream429Count: 4 },
      { kind: "rate_limited", baseMs: GATE_BASE_BACKOFF_MS, upstream: true },
      NOON,
    );
    expect(limited).toEqual({
      status: "rate_limited",
      streak: 3,
      blockedUntilMs: NOON + 4 * MINUTE,
      upstream429Count: 5,
    });
    const funding = settleOutcome(
      { ...limited, blockedUntilMs: NOON + 60 * MINUTE },
      { kind: "funding", baseMs: GATE_BASE_BACKOFF_MS, upstream: false },
      NOON,
    );
    expect(funding.status).toBe("funding");
    expect(funding.blockedUntilMs).toBe(NOON + 60 * MINUTE);
    expect(funding.upstream429Count).toBe(5);
    expect(settleOutcome(funding, { kind: "ok" }, NOON)).toEqual({
      status: "open",
      streak: 0,
      blockedUntilMs: null,
      upstream429Count: 5,
    });
  });

  it("admits a clear daytime gate and parks behind a block or quiet hours", () => {
    const base = {
      blockedUntilMs: null,
      blockedStatus: "rate_limited",
      respectQuietHours: true,
    } as const;
    expect(admission({ ...base, now: NOON })).toEqual({ admitted: true });
    expect(
      admission({
        ...base,
        now: NOON,
        blockedUntilMs: NOON + MINUTE,
        blockedStatus: "funding",
      }),
    ).toEqual({
      admitted: false,
      cause: "funding",
      retryAtMs: NOON + MINUTE,
      deferredByBlock: true,
    });
    expect(admission({ ...base, now: NIGHT })).toEqual({
      admitted: false,
      cause: "quiet_hours",
      retryAtMs: MORNING,
      deferredByBlock: false,
    });
    expect(
      admission({ ...base, now: NIGHT, respectQuietHours: false }),
    ).toEqual({ admitted: true });
  });

  it("reports quiet hours only while runs wait, and extends a block past them", () => {
    const base = {
      connected: true,
      blockedUntilMs: null,
      blockedStatus: "rate_limited",
      waitingRunCount: 0,
    } as const;
    expect(gateStatus({ ...base, now: NIGHT }).status).toBe("open");
    expect(gateStatus({ ...base, now: NIGHT, waitingRunCount: 1 })).toEqual({
      status: "quiet_hours",
      blockedUntil: new Date(MORNING).toISOString(),
    });
    expect(
      gateStatus({ ...base, now: NIGHT, blockedUntilMs: NIGHT + MINUTE }),
    ).toEqual({
      status: "rate_limited",
      blockedUntil: new Date(MORNING).toISOString(),
    });
    expect(gateStatus({ ...base, now: NOON, connected: false }).status).toBe(
      "disconnected",
    );
  });

  it("wakes at the earliest waiter, holding quiet waiters until morning", () => {
    expect(quietHoursEndAt(NOON)).toBeNull();
    expect(
      nextWakeAt({
        now: NIGHT,
        blockedUntilMs: null,
        earliestImmediateMs: null,
        earliestQuietMs: NIGHT,
      }),
    ).toBe(MORNING);
    expect(
      nextWakeAt({
        now: NIGHT,
        blockedUntilMs: NIGHT + 5 * MINUTE,
        earliestImmediateMs: NIGHT,
        earliestQuietMs: NIGHT,
      }),
    ).toBe(NIGHT + 5 * MINUTE);
    expect(
      nextWakeAt({
        now: NOON,
        blockedUntilMs: null,
        earliestImmediateMs: null,
        earliestQuietMs: null,
      }),
    ).toBeNull();
  });
});
