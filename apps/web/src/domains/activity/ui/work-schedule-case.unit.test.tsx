import type {
  ScheduledJob,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkCasebook } from "./work-casebook";
import { workEntries } from "./work-ledger-model";

const startedAt = "2026-12-30T17:00:00.000Z";
const completedAt = "2026-12-30T17:00:15.000Z";
const runId = testShortcode("run", "work-maintenance-casebook");
const previousRunId = testShortcode("run", "previous-maintenance-casebook");
const previousCompletion = "2026-12-29T17:00:30.000Z";

const job: ScheduledJob = {
  key: "daily-maintenance",
  label: "Daily maintenance",
  description: "Runs the household maintenance Run.",
  cadence: "daily_upkeep",
  carrier: "run",
  schedule: "Daily at 7:30 AM PT",
  quietHoursGated: true,
  passName: "daily.maintenance",
  outcome: "waiting",
  lastStartedAt: startedAt,
  lastDoneAt: null,
  lastDurationMs: null,
  durationHistoryMs: [],
  availableAt: null,
  waitCause: "needs_review",
  attempts: null,
  lastError: null,
  nextRunAt: null,
  staggerMinutes: 30,
  canRunNow: true,
  progress: null,
  history: {
    basis: "run",
    samples: [
      {
        outcome: "done",
        durationMs: 30_000,
        at: previousCompletion,
        runId: previousRunId,
      },
      { outcome: "failed", durationMs: 15_000, at: completedAt, runId },
    ],
    failed: 1,
    settled: 2,
  },
};

const maintenance: ScheduledJobs["maintenance"] = {
  runId,
  status: "needs_review",
  startedAt,
  completedAt,
};

function renderCase(
  schedule: ScheduledJob,
  harness: ReturnType<typeof createBrowserTestHarness>,
) {
  const [entry] = workEntries({
    jobs: [schedule],
    maintenance,
    rows: [],
    scopedRows: [],
    live: [],
    goals: [],
    questions: [],
    ranked: false,
  });
  if (!entry) throw new Error("Expected the scheduled Work entry");
  return render(
    <WorkCasebook
      entry={entry}
      live={[]}
      recent={[]}
      headingRef={createRef<HTMLHeadingElement>()}
      onRetain={() => {}}
    />,
    { wrapper: harness.wrapper },
  );
}

it("opens maintenance effects for the retained Run on demand", async () => {
  const harness = createBrowserTestHarness();
  const operations: [string, OperationWireValue][] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    operations.push([operation, input]);
    return {
      ok: true,
      data: {
        purpose: "maintenance",
        status: "needs_review",
        canRetrySteps: true,
        steps: [
          {
            key: "exif",
            label: "Image metadata",
            state: "failed",
            startedAt,
            endedAt: completedAt,
            position: 0,
            found: 3,
            done: 1,
            failed: 1,
            skipped: 1,
            left: null,
            pages: 1,
            pausedReason: null,
            pausedUntil: null,
            errors: [
              { at: completedAt, message: "Synthetic extraction failure" },
            ],
            meta: null,
          },
        ],
      },
    };
  });
  try {
    renderCase(job, harness);
    expect(
      screen.getByRole("link", { name: /daily maintenance/i }),
    ).toHaveAttribute("href", expect.stringContaining(runId));
    expect(operations).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: "Recent Run outcomes" }),
    );
    expect(screen.getByText("1 of 2 failed")).toBeVisible();
    expect(
      screen.getAllByRole("link", { name: /daily maintenance/i })[0],
    ).toHaveAttribute("href", expect.stringContaining(previousRunId));
    expect(operations).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: "Recorded step outcomes" }),
    );
    expect(
      await screen.findByText(/Synthetic extraction failure/),
    ).toBeVisible();
    expect(operations).toEqual([["runDetail.steps", { runId }]]);
  } finally {
    restore();
    harness.dispose();
  }
});

it("labels duplicate scan evidence and links to independent review", () => {
  const harness = createBrowserTestHarness();
  try {
    renderCase(
      {
        ...job,
        key: "purchase-discovery",
        label: "Purchase discovery",
        carrier: "pass",
        outcome: "running",
        progress: {
          phase: "likely_duplicates",
          pages: 4,
          processed: null,
          detail: null,
        },
        history: {
          basis: "scheduler",
          samples: [{ outcome: "done", durationMs: 20 }],
          failed: 0,
          settled: 1,
        },
      },
      harness,
    );
    expect(screen.getByText("Likely duplicate scan")).toBeVisible();
    expect(screen.getByText("Recent scheduler triggers")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Compare likely duplicates" }),
    ).toHaveAttribute("href", "/work?cluster=likelyDuplicates");
  } finally {
    harness.dispose();
  }
});
