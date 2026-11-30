import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { WORK_WINDOW_SCHEDULE } from "@cubby/schemas/kernel/work-windows";
import type {
  MaintenanceRunSummary,
  MaintenanceStatus,
} from "@cubby/schemas/maintenance";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "~/entity/components/ref-link/reference-title";
import { useRunPolling } from "~/features/run/run-polling";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  MaintenanceRunCard,
  type MaintenanceRunOperations,
  maintenanceRefetchInterval,
} from "./maintenance-run-card";

const zeroImages = {
  current: 0,
  pending: 0,
  waiting: 0,
  skipped: 0,
  failed: 0,
  reviewNeeded: 0,
  remaining: 0,
};

const pass = (
  overrides: Partial<MaintenanceRunSummary> = {},
): MaintenanceRunSummary => ({
  runId: parseShortcodeFor("run", "RUN-4K7M"),
  status: "completed",
  trigger: "scheduled",
  startedAt: "2026-09-12T05:00:00.000Z",
  endedAt: "2026-09-12T05:41:00.000Z",
  failure: null,
  steps: 14,
  failedSteps: 0,
  current: null,
  ...overrides,
});

const status = (
  overrides: Partial<MaintenanceStatus> = {},
  backlog: Partial<MaintenanceStatus["backlog"]> = {},
): MaintenanceStatus => ({
  active: null,
  last: null,
  backlog: {
    staleImageMetadata: 0,
    originalsMissing: 0,
    metadataExtractionFailed: 0,
    staleRecipeTotals: 0,
    unembeddedEntities: 0,
    pendingUploads: 0,
    imageProcessing: { description: zeroImages, cutout: zeroImages },
    ...backlog,
  },
  computedAt: "2026-09-12T12:00:00.000Z",
  ...overrides,
});

function createOperations(read: MaintenanceStatus) {
  const launches: number[] = [];
  const statusOp = maintenance.status.withTransport(async () => read);
  const runOp = maintenance.run.withTransport(async () => {
    launches.push(Date.now());
    return {
      runId: parseShortcodeFor("run", "RUN-2222"),
      existing: false,
    };
  });
  return {
    launches,
    operations: {
      status: statusOp.queryOptions,
      run: runOp.mutationOptions,
    } satisfies MaintenanceRunOperations,
  };
}

let harness: ReturnType<typeof createBrowserTestHarness>;

describe("MaintenanceRunCard", () => {
  beforeEach(() => {
    harness = createBrowserTestHarness();
    harness.queryClient.setQueryData(
      machinery.workSchedule.queryOptions({}).queryKey,
      { version: 1, windows: WORK_WINDOW_SCHEDULE },
    );
    const queryKey = referenceTitleQueryOptions("run", "RUN-4K7M").queryKey;
    harness.queryClient.setQueryDefaults(queryKey, { enabled: false });
    const label: ReferenceTitle = {
      title: "Synthetic maintenance pass",
      emoji: null,
      qualifier: null,
      fact: null,
    };
    harness.queryClient.setQueryData(queryKey, label);
  });
  afterEach(() => {
    harness.dispose();
  });

  it("shows the last pass, its failures and the waiting backlog", async () => {
    const { operations, launches } = createOperations(
      status(
        {
          last: pass({ status: "needs_review", failedSteps: 2 }),
        },
        { staleImageMetadata: 12, originalsMissing: 3 },
      ),
    );
    render(<MaintenanceRunCard operations={operations} />, {
      wrapper: harness.wrapper,
    });
    expect(
      await screen.findByText("2 steps with failures", { exact: false }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Backlog and image processing" }),
    );
    expect(screen.getByText(/awaiting EXIF\/GPS extraction/)).toBeVisible();
    expect(screen.getByText(/missing in storage/)).toBeVisible();
    expect(screen.queryByText(/awaiting a search embedding/)).toBeNull();
    // The pass names its Run through the shared record link, never a bare id.
    expect(
      await screen.findByRole("link", { name: /Synthetic maintenance pass/ }),
    ).toHaveAttribute("href", expect.stringContaining("RUN-4K7M"));
    expect(screen.queryByText(/RUN-4K7M/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(launches).toHaveLength(1));
  });

  it("disables Run now and shows the current step while a pass runs", async () => {
    const { operations } = createOperations(
      status({
        active: pass({
          status: "running",
          endedAt: null,
          current: {
            position: 3,
            label: "EXIF/GPS extraction",
            state: "running",
            found: 5560,
            done: 3840,
            failed: 0,
            skipped: 0,
            left: 1720,
            pausedReason: null,
            pausedUntil: null,
          },
        }),
      }),
    );
    render(<MaintenanceRunCard operations={operations} />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText(/Step 3 of 14/)).toBeInTheDocument();
    expect(screen.getByText("EXIF/GPS extraction")).toBeVisible();
    expect(screen.getByText(/1,720 left/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Running…" })).toBeDisabled();
  });

  it("updates mounted polling from the saved receipt and resumes at a local boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T20:15:00Z"));
    const running = { status: "running", trigger: "scheduled" };
    const polling = renderHook(() => useRunPolling(), {
      wrapper: harness.wrapper,
    });
    expect(polling.result.current.runPollInterval(running, 5_000)).toBe(false);
    await act(async () => {
      harness.queryClient.setQueryData(
        machinery.workSchedule.queryOptions({}).queryKey,
        {
          version: 2,
          windows: [
            { startHour: 12, startMinute: 16, durationMinutes: 20, opens: [] },
          ],
        },
      );
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(polling.result.current.runPollInterval(running, 5_000)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(polling.result.current.runPollInterval(running, 5_000)).toBe(5_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
    });
    expect(polling.result.current.runPollInterval(running, 5_000)).toBe(false);
    polling.unmount();
    vi.useRealTimers();
  });

  it("follows edited routine windows and stays quiet without a saved schedule", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T20:15:00Z"));
    const running = status({ active: pass({ status: "running" }) });
    const edited = {
      windows: [
        { startHour: 12, startMinute: 10, durationMinutes: 20, opens: [] },
      ],
    };
    expect(maintenanceRefetchInterval(running)).toBe(false);
    expect(
      maintenanceRefetchInterval(running, { windows: WORK_WINDOW_SCHEDULE }),
    ).toBe(false);
    expect(maintenanceRefetchInterval(running, edited)).toBe(5_000);
    vi.setSystemTime(new Date("2026-11-28T20:29:56Z"));
    expect(maintenanceRefetchInterval(running, edited)).toBe(false);
    vi.useRealTimers();
  });

  it("polls an active member pass and stops when it is paused", () => {
    expect(maintenanceRefetchInterval(undefined)).toBe(false);
    expect(maintenanceRefetchInterval(status({ last: pass() }))).toBe(false);
    expect(
      maintenanceRefetchInterval(
        status({ active: pass({ status: "running", trigger: "manual" }) }),
      ),
    ).toBe(5_000);
    expect(
      maintenanceRefetchInterval(
        status({ active: pass({ status: "paused", trigger: "manual" }) }),
      ),
    ).toBe(false);
  });
});
