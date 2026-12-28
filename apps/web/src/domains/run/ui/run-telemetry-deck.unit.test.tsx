import type { RunHealth } from "@cubby/schemas/run-health";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { RunDetail } from "~/domains/run/run.contract";
import type { CustomSectionPlace } from "~/entity/entity-detail/detail-slots";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import {
  activeHealth,
  agentSnapshot,
  at,
  emptyRunPageRead,
  makeRunDetail,
  runPageRecord,
  syntheticAgent,
} from "./run-page.fixtures";
import { RunTelemetryDeck } from "./run-telemetry-deck";

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restoreDispatch: () => void;
let currentRun: RunDetail;
let runError: Error | null;
const reportLoad = vi.fn<CustomSectionPlace["reportLoad"]>();

beforeEach(() => {
  reportLoad.mockClear();
  harness = createEditorBrowserTestHarness();
  runError = null;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.work") {
      if (runError) throw runError;
      return { ok: true, data: currentRun };
    }
    if (operation === "entity.detail")
      return { ok: true, data: runPageRecord(currentRun) };
    return emptyRunPageRead(operation, input);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.restoreAllMocks();
});

const renderDeck = (run: RunDetail) => {
  currentRun = run;
  return render(
    <RunTelemetryDeck
      record={runPageRecord(run)}
      place={sectionPlace({ reportLoad })}
    />,
    {
      wrapper: harness.wrapper,
    },
  );
};

describe("Telemetry clock", () => {
  it("switches between live and historical readings with the picker and L shortcut", async () => {
    const run = makeRunDetail();
    syntheticAgent(run.publicId);
    renderDeck(run);
    const history = await screen.findByRole("button", { name: "History" });
    const live = screen.getByRole("button", { name: "Live" });
    const showsHistory = (historical: boolean) => {
      expect(history).toHaveAttribute("aria-pressed", String(historical));
      expect(live).toHaveAttribute("aria-pressed", String(!historical));
      expect(
        screen.queryAllByRole("slider", { name: "Clock position" }),
      ).toHaveLength(historical ? 1 : 0);
    };
    showsHistory(false);

    fireEvent.keyDown(document.body, { key: "l" });
    showsHistory(true);
    fireEvent.keyDown(document.body, { key: "L" });
    showsHistory(false);

    // The shortcut and the picker move one clock.
    fireEvent.click(history);
    showsHistory(true);
    fireEvent.keyDown(document.body, { key: "l" });
    showsHistory(false);
    fireEvent.keyDown(document.body, { key: "l" });
    fireEvent.click(live);
    showsHistory(false);

    // Browser shortcuts on the same key are left alone.
    fireEvent.keyDown(document.body, { key: "l", metaKey: true });
    showsHistory(false);
  });
});

describe("Telemetry trace", () => {
  it("shows blocked imports and failed calls under Errors and inspects each in full", async () => {
    const run = makeRunDetail({ status: "failed", endedAt: at(-5) });
    const agent = syntheticAgent(run.publicId);
    const commit = {
      type: "tool",
      input: { action: "commit" },
      toolName: "mcp__cubby__purchase_import",
    };
    const conversation = agentSnapshot("", null, "idle");
    agent.answerReadsWith(() => ({
      ...conversation,
      messages: [
        {
          ...conversation.messages[0],
          createdAt: at(-50),
          parts: [
            {
              type: "reasoning",
              text: "Checking purchase conflicts.",
              startedAt: at(-50),
              durationMs: 1_500,
            },
            {
              ...commit,
              toolCallId: "failed",
              state: "output-error",
              errorText: "Operation refused",
            },
            {
              ...commit,
              toolCallId: "blocked",
              state: "output-available",
              output: {
                status: "running",
                items: [
                  {
                    stableOrderId: "garden",
                    outcome: "conflict",
                    purchaseId: null,
                    findingCount: 0,
                  },
                ],
              },
            },
          ],
        },
      ],
    }));
    renderDeck(run);

    await screen.findByText("Import needs attention");
    expect(screen.queryByText("Committed import")).toBeNull();
    const region = screen.getByRole("region", {
      name: "Synchronized telemetry trace",
    });
    const trace = within(region);
    const call = (toolCallId: string) =>
      region.querySelector<HTMLElement>(`[data-tool-call-id="${toolCallId}"]`)!;
    expect(call("failed")).toHaveTextContent("Call failed");
    expect(trace.getByText("Checking purchase conflicts.")).toBeVisible();

    fireEvent.click(trace.getByRole("button", { name: "Errors" }));
    expect(trace.queryByText("Checking purchase conflicts.")).toBeNull();
    expect(call("failed")).toHaveTextContent("Call failed");
    expect(call("blocked")).toHaveTextContent("Import needs attention");

    const inspector = within(screen.getByTestId("telemetry-inspector"));
    const inspect = (toolCallId: string) =>
      fireEvent.click(
        within(call(toolCallId)).getAllByRole("button", {
          name: "Inspect",
        })[0]!,
      );
    inspect("failed");
    expect(await inspector.findByText("Operation refused")).toBeVisible();
    inspect("blocked");
    expect(await inspector.findByText("Import needs attention")).toBeVisible();
    expect(inspector.getByText("conflict garden")).toBeVisible();
    expect(inspector.queryByText("Operation refused")).toBeNull();

    fireEvent.click(inspector.getByRole("button", { name: "Payload" }));
    expect(await inspector.findByText(/"commit"/u)).toBeVisible();
    fireEvent.click(inspector.getByRole("button", { name: "Context" }));
    expect(inspector.queryByText(/"commit"/u)).toBeNull();
    fireEvent.click(inspector.getByRole("button", { name: "Details" }));
    expect(await inspector.findByText("conflict garden")).toBeVisible();
  });
});

describe("Telemetry health", () => {
  const heldHealth: RunHealth = {
    ...activeHealth,
    waitingOn: { cause: "quiet_hours", until: at(38), detail: "shop_sync" },
    phases: [
      {
        phase: "listing",
        label: "listing",
        startedAt: at(-1_800),
        endedAt: at(-1_200),
        durationMs: 600_000,
        state: "ended",
        waitCause: null,
      },
      {
        phase: "listing",
        label: "listing",
        startedAt: at(-1_200),
        endedAt: at(-900),
        durationMs: 300_000,
        state: "held",
        waitCause: "quiet_hours",
      },
    ],
  };

  it("counts a hold apart from the compute of the same phase", async () => {
    const run = makeRunDetail({ startedAt: at(-1_800), health: heldHealth });
    syntheticAgent(run.publicId);
    renderDeck(run);
    const waterfall = await screen.findByTestId("run-phase-waterfall");
    const lanes = within(waterfall).getByRole("list", {
      name: "Run phases, steps and public operations",
    });
    expect(lanes).toHaveTextContent("Listing");
    // Ten minutes of work and five on hold, never fifteen of either.
    expect(lanes).toHaveTextContent("10m 0s + 5m 0s held");
    expect(lanes).not.toHaveTextContent("15m 0s");
  });
});

describe("Telemetry load failures", () => {
  /** The section's frame shows a failed read; the deck only reports it. */
  const failure = () => {
    const reported = reportLoad.mock.lastCall?.[0];
    return reported?.error === undefined ? undefined : reported;
  };

  it("reports a first load failure, then draws the deck once a retry loads it", async () => {
    const run = makeRunDetail({ status: "completed", endedAt: at(0) });
    syntheticAgent(run.publicId).answerReadsWith(() =>
      agentSnapshot("Synthetic history", null, "idle"),
    );
    runError = new Error("Synthetic telemetry error");
    renderDeck(run);
    await waitFor(() => expect(failure()?.error).toBe(runError));
    expect(screen.queryByTestId("run-telemetry-deck")).toBeNull();

    const retry = failure()?.retry;
    runError = null;
    retry?.();
    expect(await screen.findByTestId("run-telemetry-deck")).toBeVisible();
    await waitFor(() => expect(failure()).toBeUndefined());
  });

  it("keeps cached telemetry on a failed refresh and clears the failure on retry", async () => {
    const run = makeRunDetail({ status: "completed", endedAt: at(0) });
    syntheticAgent(run.publicId).answerReadsWith(() =>
      agentSnapshot("Synthetic history", null, "idle"),
    );
    renderDeck(run);
    const deck = await screen.findByTestId("run-telemetry-deck");
    runError = new Error("Synthetic refresh error");
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    await waitFor(() => expect(failure()?.error).toBe(runError));
    expect(within(deck).getByTestId("run-annunciator-band")).toBeVisible();
    expect(await within(deck).findByText("Synthetic history")).toBeVisible();

    const retry = failure()?.retry;
    runError = null;
    retry?.();
    await waitFor(() => expect(failure()).toBeUndefined());
    expect(screen.getByTestId("run-telemetry-deck")).toBe(deck);
  });
});
