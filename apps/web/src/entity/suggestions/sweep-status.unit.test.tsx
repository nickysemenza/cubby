import { testShortcode } from "@cubby/schemas/testing";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SweepStatusLine } from "./sweep-status";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("SweepStatusLine", () => {
  it("renders running step progress from report.data.status instead of window.status", async () => {
    harness = createBrowserTestHarness();
    const runId = testShortcode("run", "running-sweep");
    const queryOptions = entityReport.get.queryOptions({
      slot: "run.steps",
      scope: { kind: "record", id: runId },
    });
    harness.queryClient.setQueryData(queryOptions.queryKey, {
      status: "running",
      live: true,
      blocks: [
        {
          kind: "records",
          rows: [
            {
              id: "step-1",
              title: "Collect candidates",
              state: { kind: "done", label: "Done" },
            },
            {
              id: "step-2",
              title: "Score expenses",
              state: { kind: "running", label: "Running" },
              lines: [{ text: "4 of 12" }],
            },
            {
              id: "step-3",
              title: "Record results",
              state: { kind: "not_reached", label: "Queued" },
            },
          ],
        },
      ],
    });

    render(<SweepStatusLine runId={runId} />, { wrapper: harness.wrapper });

    const output = screen.getByRole("status", { name: "Sweep status" });
    expect(output).toHaveTextContent("running");
    expect(output).toHaveTextContent("step 2 of 3");
    expect(output).toHaveTextContent("Score expenses 4 of 12");
  });

  it("renders completed status and failure count when sweep is no longer running", () => {
    harness = createBrowserTestHarness();
    const runId = testShortcode("run", "done-sweep");
    const queryOptions = entityReport.get.queryOptions({
      slot: "run.steps",
      scope: { kind: "record", id: runId },
    });
    harness.queryClient.setQueryData(queryOptions.queryKey, {
      status: "completed",
      live: false,
      blocks: [
        {
          kind: "records",
          rows: [
            {
              id: "step-1",
              title: "Score expenses",
              state: { kind: "failed", label: "Failed" },
            },
          ],
        },
      ],
    });

    render(<SweepStatusLine runId={runId} />, { wrapper: harness.wrapper });

    const output = screen.getByRole("status", { name: "Sweep status" });
    expect(output).toHaveTextContent("completed · 1 failed");
    expect(output).not.toHaveTextContent("step 1 of 1");
  });
});
