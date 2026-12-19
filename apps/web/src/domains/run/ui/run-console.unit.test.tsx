import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { shortcode } from "@cubby/schemas/identifiers";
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

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { RunDetail } from "~/domains/run/run.contract";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { syntheticEndedRunHealth } from "~/server/testing/run-health.fixtures";

import { RunConsoleSummary } from "./run-console";
import { RunStepTimeline } from "./run-step-timeline";
import { RunTelemetryDeck } from "./run-telemetry-deck";
import type { RunStepView } from "./run-view-model";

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
beforeEach(() => {
  currentRun = syntheticRun;
  harness = createBrowserTestHarness();
  operationCalls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    operationCalls.push({ operation, input });
    if (operation === "entity.detail" || operation.startsWith("entityDetail."))
      return { ok: true, data: runRecord };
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
  vi.unstubAllGlobals();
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

    // Sticky deck loads with unified health gauges & controls
    const deck = await screen.findByTestId("run-deck");
    expect(deck).toBeTruthy();
    expect(screen.getByText("Held")).toBeTruthy();
    const details = within(screen.getByRole("region", { name: "Run context" }));
    expect(details.getByText("4.2s across measured calls")).toBeTruthy();
    expect(details.queryByText("Elapsed")).toBeNull();

    // 2-step armed command: clicking Stop run arms preflight without firing control yet
    const stopBtn = screen.getByRole("button", { name: "Stop run" });
    fireEvent.click(stopBtn);
    expect(screen.getByText("Armed")).toBeTruthy();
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

    // Deck button jumps to Full Record / Telemetry Deck
    fireEvent.click(within(deck).getByRole("button", { name: /Deck/ }));
    expect(onOpenFullRecord).toHaveBeenCalledTimes(1);
  });
});

describe("RunTelemetryDeck (Full Record)", () => {
  it("shows blocked imports and failed attempts in the table and inspector", async () => {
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
    render(
      <RunTelemetryDeck
        entity="run"
        record={runRecord}
        onOpenSummary={vi.fn()}
        fallbackRecordBody={null}
      />,
      { wrapper: harness.wrapper },
    );
    const blocked = await screen.findByRole("button", {
      name: /Import needs attention/,
    });
    expect(screen.getByRole("button", { name: /Call failed/ })).toBeTruthy();
    expect(screen.queryByText("Committed import")).toBeNull();
    fireEvent.click(blocked);
    const inspector = within(screen.getByTestId("telemetry-inspector"));
    expect(await inspector.findByText("Import needs attention")).toBeTruthy();
    expect(inspector.getByText("conflict garden")).toBeTruthy();
    expect(inspector.getByText("created pond")).toBeTruthy();
  });

  it("renders 8-tile ISA-18.2 annunciator with First-out badge, Clock Lock, and fallback record disclosure", async () => {
    const onOpenSummary = vi.fn();
    render(
      <RunTelemetryDeck
        entity="run"
        record={runRecord}
        onOpenSummary={onOpenSummary}
        fallbackRecordBody={
          <div data-detail-section="fields">Fallback declared fields</div>
        }
      />,
      { wrapper: harness.wrapper },
    );

    const annunciator = await screen.findByTestId("run-annunciator-band");
    expect(annunciator).toBeTruthy();
    // External gate is rate_limited -> should own the single 1st (first-out) badge
    expect(screen.getAllByText("1st")).toHaveLength(1);

    // Active Runs start live. Clock Lock opens historical scrubbing.
    const clockLock = screen.getByRole("button", { name: /Clock Lock/ });
    expect(clockLock).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(clockLock);
    expect(clockLock).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("slider", { name: "Clock position" })).toBeTruthy();
    fireEvent.click(clockLock);
    expect(clockLock).toHaveAttribute("aria-pressed", "false");

    // Fallback record body remains mounted for #hash deep links & E2E helpers
    expect(screen.getByText("Fallback declared fields")).toBeTruthy();

    // Inspector Context tab surfaces the 10x10 WaffleChart token mix
    fireEvent.click(
      within(screen.getByTestId("telemetry-inspector")).getByRole("button", {
        name: "Context",
      }),
    );
    expect(await screen.findByText("Token mix")).toBeTruthy();
    expect(
      screen.getByRole("figure", {
        name: /Run token breakdown across cache read, input, cache write, and output/,
      }),
    ).toBeTruthy();

    // Console button returns to Orchard Console
    fireEvent.click(screen.getByRole("button", { name: /Console/ }));
    expect(onOpenSummary).toHaveBeenCalledTimes(1);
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
