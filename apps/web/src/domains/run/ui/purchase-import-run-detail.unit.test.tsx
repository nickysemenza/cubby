import { shortcode } from "@cubby/schemas/identifiers";
import { agentUsageEvent } from "@cubby/schemas/purchase-agent-services";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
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
import { importReportBlocks } from "~/domains/run/server/repo/report-run";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/server/testing/run-health.fixtures";
import { Unfolded } from "~/ui/surfaces/disclosure";

import { AgentTokenAccounting } from "./agent-context-breakdown";
import {
  RunImportAgentActive,
  RunImportAgentStopped,
  RunImportControls,
  RunPhotoBatch,
} from "./purchase-import-run-detail";

let harness: ReturnType<typeof createBrowserTestHarness>;
let detailRun: RunDetail;
let restoreDispatch: () => void;
const operationCalls: Array<{ operation: string; input: unknown }> = [];

const run: RunDetail = {
  publicId: shortcode("RUN-4K7M"),
  status: "completed",
  purpose: "mail_import",
  trigger: "manual",
  startedAt: "2026-09-20T16:00:00.000Z",
  endedAt: "2026-09-20T16:03:00.000Z",
  ordersSeen: 3,
  imported: 1,
  updated: 1,
  skipped: 1,
  failureCode: null,
  notes: null,
  retirementReason: null,
  parentRunId: null,
  cause: null,
  attempt: null,
  predecessorRunPublicId: null,
  restartInputs: null,
  successorRunPublicId: null,
  coordinatorModel: "test-model",
  skillRevision: "purchase-import@test",
  runtimeRevision: "pi-durable@test",
  agentModelMs: 3_200,
  source: { kind: "vendor export", vendorName: "Fixture vendor" },
  actor: {
    name: "Fixture member",
    ledgerParty: { id: "LPY-ABCDE12345", name: "Fixture household" },
  },
  vendorAccount: { id: "account-1", label: "Fixture vendor" },
  affectedPurchases: [
    {
      shortcode: "PUR-ABCDE12345",
      displayName: "Fixture purchase",
      orderId: "fixture-order",
    },
  ],
  reportedWork: [],
  controllingMembers: [],
  health: syntheticEndedRunHealth,
  controlHistory: [],
  operations: [
    {
      operationId: "extract-1",
      kind: "extract",
      state: "completed",
      startedAt: "2026-09-20T16:01:00.000Z",
      completedAt: "2026-09-20T16:01:01.000Z",
      error: null,
    },
  ],
  preparedOrders: [],
  targets: [
    {
      id: "target-1",
      targetType: "purchase",
      targetShortcode: "PUR-ABCDE12345",
      targetName: "Fixture purchase",
      sourceId: null,
      sourceLabel: "browser order · fixture-order",
      vendorAccountLabel: "Fixture vendor",
      state: "completed",
      fingerprint: "fixture-fingerprint",
      outcome: "replayed",
      warning: null,
      diff: null,
      completedAt: "2026-09-20T16:03:00.000Z",
    },
  ],
  dispatch: {
    eventId: "event-1",
    state: "started",
    error: null,
    coordinatorStartedAt: "2026-09-20T16:00:01.000Z",
  },
  progress: [],
  latestProgress: null,
};

beforeEach(() => {
  harness = createBrowserTestHarness();
  detailRun = run;
  operationCalls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    operationCalls.push({ operation, input });
    if (operation === "run.work") return { ok: true, data: detailRun };
    // The transcript is a server-composed report slot.
    if (operation === "entityReport.getMany")
      return {
        ok: true,
        data: {
          reports: (input as { slots: string[] }).slots.map((slot) => ({
            slot,
            report: {
              live: false,
              status: detailRun.status,
              blocks:
                slot === "run.import-timeline"
                  ? [
                      {
                        kind: "records",
                        empty: "",
                        rows: detailRun.operations.map((operation) => ({
                          entity: null,
                          id: null,
                          title: operation.kind,
                          trailing: null,
                          key: operation.operationId,
                          at: operation.startedAt,
                          lines: [
                            { text: operation.operationId, tone: "muted" },
                          ],
                        })),
                      },
                    ]
                  : slot === "run.import-targets"
                    ? importReportBlocks("run.import-targets", detailRun)
                    : [],
            },
          })),
        },
      };
    if (operation === "entityReport.get")
      return {
        ok: true,
        data: {
          live: false,
          status: detailRun.status,
          blocks: [{ kind: "note", text: "No structured log entries." }],
        },
      };
    if (operation === "run.control")
      return { ok: true, data: { run: detailRun, successor: null } };
    if (operation === "run.aiUsage")
      return {
        ok: true,
        data: {
          standardCost: 0,
          chargedCost: 0,
          standardUnpricedCount: 0,
          chargedUnpricedCount: 0,
          savings: 0,
          comparedCalls: 0,
          count: 0,
          records: [],
          nextCursor: null,
        },
      };
    if (operation === "photoImport.review")
      return {
        ok: true,
        data: {
          review: {
            runId: run.publicId,
            runStatus: "completed",
            proposals: [],
            unassignedImageIds: [],
          },
          images: [],
          lifecycle: {
            processor: null,
            phase: "completed",
            plannedImageCount: null,
            openBatchCount: 0,
            finalizedImageCount: 0,
            describedImageCount: 0,
            failedImageIds: [],
            skippedImageCount: 0,
            proposedGroupCount: 0,
            committedGroupCount: 0,
            dispatchError: null,
          },
        },
      };
    throw new Error(`Unexpected operation: ${operation}`);
  });
  // The agent conversation route (history, stream, prompt, abort) stays a
  // plain fetch, not an operation dispatch.
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ status: "idle", messages: [], settlements: [] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        ),
      ),
  );
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.unstubAllGlobals();
});

const record = fromPartial<RunOut>({
  id: run.publicId,
  status: "completed",
  purpose: "mail_import",
});

// The generic detail page mounts these in the order the Run declaration lists
// them; each gates its own visibility, so together they are the whole workflow.
function RunImportSlots({ record }: { record: RunOut }) {
  return (
    <>
      <RunImportControls record={record} />
      <RunImportAgentActive record={record} />
      <EntityReportSlot
        slot="run.import-targets"
        id={record.id}
        status={record.status}
      />
      <RunImportAgentStopped record={record} />
    </>
  );
}

describe("import run slots", () => {
  it.each(["running", "completed"] as const)(
    "shows evidence without a separate agent for a %s receipt",
    async (status) => {
      detailRun = {
        ...run,
        status,
        endedAt: status === "running" ? null : run.endedAt,
        restartInputs: null,
        dispatch: {
          state: "managed_by_parent",
          eventId: null,
          coordinatorStartedAt: null,
          error: null,
        },
      };
      render(
        <RunImportSlots record={fromPartial<RunOut>({ ...record, status })} />,
        {
          wrapper: harness.wrapper,
        },
      );
      expect(await screen.findByText("Outcome: replayed")).toBeInTheDocument();
      expect(
        screen.queryByText(/This terminal run is view-only/),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", {
          name: /Connect agent|Abort agent|Send prompt|Retry|Start new run/u,
        }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryAllByRole("button", { name: "Stop run" }),
      ).toHaveLength(status === "running" ? 1 : 0);
    },
  );

  it("shows only the live agent while a run is active", async () => {
    detailRun = { ...run, status: "running", endedAt: null };
    render(
      <RunImportSlots
        record={fromPartial<RunOut>({ ...record, status: "running" })}
      />,
      { wrapper: harness.wrapper },
    );

    // A live run shows the live agent and none of the stopped-run history.
    expect(
      await screen.findByRole("button", { name: "Send prompt" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/This terminal run is view-only/),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    await waitFor(() =>
      expect(operationCalls).toContainEqual({
        operation: "run.control",
        input: { runId: "RUN-4K7M", action: "cancel" },
      }),
    );
  });

  it("keeps terminal evidence view-only while showing the transcript", async () => {
    render(<RunImportSlots record={record} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("1/1 done")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Fixture purchase/u }),
    ).toHaveAttribute("href", expect.stringContaining("PUR-ABCDE12345"));
    expect(screen.getByText("Outcome: replayed")).toBeInTheDocument();
    expect(
      await screen.findByText(/This terminal run is view-only/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Retry unresolved work" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start new run with same inputs" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Terra|Escalate to Sol/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Send prompt" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Abort agent" }),
    ).not.toBeInTheDocument();
  });
});

// Unrelated-source retirement erased the Run's inputs and targets; it must
// explain the empty Run instead of offering controls that cannot succeed.
it("explains an erased retired run and offers no retry or restart", async () => {
  detailRun = {
    ...run,
    status: "needs_review",
    retirementReason: "unrelated_source",
    restartInputs: null,
    parentRunId: shortcode("RUN-5K8N"),
    targets: [],
  };
  render(<RunImportControls record={record} />, { wrapper: harness.wrapper });
  expect(
    await screen.findByText(/inputs and targets were erased/u),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Retry unresolved work" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /Start (new|another) run/u }),
  ).not.toBeInTheDocument();
});

it("shows durable progress and diagnostics alongside photo group review", async () => {
  detailRun = {
    ...run,
    purpose: "photo_inventory",
    targets: [],
    operations: [
      {
        operationId: "group-1",
        kind: "commit_photo_group",
        state: "completed",
        startedAt: "2026-09-20T16:01:00.000Z",
        completedAt: "2026-09-20T16:01:02.000Z",
        error: null,
      },
    ],
  };
  const photoRecord = fromPartial<RunOut>({
    id: run.publicId,
    status: "completed",
    purpose: "photo_inventory",
  });
  render(<RunPhotoBatch record={photoRecord} />, {
    wrapper: harness.wrapper,
  });

  expect(
    await screen.findByRole("heading", { name: "Photo review" }),
  ).toBeInTheDocument();
  expect(screen.queryByText("Run progress")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Durable transcript" }));
  expect(await screen.findByText("group-1")).toBeInTheDocument();
  expect(await screen.findByText("Work at a glance")).toBeInTheDocument();
  expect(screen.getByRole("list", { name: "Run steps" })).toBeInTheDocument();
  expect(screen.getByText("Total run wall time")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Start new run with same inputs" }),
  ).toBeInTheDocument();
  expect(screen.getByText("Photo review complete")).toBeInTheDocument();
  expect(screen.queryByText("Extracted order details")).not.toBeInTheDocument();
  expect(
    await screen.findByText("No agent messages have been recorded yet."),
  ).toBeInTheDocument();
});

it("keeps Restart inputs JSON and matching token accounting folded inside Unfolded while leaving mismatches open", async () => {
  detailRun = {
    ...run,
    restartInputs: {
      purpose: "mail_import",
      trigger: "manual",
      coordinatorModel: "test-model",
      vendor: null,
      vendorAccount: null,
      input: null,
      notes: null,
      skillRevision: "purchase-import@test",
      runtimeRevision: "pi-durable@test",
      targets: [],
    },
  };
  const { rerender } = render(
    <Unfolded>
      <RunImportControls record={record} />
      <AgentTokenAccounting
        piUsage={[
          {
            model: "openai/gpt-5",
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ]}
        recorded={[
          {
            feature: agentUsageEvent.shape.feature.value,
            provider: "openai",
            model: "gpt-5",
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            chargedCost: 0,
            chargedUnpricedCount: 0,
          },
        ]}
        settled
      />
    </Unfolded>,
    { wrapper: harness.wrapper },
  );

  const restartTrigger = await screen.findByRole("button", {
    name: "Restart inputs",
  });
  expect(restartTrigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText(/fields · JSON/u)).toBeInTheDocument();
  expect(
    screen.queryByLabelText("Restart inputs JSON"),
  ).not.toBeInTheDocument();

  const tokenTrigger = screen.getByRole("button", { name: "Token accounting" });
  expect(tokenTrigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText(/matches/u)).toBeInTheDocument();
  expect(
    screen.queryByRole("table", { name: "Token accounting table" }),
  ).not.toBeInTheDocument();

  fireEvent.click(restartTrigger);
  expect(screen.getByLabelText("Restart inputs JSON")).toBeInTheDocument();

  // A settled mismatch stays open even with keepFolded.
  rerender(
    <Unfolded>
      <AgentTokenAccounting
        piUsage={[
          {
            model: "openai/gpt-5",
            inputTokens: 1500,
            outputTokens: 300,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ]}
        recorded={[
          {
            feature: agentUsageEvent.shape.feature.value,
            provider: "openai",
            model: "gpt-5",
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            chargedCost: 0,
            chargedUnpricedCount: 0,
          },
        ]}
        settled
      />
    </Unfolded>,
  );
  expect(
    screen.getByRole("button", { name: "Token accounting" }),
  ).toHaveAttribute("aria-expanded", "true");
  expect(
    screen.getByRole("table", { name: "Token accounting table" }),
  ).toBeInTheDocument();
});

type RunOut = DetailRecordOf<"run">;
