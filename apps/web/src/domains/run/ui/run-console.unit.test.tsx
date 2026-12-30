import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { runShortcode } from "@cubby/schemas/identifiers";
import { photoRunReviewResponse } from "@cubby/schemas/photo-import-run";
import type { RunCommand } from "@cubby/schemas/run-commands";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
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
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { shouldToastQueryError } from "~/integrations/tanstack-query/query-error-policy";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";
import { useBulkActions } from "~/ui/data-ink/table/use-bulk-actions";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "~/ui/primitives/dropdown-menu";

import {
  RepairOutcomeSection,
  useBrowserRepairController,
} from "./browser-repair-run-detail";
import { MemberSessionPanel } from "./member-session-panel";
import { RunCommands, useRunVerbAction } from "./run-commands";
import {
  activeHealth,
  agentSnapshot,
  at,
  emptyRunPageRead,
  loadRunPage,
  makeRunDetail,
  runId,
  RunPage,
  runPageRecord,
  syntheticAgent,
} from "./run-page.fixtures";
import { RunTelemetryDeck } from "./run-telemetry-deck";
import { RunTraceSection } from "./run-trace";
import { RunWorkflow } from "./run-workflow";

const purchaseId = testShortcode("purchase", "console-pur");

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
const operationCalls: Array<{ operation: string; input: unknown }> = [];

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
      return {
        ok: true,
        data: makeRunRecord({
          status: currentRun.status,
          availableCommands: currentRun.availableCommands,
        }),
      };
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

  it.each([
    {
      label: "the revision changes",
      nextCommands: [stopCmd("rev-2")],
    },
    {
      label: "the command disappears",
      nextCommands: [],
    },
  ])(
    "closes an open confirm step with a short explanation when $label",
    ({ nextCommands }) => {
      const { rerender } = render(
        <RunCommands runId={runId} commands={[stopCmd("rev-1")]} />,
        { wrapper: harness.wrapper },
      );

      fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
      expect(screen.getByTestId("run-command-confirm")).toBeTruthy();

      rerender(<RunCommands runId={runId} commands={nextCommands} />);
      expect(screen.queryByTestId("run-command-confirm")).toBeNull();
      expect(
        screen.getByTestId("run-command-revision-notice").textContent,
      ).toMatch(/changed while you were confirming/i);
    },
  );

  it("moves focus into inline confirm, restores it on dismissal, and disarms when its menu closes", async () => {
    render(
      <div data-slot="popover-content" data-open="">
        <RunCommands runId={runId} commands={[stopCmd("rev-focus")]} />
      </div>,
      { wrapper: harness.wrapper },
    );

    const trigger = screen.getByRole("button", { name: "Stop run" });
    fireEvent.click(trigger);

    const confirmBox = screen.getByTestId("run-command-confirm");
    const cancelBtn = within(confirmBox).getByRole("button", {
      name: "Cancel",
    });
    expect(document.activeElement).toBe(cancelBtn);

    // Pressing Escape dismisses and restores focus to the trigger.
    fireEvent.keyDown(cancelBtn, { key: "Escape" });
    expect(screen.queryByTestId("run-command-confirm")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-arm and close the enclosing popover: inline confirm disarms cleanly.
    fireEvent.click(trigger);
    expect(screen.getByTestId("run-command-confirm")).toBeTruthy();
    const popover = trigger.closest('[data-slot="popover-content"]')!;
    popover.removeAttribute("data-open");
    popover.setAttribute("data-closed", "");
    await waitFor(() =>
      expect(screen.queryByTestId("run-command-confirm")).toBeNull(),
    );
  });
});

describe("MemberSessionPanel confirmation", () => {
  it("gates End session behind the shared two-step confirmation", async () => {
    const memberRunId = runShortcode.parse(testShortcode("run", "member-sess"));
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      operationCalls.push({ operation, input });
      if (operation === "run.memberSessionRead") {
        return {
          ok: true,
          data: {
            run: memberRunId,
            assignments: [{ record: purchaseId, state: "active" }],
            availableCommands: [
              {
                id: "cancel",
                label: "Stop run",
                description: "Stops this session cleanly.",
                tone: "destructive",
                confirm: true,
                revision: "rev-sess-1",
              },
            ],
          },
        };
      }
      if (operation === "run.command") {
        return {
          ok: true,
          data: {
            run: {
              publicId: memberRunId,
              status: "cancelled",
              failureCode: "user_cancelled",
              endedAt: at(0),
            },
            successor: null,
          },
        };
      }
      return { ok: true, data: {} };
    });

    render(<MemberSessionPanel code={memberRunId} />, {
      wrapper: harness.wrapper,
    });

    const endBtn = await screen.findByRole("button", { name: "End session" });
    fireEvent.click(endBtn);
    // One click must NOT execute the confirm-required command!
    expect(
      operationCalls.filter((c) => c.operation === "run.command"),
    ).toHaveLength(0);
    expect(screen.getByTestId("run-command-confirm")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Confirm end session" }),
    );
    await waitFor(() => {
      expect(operationCalls).toContainEqual({
        operation: "run.command",
        input: {
          runId: memberRunId,
          command: "cancel",
          revision: "rev-sess-1",
        },
      });
    });
  });
});

describe("RunWorkflow draft survival and fixed order", () => {
  const mockRunningAgentStream = () =>
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(`/runs/${runId}/agent/stream`)) {
        const body = `data: ${JSON.stringify({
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
        JSON.stringify({ status: "idle", messages: [], settlements: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

  it("preserves text typed in the live steering composer during an in-flight send", async () => {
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
    const place = sectionPlace({ opening: "live" as const });

    render(<RunWorkflow record={record} place={place} />, {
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
  });

  it("keeps the mounted workflow and draft on a background run.work error and ignores T when hidden", async () => {
    mockRunningAgentStream();

    let failWork = false;
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "run.work") {
        if (failWork) throw new Error("Temporary network hiccup");
        return { ok: true, data: currentRun };
      }
      if (operation === "entity.detail")
        return { ok: true, data: makeRunRecord({ status: currentRun.status }) };
      if (
        operation === "entityReport.get" ||
        operation === "entityReport.getMany"
      )
        return { ok: true, data: { reports: [], blocks: [] } };
      if (operation === "run.aiUsage")
        return {
          ok: true,
          data: { calls: [], tokensByModel: [], totals: null, timeline: [] },
        };
      return { ok: true, data: {} };
    });

    const record = makeRunRecord({ status: "running", purpose: "mail_import" });
    const place = sectionPlace({ opening: "live" as const });

    const { rerender } = render(
      <div data-testid="tab-shell">
        <RunWorkflow record={record} place={place} />
      </div>,
      { wrapper: harness.wrapper },
    );

    const input = await screen.findByLabelText("Steer live agent");
    fireEvent.change(input, { target: { value: "Keep this draft" } });

    // Trigger a background run.work refetch error: workflow and draft MUST survive.
    failWork = true;
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    await screen.findByText("Couldn't refresh run status");
    expect(screen.getByLabelText("Steer live agent")).toHaveValue(
      "Keep this draft",
    );

    // When the enclosing section is hidden (e.g. another tab is active), T must do nothing.
    rerender(
      <div data-testid="tab-shell" hidden>
        <RunWorkflow record={record} place={place} />
      </div>,
    );
    const timelineBtn = screen.getByRole("button", {
      name: /Timeline/i,
      hidden: true,
    });
    expect(timelineBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(document, { key: "t" });
    expect(timelineBtn).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a completed run’s dispatch error in a warning", async () => {
    currentRun = makeRunDetail({
      status: "completed",
      failureCode: "dispatch_failed",
      dispatch: {
        eventId: "evt-1",
        state: "failed",
        error: "Synthetic late dispatch error",
        coordinatorStartedAt: null,
      },
    });
    render(
      <RunWorkflow
        record={makeRunRecord({ status: "completed" })}
        place={sectionPlace()}
      />,
      { wrapper: harness.wrapper },
    );

    const notice = await screen.findByTestId("run-failure-alert");
    expect(notice).toHaveTextContent("Run completed with a warning");
    expect(notice).toHaveTextContent("Synthetic late dispatch error");
    expect(notice).not.toHaveAttribute("role", "alert");
  });

  it("shows the retained Chrome stop code and warning tone on completed product research", async () => {
    currentRun = makeRunDetail({
      purpose: "product_enrichment",
      status: "completed",
      captureStopCode: "denied_domain",
      dispatch: {
        eventId: null,
        state: "failed",
        error: "Synthetic generic Capture error",
        coordinatorStartedAt: null,
      },
    });
    const browserState = {
      stage: "completed",
      observationsUsed: 0,
      maxObservations: 1,
      pendingIntervention: null,
      latestProposal: null,
    } as const;
    function Outcome() {
      const controller = useBrowserRepairController({
        run: currentRun,
        browserState: { ...browserState, visitedPages: [] },
      });
      return (
        <RepairOutcomeSection
          browserState={{ ...browserState, visitedPages: [] }}
          controller={controller}
        />
      );
    }
    render(
      <>
        <RunWorkflow
          record={makeRunRecord({
            status: "completed",
            purpose: "product_enrichment",
          })}
          place={sectionPlace()}
        />
        <Outcome />
      </>,
      { wrapper: harness.wrapper },
    );

    const notice = await screen.findByTestId("run-failure-alert");
    expect(notice).toHaveTextContent("Run completed with a warning");
    expect(notice).toHaveTextContent("Chrome blocked a restricted page.");
    expect(notice).toHaveTextContent("denied_domain");
    expect(notice).not.toHaveTextContent("Synthetic generic Capture error");
    expect(screen.getByText("Completed with warning")).toHaveClass(
      "bg-warning-surface",
    );
  });

  it("mounts the live steering composer when a dispatch_failed run goes live after Retry dispatch", async () => {
    mockRunningAgentStream();

    currentRun = makeRunDetail({
      status: "dispatch_failed",
      failureCode: "dispatch_failed",
      dispatch: {
        eventId: "evt-1",
        state: "failed",
        error: "Synthetic dispatch error",
        coordinatorStartedAt: null,
      },
    });

    const place = sectionPlace();

    const { rerender } = render(
      <RunWorkflow
        record={makeRunRecord({
          status: "dispatch_failed",
          purpose: "mail_import",
        })}
        place={place}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByTestId("run-failure-alert")).toBeTruthy();
    expect(screen.queryByLabelText("Steer live agent")).toBeNull();

    // Retry dispatch transitions the same run to running while `opening` remains "finished".
    currentRun = makeRunDetail({
      status: "running",
      failureCode: null,
      dispatch: {
        eventId: "evt-2",
        state: "started",
        error: null,
        coordinatorStartedAt: at(0),
      },
    });
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    rerender(
      <RunWorkflow
        record={makeRunRecord({ status: "running", purpose: "mail_import" })}
        place={place}
      />,
    );

    expect(await screen.findByLabelText("Steer live agent")).toBeTruthy();
    expect(screen.getByTestId("run-workflow")).toHaveAttribute(
      "data-opening",
      "finished",
    );
  });

  it("mounts live agent work below PhotoImportRunView for a live photo inventory run", async () => {
    const photoRunId = runShortcode.parse(testShortcode("run", "photo-live"));
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(`/runs/${photoRunId}/agent/stream`)) {
        const body = `data: ${JSON.stringify({
          status: "running",
          generating: false,
          messages: [
            {
              id: "pm1",
              role: "assistant",
              purpose: "coordinator",
              display: "12:00",
              createdAt: at(-10),
              parts: [
                { type: "text", text: "Grouping synthetic shelf photos" },
              ],
            },
          ],
          settlements: [],
        })}\n\n`;
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({ status: "idle", messages: [], settlements: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    currentRun = makeRunDetail({
      publicId: photoRunId,
      purpose: "photo_inventory",
      status: "running",
      dispatch: {
        eventId: "evt-photo",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-30),
      },
    });
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "run.work") return { ok: true, data: currentRun };
      if (operation === "entity.detail")
        return {
          ok: true,
          data: entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
            id: photoRunId,
            status: "running",
            purpose: "photo_inventory",
          }),
        };
      if (operation === "photoImport.review") {
        return {
          ok: true,
          data: photoRunReviewResponse.parse({
            images: [],
            review: {
              runId: photoRunId,
              runStatus: "running",
              proposals: [],
              unassignedImageIds: [],
            },
            lifecycle: {
              phase: "grouping",
              processor: "cubby",
              openBatchCount: 0,
              plannedImageCount: 0,
              finalizedImageCount: 0,
              describedImageCount: 0,
              failedImageIds: [],
              skippedImageCount: 0,
              proposedGroupCount: 0,
              committedGroupCount: 0,
              dispatchError: null,
            },
          }),
        };
      }
      if (operation === "run.aiUsage")
        return {
          ok: true,
          data: { calls: [], tokensByModel: [], totals: null, timeline: [] },
        };
      return { ok: true, data: { reports: [], blocks: [] } };
    });

    const photoRecord = entityReadFixture(
      entityFieldEnvelopeSchemas.run.detail,
      {
        id: photoRunId,
        status: "running",
        purpose: "photo_inventory",
      },
    );

    render(
      <RunWorkflow
        record={photoRecord}
        place={sectionPlace({ opening: "live" })}
      />,
      { wrapper: harness.wrapper },
    );

    const photoHeading = await screen.findByText(
      "Cubby is preparing item groups",
    );
    const agentLine = await screen.findByText(
      "Grouping synthetic shelf photos",
    );
    expect(
      photoHeading.compareDocumentPosition(agentLine) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByLabelText("Steer live agent")).toBeTruthy();
  });

  it("puts recovery commands directly on the stuck alert without claiming Wake now is in the header", async () => {
    const wakeCmd: RunCommand = {
      id: "wake_now",
      label: "Wake now",
      description: "Wakes this Run's waiting work now.",
      tone: "outline",
      confirm: true,
      revision: "rev-wake-1",
    };
    currentRun = makeRunDetail({
      status: "running",
      health: {
        ...activeHealth,
        verdict: "stalled",
        waitingOn: null,
        stallReason: "No recent progress recorded",
      },
      availableCommands: [wakeCmd],
    });
    const record = makeRunRecord({
      status: "running",
      purpose: "mail_import",
      availableCommands: [wakeCmd],
    });

    render(
      <RunWorkflow record={record} place={sectionPlace({ opening: "live" })} />,
      { wrapper: harness.wrapper },
    );

    const alert = await screen.findByTestId("run-wait-alert");
    expect(
      within(alert).getByRole("button", { name: "Wake now" }),
    ).toBeTruthy();
    expect(alert.textContent).not.toMatch(/Wake now in the header/i);

    // The page's record is older than this answer, which withdrew every command.
    currentRun = { ...currentRun, availableCommands: [] };
    await act(() => harness.queryClient.refetchQueries());
    await waitFor(() =>
      expect(
        within(screen.getByTestId("run-wait-alert")).queryByRole("button", {
          name: "Wake now",
        }),
      ).toBeNull(),
    );
  });

  it("withdraws repair approvals on observation error or unconfirmed send while keeping the draft", async () => {
    const repairRunId = runShortcode.parse(
      testShortcode("run", "repair-stale"),
    );
    const encoder = new TextEncoder();
    let pushStream!: (chunk: string) => void;
    let errorStream!: (err: Error) => void;
    const makeStream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          pushStream = (chunk) => controller.enqueue(encoder.encode(chunk));
          errorStream = (err) => controller.error(err);
        },
      });
    let refreshResponse: Response | null = null;
    vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(`/runs/${repairRunId}/agent/stream`)) {
        return new Response(makeStream(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (
        url.includes(`/runs/${repairRunId}/browser-decision`) &&
        init?.method === "POST"
      ) {
        throw new Error("Network drop");
      }
      if (refreshResponse) return refreshResponse;
      return new Response(
        JSON.stringify({ status: "running", messages: [], settlements: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    currentRun = makeRunDetail({
      publicId: repairRunId,
      purpose: "purchase_repair",
      status: "running",
      dispatch: {
        eventId: "evt-rep",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-20),
      },
    });
    const repairRecord = entityReadFixture(
      entityFieldEnvelopeSchemas.run.detail,
      {
        id: repairRunId,
        status: "running",
        purpose: "purchase_repair",
      },
    );

    render(
      <RunWorkflow
        record={repairRecord}
        place={sectionPlace({ opening: "live" })}
      />,
      { wrapper: harness.wrapper },
    );

    const interventionPayload = (promptText: string, id = "int-1") => ({
      status: "running",
      messages: [
        {
          id: "rep-m1",
          role: "assistant",
          purpose: "coordinator",
          display: "12:00",
          createdAt: at(-10),
          parts: [{ type: "text", text: "Last good repair trace line" }],
        },
      ],
      settlements: [],
      browserState: {
        stage: "awaiting_member",
        observationsUsed: 1,
        maxObservations: 10,
        visitedPages: [],
        latestProposal: null,
        pendingIntervention: {
          taskId: "task-1",
          interventionId: id,
          kind: "clarification",
          prompt: promptText,
        },
      },
    });

    await waitFor(() => expect(pushStream).toBeTypeOf("function"));
    pushStream(
      `data: ${JSON.stringify(interventionPayload("Sign in to continue"))}\n\n`,
    );

    const noteInput = await screen.findByLabelText("Note for agent");
    fireEvent.change(noteInput, {
      target: { value: "Signed in on synthetic tab" },
    });
    expect(screen.getByText("Last good repair trace line")).toBeTruthy();

    // Stream breaks: approval controls MUST withdraw, last-good trace stays visible.
    errorStream(new Error("Synthetic stream break"));
    await waitFor(() =>
      expect(screen.queryByTestId("repair-intervention")).toBeNull(),
    );
    expect(screen.getByText("Last good repair trace line")).toBeTruthy();

    const freshInterventionResponse = () =>
      new Response(JSON.stringify(interventionPayload("Sign in to continue")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    // Recover via refresh with the SAME intervention: draft is restored!
    refreshResponse = freshInterventionResponse();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Note for agent")).toHaveValue(
      "Signed in on synthetic tab",
    );

    // Unconfirmed send (network failure): approval controls withdraw, unconfirmed alert shows, draft survives!
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByTestId("repair-send-unconfirmed")).toBeTruthy();
    expect(screen.queryByTestId("repair-intervention")).toBeNull();

    // Clicking Check run status gets a fresh snapshot with the same question -> draft restored!
    refreshResponse = freshInterventionResponse();
    fireEvent.click(screen.getByRole("button", { name: "Check run status" }));
    expect(await screen.findByLabelText("Note for agent")).toHaveValue(
      "Signed in on synthetic tab",
    );
  });
});

describe("Repair question authority in the mounted workflow", () => {
  function renderRepair() {
    const id = runShortcode.parse(testShortcode("run", "repair-fence"));
    const agent = syntheticAgent(id);
    currentRun = makeRunDetail({
      publicId: id,
      purpose: "purchase_repair",
      dispatch: {
        eventId: "evt-fence",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-20),
      },
    });
    render(
      <RunWorkflow
        record={entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
          id,
          status: "running",
          purpose: "purchase_repair",
        })}
        place={sectionPlace({ opening: "live" })}
      />,
      { wrapper: harness.wrapper },
    );
    return agent;
  }
  const note = "Signed in on synthetic tab";

  it("retains the live trace after a failed history read and restores controls on resume", async () => {
    const id = runShortcode.parse(testShortcode("run", "repair-fence"));
    const agent = renderRepair();
    await waitFor(() => expect(agent.streams).toHaveLength(1));
    agent.push(agentSnapshot("Latest live trace"));
    await screen.findByText("Latest live trace");
    harness.queryClient.setQueryData(
      ["agent-history", id],
      agentSnapshot("Older history", "old-question", "idle"),
    );

    currentRun = { ...currentRun, status: "paused" };
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    await waitFor(() => expect(agent.reads.length).toBeGreaterThan(0));
    agent.reads.at(-1)!({}, 500);
    await screen.findByText("Couldn't load the agent conversation");
    expect(screen.getByText("Latest live trace")).toBeTruthy();
    expect(screen.queryByText("Older history")).toBeNull();
    expect(screen.queryByTestId("repair-intervention")).toBeNull();

    currentRun = { ...currentRun, status: "running" };
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    await waitFor(() => expect(agent.streams).toHaveLength(2));
    agent.push(agentSnapshot("Resumed trace", "new-question"));
    expect(
      await screen.findByText("Synthetic question new-question"),
    ).toBeTruthy();
    expect(
      screen.queryByText("Couldn't load the agent conversation"),
    ).toBeNull();
  });

  it("withdraws the question when the held stream ends cleanly and restores the draft with it", async () => {
    const agent = renderRepair();
    await waitFor(() => expect(agent.streams).toHaveLength(1));
    agent.push(agentSnapshot("Trace before the end", "int-1"));
    fireEvent.change(await screen.findByLabelText("Note for agent"), {
      target: { value: note },
    });

    agent.end();
    await waitFor(() =>
      expect(screen.queryByTestId("repair-intervention")).toBeNull(),
    );
    expect(screen.getByText("Trace before the end")).toBeTruthy();

    // The next connection confirms the question is still open.
    await waitFor(() => expect(agent.streams).toHaveLength(2), {
      timeout: 3_000,
    });
    agent.push(agentSnapshot("Trace before the end", "int-1"));
    expect(await screen.findByLabelText("Note for agent")).toHaveValue(note);
  });

  it("keeps a sent question locked until a response requested after the send", async () => {
    const agent = renderRepair();
    await waitFor(() => expect(agent.streams).toHaveLength(1));
    agent.push(agentSnapshot("Waiting on you", "int-1"));
    fireEvent.change(await screen.findByLabelText("Note for agent"), {
      target: { value: note },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(agent.decisions).toHaveLength(1));
    agent.decisions[0]!(new Error("Synthetic network drop"));
    await screen.findByTestId("repair-send-unconfirmed");

    // The stream opened before the send delivers the question once more.
    agent.push(agentSnapshot("Delayed line", "int-1"));
    await screen.findByText("Delayed line");
    expect(screen.queryByTestId("repair-intervention")).toBeNull();
    expect(screen.getByTestId("repair-send-unconfirmed")).toBeTruthy();

    // Checking asks again, and only that answer reopens the question.
    fireEvent.click(screen.getByRole("button", { name: "Check run status" }));
    await waitFor(() => expect(agent.reads).toHaveLength(1));
    expect(screen.queryByTestId("repair-intervention")).toBeNull();
    agent.reads[0]!(agentSnapshot("Delayed line", "int-1"));
    expect(await screen.findByLabelText("Note for agent")).toHaveValue(note);
    expect(screen.queryByTestId("repair-send-unconfirmed")).toBeNull();
  });

  it("does not restore an answered question from history cached before the live stream", async () => {
    const id = runShortcode.parse(testShortcode("run", "repair-fence"));
    const agent = renderRepair();
    await waitFor(() => expect(agent.streams).toHaveLength(1));
    agent.push(agentSnapshot("Answered live"));
    await screen.findByText("Answered live");
    // Read while the Run was paused earlier, before this stream.
    harness.queryClient.setQueryData(
      ["agent-history", id],
      agentSnapshot("Older history", "int-1", "idle"),
    );

    currentRun = { ...currentRun, status: "paused" };
    await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    await waitFor(() => expect(agent.reads.length).toBeGreaterThan(0));
    expect(screen.queryByTestId("repair-intervention")).toBeNull();
    expect(screen.getByText("Answered live")).toBeTruthy();
    agent.reads.at(-1)!(agentSnapshot("Current history", "int-2", "idle"));
    expect(await screen.findByText("Synthetic question int-2")).toBeTruthy();
  });
});

describe("Steering draft across run phases", () => {
  it("keeps an unsent instruction through finished, active, inactive and active again", async () => {
    const agent = syntheticAgent(runId);
    agent.answerReadsWith(() =>
      agentSnapshot("Synthetic history", null, "idle"),
    );
    const become = async (status: "completed" | "running") => {
      currentRun = makeRunDetail({
        status,
        endedAt: status === "running" ? null : at(0),
      });
      await invalidateOperationTags(harness.queryClient, ripple.runOnly);
    };
    currentRun = makeRunDetail({ status: "completed", endedAt: at(0) });
    render(
      <RunWorkflow
        record={makeRunRecord({ status: "completed" })}
        place={sectionPlace({ opening: "finished" })}
      />,
      { wrapper: harness.wrapper },
    );
    await screen.findByTestId("run-workflow");
    expect(screen.queryByLabelText("Steer live agent")).toBeNull();

    await become("running");
    fireEvent.change(await screen.findByLabelText("Steer live agent"), {
      target: { value: "Check the synthetic order" },
    });
    await become("completed");
    await waitFor(() =>
      expect(screen.queryByLabelText("Steer live agent")).toBeNull(),
    );
    await become("running");
    expect(await screen.findByLabelText("Steer live agent")).toHaveValue(
      "Check the synthetic order",
    );
  });
});

describe("Agent trace history loading and durable timeline", () => {
  it("does not fetch agent history while a finished trace is folded, shows inline Retry on 500 without toasting, and keeps durable history reachable", async () => {
    const finishedId = runShortcode.parse(testShortcode("run", "trace-fin"));
    currentRun = makeRunDetail({
      publicId: finishedId,
      purpose: "mail_import",
      status: "completed",
      endedAt: at(0),
      actor: {
        name: "Alex Morgan",
        ledgerParty: {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Alex Morgan",
        },
      },
      dispatch: {
        eventId: "evt-fin",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-60),
      },
    });
    const finishedRecord = runPageRecord(currentRun);

    await loadRunPage();
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "run.work") return { ok: true, data: currentRun };
      if (operation === "entity.detail")
        return { ok: true, data: finishedRecord };
      return emptyRunPageRead(operation, input, {
        "run.import-timeline": {
          blocks: [
            {
              kind: "records",
              empty: "",
              rows: [
                {
                  entity: null,
                  id: null,
                  title: "Synthetic durable fetch",
                  trailing: null,
                },
              ],
            },
          ],
        },
      });
    });
    const historyReads: string[] = [];
    let answer = () => new Response("boom", { status: 500 });
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes(`/runs/${finishedId}/agent`))
        return Response.json(null);
      historyReads.push(url);
      return answer();
    });

    // 1. The page a member opens on a finished run, with its trace folded.
    render(<RunPage record={finishedRecord} />, { wrapper: harness.wrapper });
    const trace = await screen.findByRole("region", { name: "Agent trace" });
    const heading = within(trace).getByRole("button", { name: "Agent trace" });
    expect(heading).toHaveAttribute("aria-expanded", "false");
    const history = screen.getByRole("region", {
      name: "Durable operations history",
    });
    await waitFor(() => expect(harness.queryClient.isFetching()).toBe(0));
    expect(historyReads).toEqual([]);

    // 2. Unfolding reads it: a 500 shows inline Retry and no toast fires.
    fireEvent.click(heading);
    await within(trace).findByText("Couldn't load the agent trace");
    expect(historyReads.length).toBeGreaterThan(0);
    expect(within(trace).getByRole("button", { name: "Retry" })).toBeTruthy();

    const historyQuery = harness.queryClient
      .getQueryCache()
      .find({ queryKey: ["agent-history", finishedId] });
    expect(historyQuery).toBeDefined();
    expect(
      shouldToastQueryError(new Error("Agent history responded 500"), {
        meta: historyQuery!.meta,
        getObserversCount: () => 1,
      }),
    ).toBe(false);

    // 3. Retry succeeds, and the durable history opens beside the transcript.
    answer = () =>
      Response.json(agentSnapshot("Finished synthetic import", null, "idle"));
    fireEvent.click(within(trace).getByRole("button", { name: "Retry" }));
    expect(
      await within(trace).findByText("Finished synthetic import"),
    ).toBeTruthy();
    fireEvent.click(
      within(history).getByRole("button", {
        name: "Durable operations history",
      }),
    );
    expect(
      await within(history).findByText("Synthetic durable fetch"),
    ).toBeVisible();
  });

  it("surfaces an initial run.work failure with Retry instead of claiming no agent activity was recorded", async () => {
    const failedId = runShortcode.parse(testShortcode("run", "trace-err"));
    let failWork = true;
    currentRun = makeRunDetail({
      publicId: failedId,
      purpose: "mail_import",
      status: "completed",
      endedAt: at(0),
      dispatch: {
        eventId: "evt-err",
        state: "started",
        error: null,
        coordinatorStartedAt: at(-60),
      },
    });
    const failedRecord = runPageRecord(currentRun);
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "run.work") {
        if (failWork) throw new Error("Run status read failed");
        return { ok: true, data: currentRun };
      }
      if (operation === "entity.detail")
        return { ok: true, data: failedRecord };
      return { ok: true, data: {} };
    });
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json(agentSnapshot("Recovered trace after retry", null, "idle")),
    );

    render(<RunTraceSection record={failedRecord} place={sectionPlace()} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Couldn't load the run")).toBeTruthy();
    expect(
      screen.queryByText("No agent activity was recorded for this run."),
    ).toBeNull();

    failWork = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered trace after retry")).toBeTruthy();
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
    const offeredCmd: RunCommand = {
      id: "restart",
      label: "Start new run",
      description: "Starts a fresh run from the saved inputs.",
      confirm: true,
      tone: "outline",
      revision: "rev-tel-1",
    };
    currentRun = makeRunDetail({
      status: "completed",
      endedAt: at(0),
      availableCommands: [offeredCmd],
    });
    const record = makeRunRecord({
      status: "completed",
      availableCommands: [offeredCmd],
    });

    render(<RunTelemetryDeck record={record} place={sectionPlace()} />, {
      wrapper: harness.wrapper,
    });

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
  it("awaits bulk confirmation, preserves selection on cancel and partial failure, links created runs, uses server row labels, and watches infinite-query cache updates", async () => {
    const runA = runShortcode.parse(testShortcode("run", "bulk-a"));
    const runB = runShortcode.parse(testShortcode("run", "bulk-b"));
    const createdRunA = runShortcode.parse(testShortcode("run", "created-a"));
    const restartCmdA: RunCommand = {
      id: "restart",
      label: "Start new run",
      description: "Starts a fresh run from the saved inputs.",
      confirm: true,
      tone: "outline",
      revision: "rev-a-1",
    };
    const restartCmdB: RunCommand = {
      ...restartCmdA,
      revision: "rev-b-1",
    };
    const retryOpenCmd: RunCommand = {
      id: "retry",
      label: "Open the retry",
      description: "Opens the Run that already took over this one's work.",
      confirm: true,
      tone: "outline",
      revision: "rev-open-1",
    };
    const rowA = {
      id: runA,
      displayName: "Synthetic Run A",
      availableCommands: [restartCmdA, retryOpenCmd],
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
      if (operation === "entity.list") {
        const fields =
          (input as { fields?: string[] } | undefined)?.fields ?? [];
        return {
          ok: true,
          data: {
            items: [
              entityReadFixture(entityFieldEnvelopeSchemas.run.list, {
                id: createdRunA,
                displayName: "Synthetic Created Run A",
                status: "running",
                purpose: "mail_import",
              }),
            ],
            selectedFields: fields,
            meta: {
              hasNextPage: false,
              pageIndex: 0,
              pageSize: 25,
              totalCount: 1,
              sums: {},
            },
          },
        };
      }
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
        return {
          ok: true,
          data: {
            run: currentRun,
            successor: {
              publicId: createdRunA,
              status: "running",
              created: true,
            },
          },
        };
      }
      return { ok: true, data: null };
    });

    let latestHandles: ReturnType<typeof useRunVerbAction> | null = null;
    let latestBulk: ReturnType<typeof useBulkActions<typeof rowA>> | null =
      null;
    function Harness() {
      const handles = useRunVerbAction("restart");
      const retryHandles = useRunVerbAction("retry");
      const bulk = useBulkActions<typeof rowA>({
        config: {
          actions: [
            {
              id: "run-restart",
              label: "Restart",
              onExecute: (rows) => handles.run!(rows.map((r) => r.original)),
            },
          ],
        },
      });
      latestHandles = handles;
      latestBulk = bulk;
      return (
        <div>
          {handles.dialog}
          <DropdownMenu open>
            <DropdownMenuContent>
              {retryHandles.rowMenuItem(rowA)}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      );
    }

    render(<Harness />, { wrapper: harness.wrapper });

    // Row menu uses the server's label ("Open the retry"), not generic "Retry".
    expect(await screen.findByText("Open the retry")).toBeTruthy();

    // Server tone propagates to availability for header buttons.
    const avail = latestHandles!.availability!({
      entity: "run",
      surface: "detail",
      rows: [rowA],
    });
    expect(avail).toEqual({ status: "available", tone: "outline" });

    // Select both rows and start bulk execution: selection MUST NOT clear before confirm!
    latestBulk!.onRowSelectionChange({ [runA]: true, [runB]: true });
    const fakeRows = [rowA, rowB].map(
      (original) =>
        ({ id: original.id, original }) as unknown as CubbyRow<typeof rowA>,
    );
    const bulkAction = latestBulk!.getAvailableActions(fakeRows)[0]!;
    const cancelRunPromise = latestBulk!.executeAction(bulkAction, fakeRows);

    const cancelDialog = await screen.findByRole("dialog");
    expect(
      within(cancelDialog).getByRole("heading", {
        name: "Start new run 2 runs",
      }),
    ).toBeTruthy();
    expect(executed).toHaveLength(0);
    // Selection stays intact while the dialog is open.
    expect(latestBulk!.rowSelection).toEqual({ [runA]: true, [runB]: true });

    // Cancelling keeps both rows selected.
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    await cancelRunPromise;
    expect(latestBulk!.rowSelection).toEqual({ [runA]: true, [runB]: true });

    // Confirming attempts EVERY row, clears succeeded A, keeps failed B selected,
    // and includes created successor link in the toast.
    const confirmRunPromise = latestBulk!.executeAction(bulkAction, fakeRows);
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Start new run 2 runs",
      }),
    );
    await confirmRunPromise;
    expect(executed).toEqual([
      { runId: runA, command: "restart", revision: "rev-a-1" },
      { runId: runB, command: "restart", revision: "rev-b-1" },
    ]);
    // Only failed row B stays selected!
    await waitFor(() =>
      expect(latestBulk!.rowSelection).toEqual({ [runB]: true }),
    );
    await waitFor(() =>
      expect(warningSpy).toHaveBeenCalledWith(
        expect.stringContaining("1 of 2 succeeded, 1 failed"),
        expect.objectContaining({ description: expect.anything() }),
      ),
    );
    const warningCall = warningSpy.mock.calls.find(
      ([message]) =>
        typeof message === "string" &&
        message.includes("1 of 2 succeeded, 1 failed"),
    );
    expect(warningCall?.[0]).toContain(
      "Synthetic Run B: Synthetic refusal on B",
    );
    const toastOptions = warningCall?.[1] as
      | { description?: ReactNode }
      | undefined;
    const toastView = render(<>{toastOptions?.description}</>, {
      wrapper: harness.wrapper,
    });
    const successorLink = await toastView.findByRole("link", {
      name: "Synthetic Created Run A",
    });
    expect(successorLink).toHaveAttribute("href", `/runs/${createdRunA}`);
    toastView.unmount();

    // Infinite-query list cache (`pages[].items`) auto-closes an open confirm when revision shifts.
    const infiniteKey = [
      "operation",
      "entity.list",
      "infinite",
      { entity: "run", input: { entity: "run" } },
    ] as const;
    harness.queryClient.setQueryData(infiniteKey, {
      pages: [{ items: [rowA] }],
      pageParams: [0],
    });
    const shiftPromise = latestHandles!.run!([rowA]);
    expect(await screen.findByRole("dialog")).toBeTruthy();

    harness.queryClient.setQueryData(infiniteKey, {
      pages: [
        {
          items: [
            {
              ...rowA,
              availableCommands: [{ ...restartCmdA, revision: "rev-a-2" }],
            },
          ],
        },
      ],
      pageParams: [0],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(shiftPromise).resolves.toEqual({ success: false });
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining("This run changed while you were confirming"),
    );
  });

  /** One restartable run, as a list row carries it. */
  const restartable = (seed: string, revision: string) => ({
    id: runShortcode.parse(testShortcode("run", seed)),
    displayName: "Synthetic Run",
    availableCommands: [
      {
        id: "restart",
        label: "Start new run",
        description: "Starts a fresh run from the saved inputs.",
        confirm: true,
        tone: "outline",
        revision,
      } satisfies RunCommand,
    ],
  });
  const detailKey = (id: string) => [
    "operation",
    "entity.detail",
    { entity: "run", id },
  ];
  const listKey = [
    "operation",
    "entity.list",
    "infinite",
    { entity: "run", input: { entity: "run" } },
  ];

  function renderVerb() {
    const latest: { handles: ReturnType<typeof useRunVerbAction> | null } = {
      handles: null,
    };
    function VerbHarness() {
      const handles = useRunVerbAction("restart");
      latest.handles = handles;
      return <div>{handles.dialog}</div>;
    }
    const view = render(<VerbHarness />, { wrapper: harness.wrapper });
    return { ...view, handles: () => latest.handles! };
  }

  /** The promise's result, or "unsettled" once every queued task has run. */
  const settled = async (promise: Promise<unknown>) =>
    Promise.race([
      promise,
      new Promise((resolve) => setTimeout(() => resolve("unsettled"), 20)),
    ]);

  it("settles a confirmation whose page unmounts in the same render batch", async () => {
    const { handles, unmount } = renderVerb();
    let batched!: Promise<unknown>;
    act(() => {
      batched = Promise.resolve(
        handles().run!([restartable("batch-a", "rev-1")]),
      );
      unmount();
    });
    expect(await settled(batched)).toEqual({ success: false });

    // A handle kept past the unmount has no dialog left to open.
    const late = Promise.resolve(
      handles().run!([restartable("batch-a", "rev-1")]),
    );
    expect(await settled(late)).toEqual({ success: false });
  });

  it("settles the first confirmation when a second replaces it in the same batch", async () => {
    const { handles } = renderVerb();
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = Promise.resolve(
        handles().run!([restartable("replace-a", "rev-1")]),
      );
      second = Promise.resolve(
        handles().run!([restartable("replace-b", "rev-1")]),
      );
    });
    expect(await settled(first)).toEqual({ success: false });
    expect(await settled(second)).toBe("unsettled");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await settled(second)).toEqual({ success: false });
  });

  it("keeps a fresher selection's confirmation open over an old cached detail row until that row really changes", async () => {
    const infoSpy = vi.spyOn(toast, "info");
    infoSpy.mockClear();
    const selected = restartable("baseline", "rev-2");
    const old = restartable("baseline", "rev-1");
    harness.queryClient.setQueryData(detailKey(selected.id), old, {
      updatedAt: 1,
    });
    harness.queryClient.setQueryData(listKey, {
      pages: [{ items: [old] }],
      pageParams: [0],
    });
    const { handles } = renderVerb();
    let confirmation!: Promise<unknown>;
    act(() => {
      confirmation = Promise.resolve(handles().run!([selected]));
    });
    await screen.findByRole("dialog");
    expect(await settled(confirmation)).toBe("unsettled");

    // Another page of the same list leaves the old row as it was.
    act(() => {
      harness.queryClient.setQueryData(
        listKey,
        (list: { pages: unknown[]; pageParams: number[] } | undefined) => ({
          pages: [...list!.pages, { items: [restartable("other", "rev-9")] }],
          pageParams: [0, 1],
        }),
      );
    });
    // The detail catching up to the selection confirms it.
    act(() => {
      harness.queryClient.setQueryData(detailKey(selected.id), selected);
    });
    expect(await settled(confirmation)).toBe("unsettled");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(infoSpy).not.toHaveBeenCalled();

    act(() => {
      harness.queryClient.setQueryData(
        detailKey(selected.id),
        restartable("baseline", "rev-3"),
      );
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await settled(confirmation)).toEqual({ success: false });
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining("This run changed while you were confirming"),
    );
  });

  it("stays open and locked until the command settles, and shows a failure in place", async () => {
    const errorSpy = vi.spyOn(toast, "error");
    errorSpy.mockClear();
    const answers: Array<(answer: "refuse" | "accept") => void> = [];
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation !== "run.command") return { ok: true, data: null };
      const answer = await new Promise((resolve) => answers.push(resolve));
      if (answer === "refuse") throw new Error("Synthetic refusal");
      return { ok: true, data: { run: currentRun, successor: null } };
    });
    const { handles } = renderVerb();
    let confirmation!: Promise<unknown>;
    act(() => {
      confirmation = Promise.resolve(
        handles().run!([restartable("in-place", "rev-1")]),
      );
    });
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", {
      name: "Start new run",
    });
    // A double click sends the command once.
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    const working = await within(dialog).findByRole("button", {
      name: "Working…",
    });
    expect(working).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(await settled(confirmation)).toBe("unsettled");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(answers).toHaveLength(1);

    act(() => answers[0]!("refuse"));
    expect(await within(dialog).findByText(/Synthetic refusal/u)).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(await settled(confirmation)).toBe("unsettled");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start new run" }),
    );
    await waitFor(() => expect(answers).toHaveLength(2));
    act(() => answers[1]!("accept"));
    await expect(confirmation).resolves.toMatchObject({ success: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("dismisses when the run changes between arming and the dialog's first render", async () => {
    const selected = restartable("race", "rev-1");
    harness.queryClient.setQueryData(detailKey(selected.id), selected);
    const { handles } = renderVerb();
    let confirmation!: Promise<unknown>;
    act(() => {
      confirmation = Promise.resolve(handles().run!([selected]));
      harness.queryClient.setQueryData(
        detailKey(selected.id),
        restartable("race", "rev-2"),
      );
    });
    expect(await settled(confirmation)).toEqual({ success: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
