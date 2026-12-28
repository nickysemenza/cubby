import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { runShortcode } from "@cubby/schemas/identifiers";
import type { RunCommand } from "@cubby/schemas/run-commands";
import type { RunHealth } from "@cubby/schemas/run-health";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { RunDetail } from "~/domains/run/run.contract";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/server/testing/run-health.fixtures";

import { RunCommands, useRunVerbAction } from "./run-commands";
import { RunTelemetryDeck } from "./run-telemetry-deck";
import { RunWorkflow } from "./run-workflow";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
const operationCalls: Array<{ operation: string; input: unknown }> = [];

const NOW = Date.now();
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

const activeHealth: RunHealth = {
  ...syntheticEndedRunHealth,
  verdict: "held",
  waitingOn: {
    cause: "rate_limit",
    until: at(45),
    detail: "Vendor rate limit",
  },
  heartbeatAgeS: 14,
  lastProgressAgeS: 20,
  lease: { executor: "purchase-worker", deadline: at(60), expired: false },
  nextWakeAt: at(45),
  wakeSource: "cron",
  cost: {
    micros: 125_000,
    tokensIn: 45_000,
    tokensOut: 1_200,
    byTier: { standard: 125_000, flex: 0 },
  },
  phases: [
    {
      phase: "fetch_evidence",
      label: "fetch_evidence",
      startedAt: at(-180),
      endedAt: at(-60),
      durationMs: 120_000,
      state: "ended",
      waitCause: null,
    },
    {
      phase: "reconcile",
      label: "reconcile",
      startedAt: at(-60),
      endedAt: null,
      durationMs: null,
      state: "held",
      waitCause: "rate_limit",
    },
  ],
  debug: {
    ...syntheticEndedRunHealth.debug,
    passes: [
      {
        name: "reconcile-pass",
        key: "pass-1",
        stage: "waiting",
        attempts: 1,
        maxAttempts: 3,
        waitCause: "rate_limit",
        availableAt: at(45),
        claimToken: null,
        claimDeadline: null,
        lastError: null,
        cursor: { page: 2 },
        durationHistory: [
          { at: at(-90), ms: 1_200 },
          { at: at(-30), ms: 1_800 },
        ],
      },
    ],
  },
};

const runId = runShortcode.parse(testShortcode("run", "console-run"));
const purchaseId = testShortcode("purchase", "console-pur");

function makeRunDetail(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    publicId: runId,
    purpose: "mail_import",
    status: "running",
    trigger: "manual",
    cause: "member_request",
    startedAt: at(-180),
    endedAt: null,
    attempt: 1,
    parentRunId: null,
    predecessorRunPublicId: null,
    successorRunPublicId: null,
    failureCode: null,
    notes: null,
    retirementReason: null,
    ordersSeen: 2,
    imported: 1,
    updated: 0,
    skipped: 0,
    coordinatorModel: "synthetic/model",
    skillRevision: "purchase-import@1",
    runtimeRevision: "pi-durable@1",
    agentModelMs: 2_300,
    restartInputs: null,
    source: { kind: "mail", vendorName: "Synthetic Store" },
    actor: { name: "Alex Morgan", ledgerParty: null },
    vendorAccount: null,
    affectedPurchases: [
      {
        shortcode: purchaseId,
        displayName: "Synthetic Store Order",
        orderId: "SYN-1001",
      },
    ],
    reportedWork: [],
    controllingMembers: [],
    health: activeHealth,
    controlHistory: [],
    operations: [],
    preparedOrders: [],
    targets: [],
    dispatch: {
      eventId: "evt-1",
      state: "started",
      error: null,
      coordinatorStartedAt: at(-175),
    },
    progress: [],
    latestProgress: null,
    availableCommands: [],
    ...overrides,
  };
}

function makeRunRecord(
  overrides: Partial<{
    status: string;
    purpose: string;
    availableCommands: RunCommand[];
  }> = {},
) {
  return entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: runId,
    status: overrides.status ?? "running",
    purpose: overrides.purpose ?? "mail_import",
    availableCommands: overrides.availableCommands ?? [],
  });
}

let currentRun: RunDetail = makeRunDetail();

beforeEach(() => {
  operationCalls.length = 0;
  currentRun = makeRunDetail();
  harness = createBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    operationCalls.push({ operation, input });
    if (operation === "entity.list") {
      return {
        ok: true,
        data: {
          items: [],
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 25,
            totalCount: 0,
            sums: {},
          },
        },
      };
    }
    if (operation === "run.work") return { ok: true, data: currentRun };
    if (operation === "entity.detail")
      return { ok: true, data: makeRunRecord({ status: currentRun.status }) };
    if (operation === "run.command")
      return {
        ok: true,
        data: {
          run: {
            publicId: runId,
            status: "cancelled",
            failureCode: "user_cancelled",
            endedAt: at(0),
          },
          successor: null,
        },
      };
    if (operation === "run.aiUsage")
      return {
        ok: true,
        data: {
          calls: [],
          tokensByModel: [],
          totals: null,
          timeline: [],
        },
      };
    if (operation === "run.logs")
      return { ok: true, data: { entries: [], truncated: false } };
    if (operation === "entityReport.get")
      return { ok: true, data: { title: "Report", blocks: [] } };
    if (operation === "entityReport.getMany")
      return { ok: true, data: { reports: [] } };
    return { ok: true, data: {} };
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.restoreAllMocks();
});

describe("RunCommands revision handling", () => {
  const stopCmd = (revision: string): RunCommand => ({
    id: "cancel",
    label: "Stop run",
    description:
      "Stops this Run after any in-flight tool settles. Already committed records remain intact.",
    tone: "destructive",
    confirm: true,
    revision,
  });
  const pauseCmd = (revision: string): RunCommand => ({
    id: "pause",
    label: "Pause",
    description: "Pauses this Run after its current step; Resume continues it.",
    tone: "outline",
    confirm: false,
    revision,
  });

  it("sends confirm:false commands immediately with revision and gates confirm:true commands behind a two-step confirm", async () => {
    render(
      <RunCommands
        runId={runId}
        commands={[pauseCmd("rev-p1"), stopCmd("rev-c1")]}
      />,
      { wrapper: harness.wrapper },
    );

    // confirm: false fires immediately with revision.
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      expect(operationCalls).toContainEqual({
        operation: "run.command",
        input: { runId, command: "pause", revision: "rev-p1" },
      });
    });

    // confirm: true arms confirmation without firing yet.
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(screen.getByTestId("run-command-confirm")).toBeTruthy();
    expect(
      operationCalls.filter(
        (c) =>
          c.operation === "run.command" &&
          (c.input as { command: string }).command === "cancel",
      ),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Confirm stop run" }));
    await waitFor(() => {
      expect(operationCalls).toContainEqual({
        operation: "run.command",
        input: { runId, command: "cancel", revision: "rev-c1" },
      });
    });
  });

  it("closes an open confirm step with a short explanation when the revision changes", () => {
    const { rerender } = render(
      <RunCommands runId={runId} commands={[stopCmd("rev-1")]} />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(screen.getByTestId("run-command-confirm")).toBeTruthy();

    // Revision changes on a poll: confirm bar closes and explains why.
    rerender(<RunCommands runId={runId} commands={[stopCmd("rev-2")]} />);
    expect(screen.queryByTestId("run-command-confirm")).toBeNull();
    expect(
      screen.getByTestId("run-command-revision-notice").textContent,
    ).toMatch(/changed while you were confirming/i);
  });

  it("closes an open confirm step with an explanation when the command disappears", () => {
    const { rerender } = render(
      <RunCommands runId={runId} commands={[stopCmd("rev-1")]} />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(screen.getByTestId("run-command-confirm")).toBeTruthy();

    rerender(<RunCommands runId={runId} commands={[]} />);
    expect(screen.queryByTestId("run-command-confirm")).toBeNull();
    expect(
      screen.getByTestId("run-command-revision-notice").textContent,
    ).toMatch(/changed while you were confirming/i);
  });
});

describe("RunWorkflow draft survival and fixed order", () => {
  it("preserves text typed in the live steering composer during a send and across run completion", async () => {
    let resolvePrompt!: (response: Response) => void;
    vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith(`/runs/${runId}/agent`) && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolvePrompt = resolve;
        });
      }
      if (url.includes(`/runs/${runId}/agent/stream`)) {
        const body = `data: ${JSON.stringify({
          runId,
          status: "running",
          generating: false,
          messages: [],
          settlements: [],
        })}\n\n`;
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({
          runId,
          status: "idle",
          generating: false,
          messages: [],
          settlements: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const record = makeRunRecord({ status: "running", purpose: "mail_import" });
    const place = {
      surface: "page" as const,
      rows: null,
      opening: "live" as const,
      anchor: (part: string) => part,
      onOpenAll: () => {},
    };

    const { rerender } = render(<RunWorkflow record={record} place={place} />, {
      wrapper: harness.wrapper,
    });

    const input = await screen.findByLabelText("Steer live agent");
    fireEvent.change(input, { target: { value: "Check order SYN-1001" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => expect(resolvePrompt).toBeTypeOf("function"));

    // While the send is in flight, user continues typing a follow-up.
    fireEvent.change(input, {
      target: { value: "Check order SYN-1001 and check shipping" },
    });

    // Send finishes: newly typed text MUST survive instead of being wiped!
    resolvePrompt(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" })).not.toBeDisabled();
    });
    expect(input).toHaveValue("Check order SYN-1001 and check shipping");

    // When the run finishes while mounted, the workflow stays in its opening order.
    currentRun = makeRunDetail({ status: "completed", endedAt: at(0) });
    rerender(
      <RunWorkflow
        record={makeRunRecord({ status: "completed", purpose: "mail_import" })}
        place={place}
      />,
    );
    expect(screen.getByTestId("run-workflow")).toHaveAttribute(
      "data-opening",
      "live",
    );
  });
});

describe("RunTelemetryDeck", () => {
  it("renders health annunciator, inspector, and folded machinery without duplicate commands", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          runId,
          status: "idle",
          generating: false,
          messages: [],
          settlements: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    currentRun = makeRunDetail({ status: "completed", endedAt: at(0) });
    const record = makeRunRecord({ status: "completed" });

    render(<RunTelemetryDeck record={record} />, { wrapper: harness.wrapper });

    const deck = await screen.findByTestId("run-telemetry-deck");
    expect(within(deck).getByTestId("run-annunciator-band")).toBeTruthy();
    expect(within(deck).getByTestId("telemetry-inspector")).toBeTruthy();
    // Telemetry does NOT duplicate run commands or Outcomes tab.
    expect(within(deck).queryByTestId("run-commands")).toBeNull();
    expect(within(deck).queryByRole("button", { name: "Outcomes" })).toBeNull();
    expect(within(deck).queryByText("Summary")).toBeNull();
    // Folded machinery sections exist with summaries.
    expect(within(deck).getByText("Run setup")).toBeTruthy();
    expect(within(deck).getByText("System log")).toBeTruthy();
    expect(within(deck).getByText("Debug")).toBeTruthy();
  });
});

describe("useRunVerbAction", () => {
  it("confirms bulk actions once, reports partial failures, respects command tone, and closes row confirms on revision shift", async () => {
    const runA = runShortcode.parse(testShortcode("run", "bulk-a"));
    const runB = runShortcode.parse(testShortcode("run", "bulk-b"));
    const restartCmdA: RunCommand = {
      id: "restart",
      label: "Restart",
      description: "Starts a fresh run from the saved inputs.",
      confirm: true,
      tone: "outline",
      revision: "rev-a-1",
    };
    const restartCmdB: RunCommand = {
      id: "restart",
      label: "Restart",
      description: "Starts a fresh run from the saved inputs.",
      confirm: true,
      tone: "outline",
      revision: "rev-b-1",
    };
    const rowA = {
      id: runA,
      displayName: "Synthetic Run A",
      availableCommands: [restartCmdA],
    };
    const rowB = {
      id: runB,
      displayName: "Synthetic Run B",
      availableCommands: [restartCmdB],
    };

    const warningSpy = vi.spyOn(toast, "warning");
    const infoSpy = vi.spyOn(toast, "info");
    const executed: Array<{
      runId: string;
      command: string;
      revision: string;
    }> = [];
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "run.command") {
        const payload = input as {
          runId: string;
          command: string;
          revision: string;
        };
        executed.push(payload);
        if (payload.runId === runB) {
          throw new Error("Synthetic refusal on B");
        }
        return { ok: true, data: { run: currentRun, successor: null } };
      }
      return { ok: true, data: null };
    });

    let latestHandles: ReturnType<typeof useRunVerbAction> | null = null;
    function Harness() {
      const handles = useRunVerbAction("restart");
      latestHandles = handles;
      return <div>{handles.dialog}</div>;
    }

    render(<Harness />, { wrapper: harness.wrapper });

    // Server tone propagates to availability for header buttons.
    const avail = latestHandles!.availability!({
      entity: "run",
      surface: "detail",
      rows: [rowA],
    });
    expect(avail).toEqual({ status: "available", tone: "outline" });

    // Bulk confirm opens once without executing immediately.
    await latestHandles!.run!([rowA, rowB]);
    expect(executed).toHaveLength(0);
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: "Restart 2 runs" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByText("Starts a fresh run from the saved inputs."),
    ).toBeTruthy();

    // Confirming attempts EVERY row even when one fails, and reports partial outcome.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Restart 2 runs" }),
    );
    await waitFor(() => expect(executed).toHaveLength(2));
    expect(executed).toEqual([
      { runId: runA, command: "restart", revision: "rev-a-1" },
      { runId: runB, command: "restart", revision: "rev-b-1" },
    ]);
    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith(
        expect.stringContaining("1 of 2 succeeded, 1 failed"),
      ),
    );
    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringContaining("Synthetic Run B: Synthetic refusal on B"),
    );

    // Opening a single-row confirm from the list row menu closes automatically
    // when the cached query updates with a new revision.
    harness.queryClient.setQueryData(["test-run-list"], {
      items: [rowA],
    });
    await latestHandles!.run!([rowA]);
    expect(await screen.findByRole("dialog")).toBeTruthy();

    harness.queryClient.setQueryData(["test-run-list"], {
      items: [
        {
          ...rowA,
          availableCommands: [{ ...restartCmdA, revision: "rev-a-2" }],
        },
      ],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining("This run changed while you were confirming"),
    );
  });
});
