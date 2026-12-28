import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { shortcode } from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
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
import { z } from "zod";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { registerFeaturePluginLoader } from "~/domains/plugin-loader";
import type { RunDetail } from "~/domains/run/run.contract";
import { GenericEntityDetail } from "~/entity/entity-detail/generic-entity-detail";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { preloadEntityWebPlugin } from "~/entity/plugin-loader-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/server/testing/run-health.fixtures";

import { RunConsoleSummary } from "./run-console";
import { RunDeck } from "./run-deck";
import { RunStepTimeline } from "./run-step-timeline";
import { RunTelemetryDeck } from "./run-telemetry-deck";
import type { RunStepView } from "./run-view-model";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
const operationCalls: Array<{ operation: string; input: unknown }> = [];

const initialUrl = window.location.href;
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
  externalGate: {
    gateKey: "shop:LPY-2345",
    provider: "shop",
    label: "Shop · Fixture",
    connected: true,
    status: "rate_limited",
    blockedUntil: at(45),
    streak: 2,
    upstream429Count: 2,
    localDeferralCount: 1,
    lastErrorDetail: "Synthetic 429",
    waitingRunCount: 1,
    updatedAt: at(-5),
  },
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

const syntheticRun: RunDetail = {
  publicId: shortcode("RUN-4K7M"),
  status: "running",
  purpose: "mail_import",
  trigger: "manual",
  startedAt: at(-180),
  endedAt: null,
  ordersSeen: 2,
  imported: 1,
  updated: 1,
  skipped: 0,
  failureCode: null,
  notes: null,
  retirementReason: null,
  parentRunId: null,
  cause: null,
  attempt: null,
  predecessorRunPublicId: null,
  successorRunPublicId: null,
  restartInputs: null,
  coordinatorModel: "synthetic-model",
  skillRevision: "purchase-import@test",
  runtimeRevision: "pi-durable@test",
  agentModelMs: 4_200,
  source: { kind: "email", vendorName: "Fixture Mart" },
  actor: { name: "Fixture member", ledgerParty: null },
  vendorAccount: { id: "va-1", label: "Fixture Mart" },
  affectedPurchases: [
    {
      shortcode: "PUR-4K7M",
      displayName: "Fixture Mart Order",
      orderId: "SYN-1001",
    },
  ],
  reportedWork: [],
  controllingMembers: [],
  health: activeHealth,
  controlHistory: [],
  operations: [],
  preparedOrders: [],
  targets: [
    {
      id: "t1",
      targetType: "purchase",
      targetShortcode: "PUR-4K7M",
      targetName: "Fixture Mart Order",
      sourceId: null,
      sourceLabel: "Email SYN-1001",
      vendorAccountLabel: "Fixture Mart",
      state: "completed",
      fingerprint: "fp-1",
      outcome: "updated",
      warning: null,
      diff: null,
      completedAt: at(-30),
    },
  ],
  dispatch: {
    eventId: "evt-1",
    state: "started",
    error: null,
    coordinatorStartedAt: at(-175),
  },
  progress: [],
  latestProgress: null,
};

const syntheticConversation = {
  runId: "RUN-4K7M",
  status: "running" as const,
  generating: true,
  settlements: [],
  messages: [
    {
      id: "msg-1",
      role: "assistant" as const,
      purpose: "coordinator",
      display: "16:02",
      createdAt: at(-45),
      metadata: {
        costMicros: 125_000,
        contextWindow: 200_000,
        usage: {
          inputTokens: 15_000,
          outputTokens: 600,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 0,
        },
      },
      parts: [
        {
          type: "reasoning" as const,
          text: "Matching receipt totals against ledger entry.",
          startedAt: at(-44),
          durationMs: 3_200,
        },
        {
          type: "tool" as const,
          toolName: "entity_read.get",
          toolCallId: "tc-1",
          input: { entity: "purchase", id: "PUR-4K7M" },
          state: "output-available" as const,
          output: { id: "PUR-4K7M", total: 24.5 },
          durationMs: 140,
          refs: [
            {
              entity: "purchase",
              id: "PUR-4K7M",
              label: "Fixture Mart Order",
            },
          ],
        },
        {
          type: "tool" as const,
          toolName: "entity_read.list",
          toolCallId: "tc-2",
          input: { entity: "expense", purchaseId: "PUR-4K7M" },
          state: "output-available" as const,
          output: { items: [] },
          durationMs: 95,
          refs: [
            {
              entity: "purchase",
              id: "PUR-4K7M",
              label: "Fixture Mart Order",
            },
          ],
        },
      ],
    },
  ],
};

const runRecord = {
  ...entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
    id: "RUN-4K7M",
    status: "running",
    purpose: "mail_import",
  }),
  actions: [],
};

let currentRun: RunDetail;
let failRunWork = false;
beforeEach(() => {
  currentRun = syntheticRun;
  failRunWork = false;
  harness = createBrowserTestHarness();
  operationCalls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    operationCalls.push({ operation, input });
    if (operation === "entity.detail" || operation.startsWith("entityDetail."))
      return { ok: true, data: runRecord };
    if (operation === "entity.graph")
      return {
        ok: true,
        data: { nodes: [], edges: [], branches: [], truncated: false },
      };
    if (operation === "entity.connectedRecordsPreview")
      return { ok: true, data: { views: [] } };
    if (operation === "entity.detailActivity")
      return { ok: true, data: { items: [], nextCursor: null } };
    if (operation === "run.logs")
      return { ok: true, data: { entries: [], truncated: false } };
    if (operation === "entity.list")
      return {
        ok: true,
        data: {
          items: [],
          selectedFields: z.object({ fields: z.array(z.string()) }).parse(input)
            .fields,
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 50,
            totalCount: 0,
            sums: {},
          },
        },
      };
    if (operation === "run.work" && failRunWork)
      throw new Error("Synthetic telemetry error");
    if (operation === "run.work") return { ok: true, data: currentRun };
    if (operation === "run.control")
      return { ok: true, data: { run: syntheticRun, successor: null } };
    if (operation === "run.aiUsage")
      return {
        ok: true,
        data: {
          standardCost: 0.125,
          chargedCost: 0.125,
          standardUnpricedCount: 0,
          chargedUnpricedCount: 0,
          savings: 0,
          comparedCalls: 1,
          count: 1,
          tokensByModel: [
            {
              feature: "purchase-import",
              provider: "openai",
              model: "synthetic-model",
              chargedCost: 0.125,
              chargedUnpricedCount: 0,
              inputTokens: 15_000,
              outputTokens: 600,
              cacheReadTokens: 30_000,
              cacheWriteTokens: 0,
            },
          ],
          records: [],
          nextCursor: null,
        },
      };
    if (
      operation === "entityReport.get" ||
      operation === "entityReport.getMany"
    )
      return { ok: true, data: { reports: [], blocks: [], live: false } };
    return { ok: true, data: {} };
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(syntheticConversation)),
  );
  // Prevent live EventSource connections from failing in happy-dom; use fetch fallback.
  vi.stubGlobal("EventSource", undefined);
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  window.history.replaceState(null, "", initialUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens telemetry from the run overview in one record workspace", async () => {
  registerFeaturePluginLoader();
  await Promise.all([
    preloadEntityWebPlugin("run"),
    preloadEntityWebPlugin("email"),
  ]);
  const view = render(<GenericEntityDetail entity="run" record={runRecord} />, {
    wrapper: harness.wrapper,
  });
  const consoleBody = await screen.findByTestId("run-console");
  expect(consoleBody.closest("[data-record-workspace]")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Record lens" })).toBeNull();
  fireEvent.click(
    within(consoleBody).getByRole("button", { name: "Open Telemetry" }),
  );
  await waitFor(() =>
    expect(harness.router.state.location.hash).toBe("telemetry"),
  );
  // The test router uses memory history. Mirror the fragment the browser would expose.
  window.location.hash = "telemetry";
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  // The deck loads lazily, which can take over a second on a busy CI runner.
  const deck = await screen.findByTestId("run-telemetry-deck", undefined, {
    timeout: 5_000,
  });
  expect(deck.closest("#telemetry")).toBeVisible();
  expect(deck.closest("[data-record-workspace]")).toBeTruthy();
  expect(
    view.container.querySelectorAll("[data-record-workspace]"),
  ).toHaveLength(1);
  // React can retry two suspended sections in turn until their reads answer.
  // The click runs that work inside act(), where no read can answer.
  await waitFor(() => expect(harness.queryClient.isFetching()).toBe(0));
  fireEvent.click(screen.getByRole("button", { name: "Overview" }));
  expect(screen.queryByTestId("run-telemetry-deck")).toBeNull();
});

describe("RunConsoleSummary (Orchard Console)", () => {
  it("distinguishes elapsed time from measured calls on a completed Run", async () => {
    currentRun = {
      ...syntheticRun,
      status: "completed",
      endedAt: at(-169),
      coordinatorModel: null,
    };
    render(
      <RunConsoleSummary
        entity="run"
        record={runRecord}
        layout="dossierBrief"
        onOpenFullRecord={vi.fn()}
        fullRecordLinks={[]}
      />,
      { wrapper: harness.wrapper },
    );
    const details = within(
      await screen.findByRole("region", { name: "Run context" }),
    );
    expect(details.getByText("11.0s")).toBeTruthy();
    expect(details.getByText("4.2s across measured calls")).toBeTruthy();
    expect(details.queryByText("Model")).toBeNull();
  });

  it.each([
    { reader: "the member who controls it", controlledByViewer: true },
    { reader: "another member", controlledByViewer: false },
  ])("tells $reader why a Run waits for permission", async (viewer) => {
    currentRun = {
      ...syntheticRun,
      controlledByViewer: viewer.controlledByViewer,
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
      health: {
        ...syntheticEndedRunHealth,
        verdict: "held",
        waitingOn: {
          cause: "authorization",
          until: null,
          detail: AGENT_AUTHORIZATION_WAIT,
        },
      },
    };
    render(
      <RunConsoleSummary
        entity="run"
        record={runRecord}
        layout="dossierBrief"
        onOpenFullRecord={vi.fn()}
        fullRecordLinks={[]}
      />,
      { wrapper: harness.wrapper },
    );
    expect(
      (await screen.findAllByText(new RegExp(AGENT_AUTHORIZATION_WAIT))).length,
    ).toBeGreaterThan(0);
    expect(
      screen
        .queryAllByRole("link", { name: "Authorize agent" })
        .map((link) => link.getAttribute("href")),
    ).toEqual(
      viewer.controlledByViewer ? ["/api/import/agent/oauth/start"] : [],
    );
  });

  it("renders sticky deck, 2-step armed control confirmation, timeline drawer, and outcomes rail", async () => {
    const onOpenFullRecord = vi.fn();
    render(
      <RunConsoleSummary
        entity="run"
        record={runRecord}
        layout="dossierBrief"
        onOpenFullRecord={onOpenFullRecord}
        fullRecordLinks={[
          { id: "import-purchases", label: "Purchases", count: 1 },
        ]}
      />,
      { wrapper: harness.wrapper },
    );

    // Integrated controls & timing strip loads without duplicate shell, KPI strip, or bridge footer
    const deck = await screen.findByTestId("run-deck");
    expect(deck).toBeTruthy();
    expect(
      within(deck).queryByRole("region", { name: "Run measurements" }),
    ).toBeNull();
    expect(screen.queryByText("In Full Record")).toBeNull();
    const timing = within(deck).getByLabelText("Run timing and telemetry");
    expect(within(timing).getByText("4.2s")).toBeTruthy();
    expect(within(timing).getByText("45K in · 1.2K out")).toBeTruthy();
    expect(within(timing).queryByText("AI cost")).toBeNull();
    expect(within(timing).getByText("Elapsed")).toBeTruthy();
    expect(within(deck).getByText("First issue")).toBeTruthy();
    const details = within(screen.getByRole("region", { name: "Run context" }));
    expect(details.getByText("4.2s across measured calls")).toBeTruthy();
    expect(details.queryByText("Elapsed")).toBeNull();

    // 2-step armed command: clicking Stop run arms preflight without firing control yet
    const stopBtn = screen.getByRole("button", { name: "Stop run" });
    fireEvent.click(stopBtn);
    expect(screen.getByText("Please confirm")).toBeTruthy();
    expect(
      operationCalls.filter((c) => c.operation === "run.control"),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Confirm stop run" }));
    await waitFor(() => {
      expect(
        operationCalls.filter((c) => c.operation === "run.control"),
      ).toHaveLength(1);
    });

    // Timeline drawer auto-opens for a held run and toggles closed/open on click
    expect(screen.getByTestId("run-phase-waterfall")).toBeTruthy();
    const timelineBtn = screen.getByRole("button", { name: /Timeline/ });
    fireEvent.click(timelineBtn);
    expect(screen.queryByTestId("run-phase-waterfall")).toBeNull();
    fireEvent.click(timelineBtn);
    expect(screen.getByTestId("run-phase-waterfall")).toBeTruthy();

    // Telemetry button jumps directly to Full Record section id "telemetry"
    fireEvent.click(within(deck).getByRole("button", { name: /Telemetry/ }));
    expect(onOpenFullRecord).toHaveBeenLastCalledWith("telemetry");
    fireEvent.click(screen.getByRole("button", { name: "Open Telemetry" }));
    expect(onOpenFullRecord).toHaveBeenLastCalledWith("telemetry");
    expect(onOpenFullRecord).toHaveBeenCalledTimes(2);
  });

  it("renders non-duplicate runtime telemetry in RunDeck without headline figures", () => {
    const onOpenTelemetryDeck = vi.fn();
    render(
      <RunDeck
        run={syntheticRun}
        workPhase={null}
        tiles={[]}
        context={{
          latestInputTokens: 45_600,
          contextWindow: 200_000,
          fillPercent: 23,
          totalInputTokens: 45_000,
          totalCacheReadTokens: 30_000,
          cacheHitPercent: 67,
          turnCount: 1,
        }}
        now={NOW}
        hasActiveAgent
        overview={null}
        markers={[]}
        cursorMs={null}
        onSelectTime={vi.fn()}
        onSelectMarker={vi.fn()}
        onExecuteControl={vi.fn()}
        onAbortAgent={vi.fn()}
        controlPending={false}
        controlError={null}
        onOpenTelemetryDeck={onOpenTelemetryDeck}
        onOpenMachinery={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );

    const deck = screen.getByTestId("run-deck");
    expect(
      within(deck).queryByRole("region", { name: "Run measurements" }),
    ).toBeNull();
    const timing = within(deck).getByLabelText("Run timing and telemetry");
    expect(within(timing).getByText("4.2s")).toBeTruthy();
    expect(within(timing).getByText("45K in · 1.2K out")).toBeTruthy();
    expect(within(timing).getByText("67%")).toBeTruthy();
    expect(within(timing).getByText("23%")).toBeTruthy();
    expect(within(timing).queryByText("AI cost")).toBeNull();
    expect(within(timing).getByText("Elapsed")).toBeTruthy();
    fireEvent.click(within(deck).getByRole("button", { name: /Telemetry/ }));
    expect(onOpenTelemetryDeck).toHaveBeenCalledTimes(1);
  });
});

describe("RunTelemetryDeck", () => {
  it("renders as embedded content without forced theme, nested disclosure, or nested main landmark", async () => {
    const onOpenSummary = vi.fn();
    render(
      <RunTelemetryDeck record={runRecord} onOpenSummary={onOpenSummary} />,
      { wrapper: harness.wrapper },
    );

    const deck = await screen.findByTestId("run-telemetry-deck");
    expect(deck.getAttribute("data-theme")).toBeNull();
    expect(deck.querySelector("[data-theme]")).toBeNull();
    expect(deck.querySelector("main")).toBeNull();
    expect(
      screen.queryByText("Declared record sections, fields & audit log"),
    ).toBeNull();

    // Only the first issue gets a badge
    expect(screen.getByTestId("run-annunciator-band")).toBeTruthy();
    expect(screen.getAllByText("First issue")).toHaveLength(1);

    // Console navigation callback
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(onOpenSummary).toHaveBeenCalledTimes(1);
  });

  it("switches between live and historical readings with the picker and L shortcut", async () => {
    render(<RunTelemetryDeck record={runRecord} onOpenSummary={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    const historyButton = await screen.findByRole("button", {
      name: "History",
    });
    expect(historyButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.keyDown(document.body, { key: "l" });
    expect(historyButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("slider", { name: "Clock position" })).toBeTruthy();

    fireEvent.keyDown(document.body, { key: "L" });
    expect(historyButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(historyButton);
    expect(historyButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Live" }));
    expect(historyButton).toHaveAttribute("aria-pressed", "false");
  });

  it("shows blocked imports, failed attempts, trace filters, view modes, and inspector tabs", async () => {
    currentRun = {
      ...syntheticRun,
      status: "failed",
      endedAt: at(-5),
      coordinatorModel: null,
    };
    const commit = {
      type: "tool",
      input: { action: "commit" },
      toolName: "mcp__cubby__purchase_import",
    };
    const parts = [
      {
        type: "reasoning" as const,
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
            {
              stableOrderId: "pond",
              outcome: "created",
              purchaseId: "PUR-4K7M",
              findingCount: 0,
            },
          ],
        },
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ...syntheticConversation,
          messages: [{ ...syntheticConversation.messages[0], parts }],
        }),
      ),
    );

    render(<RunTelemetryDeck record={runRecord} onOpenSummary={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    const blocked = await screen.findByRole("button", {
      name: /Import needs attention/,
    });
    expect(screen.getByRole("button", { name: /Call failed/ })).toBeTruthy();
    expect(screen.queryByText("Committed import")).toBeNull();

    // Filter to Errors hides Thinking rows
    const traceSection = screen.getByRole("region", {
      name: "Synchronized telemetry trace",
    });
    const denseList = within(traceSection).getByRole("list", {
      name: "Trace events",
    });
    fireEvent.click(
      within(traceSection).getByRole("button", { name: "Errors" }),
    );
    expect(
      within(denseList).queryByRole("button", { name: /Thinking/ }),
    ).toBeNull();
    expect(
      within(denseList).getByRole("button", { name: /Call failed/ }),
    ).toBeTruthy();

    // Selecting blocked row locks clock position and populates inspector Details and Payload
    fireEvent.click(blocked);
    const clearBtn = screen.getByRole("button", {
      name: "Clear clock position",
    });
    fireEvent.click(clearBtn);
    expect(
      screen.queryByRole("button", { name: "Clear clock position" }),
    ).toBeNull();
    const inspector = within(screen.getByTestId("telemetry-inspector"));
    expect(await inspector.findByText("Import needs attention")).toBeTruthy();
    expect(inspector.getByText("conflict garden")).toBeTruthy();
    expect(inspector.getByText("created pond")).toBeTruthy();

    fireEvent.click(inspector.getByRole("button", { name: "Payload" }));
    expect(await inspector.findByText(/purchase_import/)).toBeTruthy();

    // Outcomes tab shows affected purchases and targets
    fireEvent.click(inspector.getByRole("button", { name: "Outcomes" }));
    expect(inspector.getByText(/Affected purchases/)).toBeTruthy();
    expect(inspector.getByText(/Targets/)).toBeTruthy();

    // Context tab shows token mix waffle chart
    fireEvent.click(inspector.getByRole("button", { name: "Context" }));
    expect(await inspector.findByText("Token mix")).toBeTruthy();
    expect(
      screen.getByRole("figure", {
        name: /Run token breakdown across cache read, input, cache write, and output/,
      }),
    ).toBeTruthy();

    // Switching to Transcript mode renders transcript view
    fireEvent.click(
      within(traceSection).getByRole("button", { name: "Transcript" }),
    );
    expect(screen.queryByRole("list", { name: "Trace events" })).toBeNull();
    expect(
      traceSection.querySelector("#telemetry-trace-tool-failed"),
    ).toBeTruthy();
  });

  it("arms and confirms run controls and inspects passes from the systems rail", async () => {
    render(<RunTelemetryDeck record={runRecord} onOpenSummary={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    const stopBtn = await screen.findByRole("button", { name: "Stop run" });
    fireEvent.click(stopBtn);
    expect(stopBtn).toHaveAttribute("aria-pressed", "true");
    expect(
      operationCalls.filter((c) => c.operation === "run.control"),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Confirm stop run" }));
    await waitFor(() => {
      expect(
        operationCalls.filter((c) => c.operation === "run.control"),
      ).toHaveLength(1);
    });

    // Run details exposes pass claims and updates the inspector on selection
    const systemsRail = screen.getByRole("complementary", {
      name: "Run details",
    });
    const passBtn = within(systemsRail).getByRole("button", {
      name: /reconcile-pass/,
    });
    fireEvent.click(passBtn);
    expect(passBtn).toHaveAttribute("aria-pressed", "true");
    const inspector = within(screen.getByTestId("telemetry-inspector"));
    expect(await inspector.findByText("reconcile-pass")).toBeTruthy();
    expect(inspector.getByText("pass-1")).toBeTruthy();
  });

  it("renders error display cleanly when telemetry fails to load", async () => {
    failRunWork = true;
    render(<RunTelemetryDeck record={runRecord} onOpenSummary={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText(/Couldn't load run telemetry/)).toBeTruthy();
    expect(screen.getByText("Synthetic telemetry error")).toBeTruthy();
  });
});

describe("RunStepTimeline (TrackTimeline integration)", () => {
  it("renders TrackTimeline execution tracks and preserves run-step testids and toggles", () => {
    const steps: RunStepView[] = [
      {
        key: "fetch",
        position: 1,
        label: "Fetch evidence",
        purpose: "Collect candidate messages.",
        unit: "messages",
        mode: "count",
        phase: "done",
        action: null,
        total: 12,
        processed: 12,
        left: 0,
        fraction: 1,
        countedAt: at(-180),
        boundary: null,
        rate: null,
        ratePaused: false,
        tallies: [],
        reasons: [],
        wait: null,
        page: null,
        errors: [],
        failed: 0,
        startedAt: at(-180),
        endedAt: at(-120),
        durationMs: 60_000,
        results: null,
      },
      {
        key: "reconcile",
        position: 2,
        label: "Reconcile receipts",
        purpose: "Match receipts to ledger entries.",
        unit: "receipts",
        mode: "count",
        phase: "running",
        action: "Matching order SYN-1001",
        total: 10,
        processed: 4,
        left: 6,
        fraction: 0.4,
        countedAt: at(-120),
        boundary: null,
        rate: null,
        ratePaused: false,
        tallies: [],
        reasons: [],
        wait: null,
        page: null,
        errors: [],
        failed: 0,
        startedAt: at(-120),
        endedAt: null,
        durationMs: null,
        results: null,
      },
    ];

    render(<RunStepTimeline steps={steps} />, { wrapper: harness.wrapper });

    expect(screen.getByText("Execution tracks")).toBeTruthy();
    expect(screen.getByText("1 of 2 steps done")).toBeTruthy();
    const tracks = screen.getByRole("list", { name: "Step execution tracks" });
    expect(within(tracks).getByText("1m 0s")).toBeTruthy();

    const fetchRow = screen.getByTestId("run-step-fetch");
    const fetchToggle = within(fetchRow).getByRole("button", {
      name: "Fetch evidence",
    });
    expect(fetchToggle).toHaveAttribute("aria-expanded", "false");

    // Clicking the step row in TrackTimeline expands the matching RunStep row
    fireEvent.click(
      within(tracks).getByRole("button", { name: /Fetch evidence/ }),
    );
    expect(fetchToggle).toHaveAttribute("aria-expanded", "true");
  });
});
