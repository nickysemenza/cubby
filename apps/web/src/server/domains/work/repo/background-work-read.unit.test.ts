import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { describe, expect, it, vi } from "vitest";

import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

import { readMachineryLiveStateFromStub } from "./background-work-read";

function syntheticPass(name: string): ScheduledPassEntry {
  return {
    name,
    key: "default",
    state: "due",
    routine: true,
    priority: 0,
    admittedAt: null,
    nextDueAt: "2026-12-05T18:00:00.000Z",
    waitCause: null,
    yieldedToDaylight: false,
    claimToken: null,
    claimDeadline: null,
    attempts: 0,
    maxAttempts: 5,
    transientFailures: 0,
    lastStartedAt: null,
    lastDoneAt: null,
    lastError: null,
    durationHistory: [],
    cursor: null,
    restartPending: false,
    restartCursor: null,
    restartFloorMs: null,
    censusStartedAt: null,
    ephemeral: false,
    updatedAt: "2026-12-05T18:00:00.000Z",
  };
}

function syntheticRun(index: number): ActiveRunSummary {
  return {
    runId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    shortcode: `RUN-SYN${index}`,
    purpose: "shop_sync",
    status: "running",
    generation: 1,
    memberRequested: false,
    waitCause: null,
    gateKey: null,
    retryAt: null,
    startedAt: "2026-12-05T18:00:00.000Z",
    updatedAt: "2026-12-05T18:00:00.000Z",
    finishedAt: null,
  };
}

describe("readMachineryLiveStateFromStub", () => {
  it("preserves active Runs when listScheduledPasses fails", async () => {
    const stub = {
      listScheduledPasses: vi.fn(async () => {
        throw new Error("synthetic pass DO failure");
      }),
      listRuns: vi.fn(async () => [syntheticRun(1)]),
    };

    const state = await readMachineryLiveStateFromStub(stub);

    expect(state.passesAvailable).toBe(false);
    expect(state.passes).toEqual([]);
    expect(state.runsAvailable).toBe(true);
    expect(state.runsTruncated).toBe(false);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.shortcode).toBe("RUN-SYN1");
  });

  it("preserves scheduled passes when listRuns fails", async () => {
    const stub = {
      listScheduledPasses: vi.fn(async () => [syntheticPass("shop.discovery")]),
      listRuns: vi.fn(async () => {
        throw new Error("synthetic runs DO failure");
      }),
    };

    const state = await readMachineryLiveStateFromStub(stub);

    expect(state.passesAvailable).toBe(true);
    expect(state.passes).toHaveLength(1);
    expect(state.runsAvailable).toBe(false);
    expect(state.runsTruncated).toBe(false);
    expect(state.runs).toEqual([]);
  });

  it("reports explicit truncation when more than 200 active Runs exist", async () => {
    const stub = {
      listScheduledPasses: vi.fn(async () => []),
      listRuns: vi.fn(async () =>
        Array.from({ length: 201 }, (_, idx) => syntheticRun(idx + 1)),
      ),
    };

    const state = await readMachineryLiveStateFromStub(stub);

    expect(state.passesAvailable).toBe(true);
    expect(state.runsAvailable).toBe(true);
    expect(state.runsTruncated).toBe(true);
    expect(state.runs).toHaveLength(200);
  });
});
