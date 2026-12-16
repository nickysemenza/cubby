import {
  formatRunWorkPhaseEstimate,
  readRunWorkPhase,
  runWorkEstimate,
  type RunWorkSample,
} from "@cubby/schemas/run-work-progress";
import { describe, expect, it } from "vite-plus/test";

const sample: RunWorkSample = {
  phase: "index",
  label: "Index",
  unit: "items",
  processed: 30,
  total: 100,
  failures: 0,
  finished: false,
  ratePerSecond: 0.01,
  sampledAt: "2026-04-01T00:00:00.000Z",
  intervals: [
    { processed: 10, elapsedMs: 10_000 },
    { processed: 10, elapsedMs: 3_610_000, holdMs: 3_600_000 },
    { processed: 10, elapsedMs: 10_000 },
  ],
};
const now = new Date("2026-04-01T09:00:00.000Z");
describe("active-work ETA", () => {
  it.each(["quiet_hours", "rate_limited", "funding", "gate_contention"])(
    "keeps the active estimate across a stale %s hold",
    (cause) => {
      const until = cause === "funding" ? null : "2026-04-01T14:00:00.000Z";
      expect(
        readRunWorkPhase(sample, "running", now, {
          cause,
          until,
          detail: "Synthetic wait",
        }),
      ).toMatchObject({
        state: "waiting",
        estimateState: "paused",
        etaSeconds: 70,
        resumesAt: until,
      });
    },
  );
  it("does not extrapolate a stale pace without a known hold", () => {
    expect(readRunWorkPhase(sample, "running", now)).toMatchObject({
      etaSeconds: null,
      resumesAt: null,
      estimateState: "stale",
    });
    expect(
      runWorkEstimate({
        ...sample,
        intervals: [
          ...sample.intervals!,
          { processed: 1, elapsedMs: 28_800_000 },
        ],
      }),
    ).toMatchObject({ samples: 3, upperSeconds: 87.5 });
  });

  it.each([
    { status: "running", label: "Stale estimate" },
    { status: "paused", label: "Paused estimate" },
  ])("labels the historical range for $status work", ({ status, label }) => {
    const phase = readRunWorkPhase(sample, status, now);
    expect(formatRunWorkPhaseEstimate(phase, "Apr 1, 12:00 AM")).toBe(
      `${label} · up to 2 min of active work remaining · based on 3 progress intervals · excludes pauses · last progress Apr 1, 12:00 AM`,
    );
  });
});
