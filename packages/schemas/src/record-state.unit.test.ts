import { describe, expect, it } from "vite-plus/test";

import {
  computeProgressPresentation,
  computeRecordState,
  computeRecordStateRole,
} from "./record-state";

describe("record-state", () => {
  it("computes roles matching declared stage, phase, stalled, and wait refinements", () => {
    expect(
      computeRecordStateRole({
        phase: "active",
        stage: "working",
        stalled: true,
      }),
    ).toBe("stalled");
    expect(
      computeRecordStateRole({
        phase: "active",
        stage: "working",
        waitReason: "paused",
      }),
    ).toBe("paused");
    expect(
      computeRecordStateRole({
        phase: "active",
        stage: "working",
        waitReason: "rate_limit",
      }),
    ).toBe("waiting");
    expect(
      computeRecordStateRole({
        phase: "active",
        stage: "working",
        waitReason: "in_progress",
      }),
    ).toBe("working");
    expect(computeRecordStateRole({ phase: "needs" })).toBe("needs_you");
    expect(computeRecordStateRole({ phase: "finished" })).toBe("ended");
  });

  it("strips duplicate label prefix from waitLabel and uses Stuck label when stalled", () => {
    const queued = computeRecordState({
      option: { value: "queued", label: "Queued", stage: "waiting" },
      waitReason: "rate_limit",
      waitLabel: "Queued · 4 ahead",
      jobs: "2 backing off",
    });
    expect(queued.label).toBe("Queued");
    expect(queued.trailing).toBe("4 ahead");
    expect(queued.jobs).toBe("2 backing off");
    expect(queued.filled).toBe(false);
    expect(queued.summary).toBe("Queued · 4 ahead");

    const stalled = computeRecordState({
      option: { value: "running", label: "Running", stage: "working" },
      stalled: true,
      reason: "No heartbeat",
    });
    expect(stalled.label).toBe("Stuck");
    expect(stalled.role).toBe("stalled");
    expect(stalled.tone).toBe("warning");
    expect(stalled.filled).toBe(true);
    expect(stalled.trailing).toBe("No heartbeat");
  });

  it("builds segmented, bar, and indeterminate progress tracks", () => {
    const segmented = computeProgressPresentation({
      done: 2,
      failed: 1,
      active: 1,
      stalled: 0,
      queued: 1,
      total: 5,
      unit: "orders",
    });
    expect(segmented.label).toBe("2 of 5 orders");
    expect(segmented.track).toEqual({
      kind: "segments",
      segments: [
        { state: "done", label: null },
        { state: "done", label: null },
        { state: "failed", label: null },
        { state: "active", label: null },
        { state: "queued", label: null },
      ],
    });

    const bar = computeProgressPresentation({
      done: 10,
      failed: 0,
      active: 5,
      stalled: 0,
      queued: 5,
      total: 20,
      unit: "items",
    });
    expect(bar.track).toEqual({
      kind: "bar",
      runs: [
        { state: "done", fraction: 0.5 },
        { state: "active", fraction: 0.25 },
        { state: "queued", fraction: 0.25 },
      ],
    });

    const indeterminate = computeProgressPresentation({
      done: 3,
      failed: 0,
      active: 1,
      stalled: 0,
      queued: 0,
      total: null,
      unit: "items",
    });
    expect(indeterminate.label).toBe("3 items");
    expect(indeterminate.track).toEqual({ kind: "indeterminate" });
  });
});
