import type { SchedulerStatus } from "@cubby/schemas/kernel/scheduler-status";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { QueueSchedulerPage } from "./queue-scheduler-page";

const NOW = Date.parse("2027-01-15T18:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const syntheticSnapshot: SchedulerStatus = {
  observedAt: at(0),
  machineryAvailable: true,
  quietHoursActive: false,
  quietHoursEndsAt: null,
  drain: null,
  dirty: {
    neonHasDirty: true,
    lastNotifiedAt: at(-1),
    lastDrainedAt: at(-2),
  },
  slots: {
    passesRunning: 2,
    passesCapacity: 8,
    askBatchSize: 4,
    scopeBatchSize: 32,
    immediateToRoutineRatio: "4:1",
    activeRuns: 1,
    coordinatorCapacity: 4,
  },
  lanes: [
    {
      lane: "money",
      scopesReadyImmediate: 39_500,
      scopesReadyRoutine: 420,
      scopesClaimed: 32,
      scopesWaiting: 0,
      asksReadyImmediate: 12,
      asksReadyRoutine: 40,
      asksClaimed: 2,
      passesRunning: 1,
      passesDue: 1,
      passesWaiting: 0,
      passesFailed: 0,
      driftsPending: 5,
    },
    {
      lane: "catalog",
      scopesReadyImmediate: 0,
      scopesReadyRoutine: 14,
      scopesClaimed: 0,
      scopesWaiting: 0,
      asksReadyImmediate: 3,
      asksReadyRoutine: 0,
      asksClaimed: 1,
      passesRunning: 1,
      passesDue: 4,
      passesWaiting: 1,
      passesFailed: 1,
      driftsPending: 0,
    },
    {
      lane: "mail",
      scopesReadyImmediate: 0,
      scopesReadyRoutine: 0,
      scopesClaimed: 0,
      scopesWaiting: 0,
      asksReadyImmediate: 0,
      asksReadyRoutine: 0,
      asksClaimed: 0,
      passesRunning: 0,
      passesDue: 0,
      passesWaiting: 0,
      passesFailed: 0,
      driftsPending: 0,
    },
  ],
  scopes: [
    {
      kind: "bankEvent",
      lane: "money",
      rank: 0,
      immediateReady: 39_500,
      routineReady: 420,
      claimed: 32,
      waiting: 0,
      stuck: 0,
      oldestReadyAt: at(-18),
    },
    {
      kind: "fields",
      lane: "catalog",
      rank: 2,
      immediateReady: 0,
      routineReady: 14,
      claimed: 0,
      waiting: 0,
      stuck: 0,
      oldestReadyAt: at(-6),
    },
  ],
  asks: [
    {
      feature: "image.process",
      label: "a cloud image result",
      lane: "catalog",
      partition: "image.ai",
      partitionSlots: 8,
      partitionInFlight: 1,
      weight: 3,
      immediateQueued: 3,
      routineQueued: 0,
      claimed: 1,
      external: 0,
      nextBatchSlots: 3,
      oldestQueuedAt: at(-1),
    },
    {
      feature: "statement-history-classification",
      label: "statement history classification",
      lane: "money",
      partition: null,
      partitionSlots: null,
      partitionInFlight: 0,
      weight: 1,
      immediateQueued: 12,
      routineQueued: 40,
      claimed: 2,
      external: 0,
      nextBatchSlots: 1,
      oldestQueuedAt: at(-9),
    },
  ],
  passes: [
    {
      name: "image.metadata",
      lane: "catalog",
      weight: 3,
      running: 1,
      dueImmediate: 3,
      dueRoutine: 1,
      waiting: 1,
      failed: 1,
      nextTickSlots: 4,
      lastDurationMs: 420,
      lastDoneAt: at(-1),
      detail: "facts · product.readFacts (12 pages)",
      actionTarget: {
        name: "image.metadata",
        key: "00000000-0000-0000-0000-000000000001:rev1",
        state: "failed",
        routine: true,
        canPromote: true,
        canRetry: true,
        lastError: "Synthetic transient error",
      },
    },
    {
      name: "statement.classify-history",
      lane: "money",
      weight: 3,
      running: 1,
      dueImmediate: 1,
      dueRoutine: 0,
      waiting: 0,
      failed: 0,
      nextTickSlots: 2,
      lastDurationMs: 1_500,
      lastDoneAt: at(-2),
      actionTarget: null,
    },
  ],
  recentPasses: [
    {
      id: 1,
      name: "image.metadata",
      lane: "catalog",
      startedAt: at(-2),
      doneAt: at(-1),
      durationMs: 420,
    },
    {
      id: 2,
      name: "statement.classify-history",
      lane: "money",
      startedAt: at(-3),
      doneAt: at(-2),
      durationMs: 1_500,
    },
  ],
};

let harness: ReturnType<typeof createBrowserTestHarness>;
let restore: () => void = () => {};

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restore();
  harness.dispose();
});

describe("QueueSchedulerPage", () => {
  it("shows isolated write-gate lanes, WDRR fair-share preview, lane filtering, and pass controls", async () => {
    const calls: { operation: string; input: unknown }[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "machinery.schedulerStatus") {
        return { ok: true, data: syntheticSnapshot };
      }
      if (operation === "machinery.drainNow") {
        return {
          ok: true,
          data: {
            id: "drain-00000000-0000-0000-0000-000000000001",
            existing: false,
          },
        };
      }
      if (operation === "machinery.promotePass") {
        return { ok: true, data: { promoted: true } };
      }
      if (operation === "machinery.retryPass") {
        return { ok: true, data: { retried: true } };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    render(
      <QueueSchedulerPage
        paneSwitcher={<span>Switcher</span>}
        renderedAt={NOW}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByRole("heading", { name: "Write-gate lanes" }),
    ).toBeInTheDocument();

    // Both catalog and money asks are visible with WDRR fair-share preview.
    const table = screen.getByRole("table");
    expect(within(table).getByText("a cloud image result")).toBeInTheDocument();
    expect(
      within(table).getByText("statement history classification"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Next Ask claim preview (4-slot WDRR)"),
    ).toBeInTheDocument();

    // Clicking the Catalog lane card filters out Money asks.
    const catalogCard = screen.getByRole("button", { name: "Catalog lane" });
    fireEvent.click(catalogCard);
    expect(within(table).getByText("a cloud image result")).toBeInTheDocument();
    expect(
      within(table).queryByText("statement history classification"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show all lanes" }),
    ).toBeInTheDocument();

    // Drain now triggers machinery.drainNow.
    fireEvent.click(screen.getByRole("button", { name: "Drain now" }));
    await waitFor(() =>
      expect(calls.some((c) => c.operation === "machinery.drainNow")).toBe(
        true,
      ),
    );

    // Switch to Passes tab and trigger Promote & Retry.
    fireEvent.click(screen.getByRole("button", { name: "Passes" }));
    expect(
      screen.getByText("Next Durable Object pass tick (8-slot WDRR)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("facts · product.readFacts (12 pages)"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Promote" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        operation: "machinery.promotePass",
        input: {
          name: "image.metadata",
          key: "00000000-0000-0000-0000-000000000001:rev1",
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        operation: "machinery.retryPass",
        input: {
          name: "image.metadata",
          key: "00000000-0000-0000-0000-000000000001:rev1",
        },
      }),
    );
  });
});
