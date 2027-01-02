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

it("clamps step fraction to zero when left exceeds total", () => {
  const overview = runOverview(
    {
      status: "running",
      purpose: "sweep",
      canRetrySteps: false,
      steps: [
        {
          key: "clamped-step",
          label: "Clamped step",
          position: 0,
          state: "running",
          found: 5,
          done: 0,
          skipped: 0,
          failed: 0,
          pages: 1,
          left: 8,
          pausedReason: null,
          pausedUntil: null,
          startedAt: "2026-01-12T12:00:00.000Z",
          endedAt: null,
          errors: [],
          meta: {
            input: {
              mode: "count",
              total: 5,
              boundary: null,
              countedAt: "2026-01-12T12:00:00.000Z",
            },
          },
        },
      ],
    },
    null,
    Date.parse("2026-01-12T12:00:03.000Z"),
    null,
  );
  expect(
    overview.steps.find((step) => step.key === "clamped-step")?.fraction,
  ).toBe(0);
});
