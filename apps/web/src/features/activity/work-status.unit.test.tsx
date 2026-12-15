import type { BackgroundWork } from "@cubby/schemas/background-work";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkPage } from "./work-page";

const now = "2026-11-30T17:00:00.000Z";
const health: WorkStatus = {
  readAt: now,
  lastFinishedAt: null,
  behind: false,
  needsYouCount: 1,
  stuckGroups: [],
  stuckCount: 2,
  sources: { runsAvailable: true, providersAvailable: true },
};
const background: BackgroundWork = {
  observedAt: now,
  groups: [],
  items: [],
  count: 0,
  nextCursor: null,
  nextRelevantAt: null,
  sources: { runsAvailable: true, passesAvailable: true, runsTruncated: false },
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

function renderWork({
  status = health,
  work = background,
  providerAvailable = true,
}: {
  status?: WorkStatus | Error;
  work?: BackgroundWork | Error;
  providerAvailable?: boolean;
}) {
  let extractionError = false;
  const operations: string[] = [];
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation) => {
    operations.push(operation);
    const results: Record<string, OperationWireValue | Error> = {
      "workQueue.status": status,
      "machinery.backgroundWork": work,
      "work.retailerShortlist": extractionError
        ? new Error("Extraction read timed out")
        : {
            retailers: [],
            totalRetailers: 0,
            totalSessions: 0,
            totalOpenPurchases: 0,
            totalOpenAmount: 0,
          },
      "workQueue.diagnostics": {
        observedAt: now,
        groups: [],
        failures: [],
        lastFinishedAt: null,
        sources: {
          runsAvailable: true,
          providersAvailable: providerAvailable,
          unavailableIntegrityChecks: [],
        },
        writeGate: {
          observedAt: now,
          waiting: 0,
          longestCurrentWaitMs: null,
          holderTransactionAgeMs: null,
          retainedRefusalCount: 0,
          refusalCount: null,
        },
      },
    };
    const result = results[operation];
    if (result instanceof Error) throw result;
    return { ok: true, data: result };
  });
  render(
    <WorkPage
      fromRetiredJobs={false}
      tab="engineering"
      setTab={() => {}}
      onStarted={() => {}}
    />,
    { wrapper: harness.wrapper },
  );
  return {
    operations,
    failExtraction: () => {
      extractionError = true;
    },
  };
}

describe("Work health", () => {
  it("keeps background counts visible when the stuck count fails", async () => {
    const { operations } = renderWork({
      status: new Error("Stuck count timed out"),
    });
    expect(await screen.findByText("Stuck count unavailable")).toBeVisible();
    expect(screen.getByText("0 running")).toBeVisible();
    expect(screen.getByText("0 queued or waiting")).toBeVisible();
    expect(await screen.findByText("Nothing is stuck.")).toBeVisible();
    expect(operations).not.toContain("machinery.needsYou");
  });

  it("keeps a known stuck count and reports partial Stuck diagnostics", async () => {
    renderWork({
      work: new Error("Background work unavailable"),
      providerAvailable: false,
    });
    expect(
      await screen.findByText("Running and queued counts unavailable"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "2 stuck across Runs and providers" }),
    ).toBeVisible();
    expect(
      await screen.findByText("Unavailable checks · provider gates"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry stuck work" }),
    ).toBeVisible();
    expect(screen.queryByText("Nothing is stuck.")).toBeNull();
  });

  it("retains Extraction review observations when its own refresh fails", async () => {
    const { failExtraction } = renderWork({});
    const panel = within(
      await screen.findByRole("region", { name: "Extraction review" }),
    );
    expect(
      panel.getByText("No order captures need extraction review."),
    ).toBeVisible();
    failExtraction();
    fireEvent.click(panel.getByRole("button", { name: "Refresh" }));
    expect(await panel.findByText("Extraction read timed out")).toBeVisible();
    expect(panel.getByText(/^Observed/u)).toBeVisible();
    expect(
      panel.getByText("No order captures need extraction review."),
    ).toBeVisible();
    expect(await screen.findByText("Nothing is stuck.")).toBeVisible();
  });
});
