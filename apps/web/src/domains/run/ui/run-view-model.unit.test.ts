import { expect, it } from "vite-plus/test";

import { runOverview } from "./run-view-model";

it("retains elapsed steps from an earlier plan without duplicating their lanes", () => {
  const sample = {
    key: "prior-step",
    label: "Earlier step",
    position: 0,
    state: "done" as const,
    found: 1,
    done: 1,
    skipped: 0,
    failed: 0,
    pages: 1,
    left: 0,
    pausedReason: null,
    pausedUntil: null,
    startedAt: "2026-01-12T12:00:00.000Z",
    endedAt: "2026-01-12T12:00:03.000Z",
    errors: [],
    meta: null,
  };
  const overview = runOverview(
    {
      status: "completed",
      purpose: "sweep",
      canRetrySteps: true,
      steps: [sample],
    },
    null,
    Date.parse(sample.endedAt),
    null,
  );
  expect(overview.steps.filter((step) => step.key === sample.key)).toEqual([
    expect.objectContaining({
      label: sample.label,
      startedAt: sample.startedAt,
      endedAt: sample.endedAt,
    }),
  ]);
});
