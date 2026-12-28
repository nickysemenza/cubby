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

import { unifiedRunCommands } from "./run-console-shared";
import { RunDiagnostics } from "./run-detail";
import { RunHealthHeader } from "./run-health-header";
import { RunPhaseWaterfall } from "./run-phase-waterfall";
import { runHealthPollInterval } from "./run-polling";

const NOW = Date.now();
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

// Synthetic: a held shop sync with one exhausted Pass, quiet hours lifting in 38 s.
const heldHealth: RunHealth = {
  ...syntheticEndedRunHealth,
  verdict: "held",
  waitingOn: { cause: "quiet_hours", until: at(38), detail: "shop_sync" },
  heartbeatAgeS: 12,
  lastProgressAgeS: 240,
  lease: { executor: "shop_sync", deadline: at(-60), expired: true },
  nextWakeAt: at(38),
  wakeSource: "cron",
  lastTool: {
    name: "fetch_orders",
    outcome: "completed",
    durationMs: 1_200,
    at: at(-300),
  },
  cost: {
    micros: 420_000,
    tokensIn: 12_000,
    tokensOut: 3_400,
    byTier: { standard: 300_000, flex: 0 },
  },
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
      endedAt: null,
      durationMs: null,
      state: "held",
      waitCause: "quiet_hours",
    },
  ],
  lastWatchdogNudgeAt: at(-180),
  externalGate: {
    gateKey: "shop:LPY-2345",
    provider: "shop",
    label: "Shop · Fixture Member",
    connected: true,
    status: "rate_limited",
    blockedUntil: at(38),
    streak: 3,
    upstream429Count: 3,
    localDeferralCount: 2,
    lastErrorDetail: "Synthetic 429: slow down",
    waitingRunCount: 1,
    updatedAt: at(-10),
  },
  debug: {
    passes: [
      {
        name: "shop_sync",
        key: "fixture-key",
        stage: "stuck",
        cursor: { page: 3 },
        claimToken: null,
        claimDeadline: null,
        availableAt: at(38),
        waitCause: "quiet_hours",
        attempts: 5,
        maxAttempts: 5,
        durationHistory: [{ at: at(-1_200), ms: 1_500 }],
        lastError: "Shop 429",
      },
    ],
  },
};

const detailRun: RunDetail = {
  publicId: shortcode("RUN-4K7M"),
  status: "running",
  purpose: "mail_import",
  trigger: "manual",
  startedAt: at(-1_800),
  endedAt: null,
  ordersSeen: 0,
  imported: 0,
  updated: 0,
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
  coordinatorModel: null,
  skillRevision: null,
  runtimeRevision: null,
  agentModelMs: 0,
  source: { kind: "fixture", vendorName: null },
  actor: { name: null, ledgerParty: null },
  controllingMembers: [],
  controlHistory: [],
  vendorAccount: null,
  affectedPurchases: [],
  reportedWork: [],
  operations: [],
  preparedOrders: [],
  targets: [],
  dispatch: {
    eventId: null,
    state: "started",
    error: null,
    coordinatorStartedAt: at(-1_800),
  },
  progress: [],
  latestProgress: null,
  health: heldHealth,
};

const record = entityReadFixture(entityFieldEnvelopeSchemas.run.detail, {
  id: "RUN-4K7M",
  status: "running",
  purpose: "mail_import",
});

let harness: ReturnType<typeof createBrowserTestHarness>;
let restore: () => void;
const controls: unknown[] = [];

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  harness = createBrowserTestHarness();
  controls.length = 0;
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.work") return { ok: true, data: detailRun };
    if (operation === "entity.detail" || operation.startsWith("entityDetail."))
      return { ok: true, data: { ...record, actions: [] } };
    if (operation === "run.control") {
      controls.push(input);
      return { ok: true, data: { run: detailRun, successor: null } };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(() => {
  restore();
  harness.dispose();
  vi.restoreAllMocks();
});

describe("Run health header", () => {
  it("counts down a Shop backfill retry without offering Wake now", () => {
    const health: RunHealth = {
      ...syntheticEndedRunHealth,
      verdict: "waiting",
      waitingOn: {
        cause: "shop_rate_limited",
        until: at(12),
        detail: "Waiting for Shop",
      },
    };
    const run: RunDetail = {
      ...detailRun,
      purpose: "shop_sync",
      failureCode: "rate_limited",
      health,
    };
    const { rerender } = render(
      <RunHealthHeader run={run} workPhase={null} now={NOW} />,
      { wrapper: harness.wrapper },
    );
    const header = screen.getByTestId("run-health-header");
    expect(within(header).getByText("Waiting for Shop")).toBeInTheDocument();
    expect(header.textContent).toMatch(/Retry at .+ \(\+12 s\)/);
    expect(
      within(header).queryByRole("button", { name: "Wake now" }),
    ).toBeNull();
    expect(
      unifiedRunCommands(run, false).map((command) => command.id),
    ).not.toContain("wake_now");
    expect(runHealthPollInterval(health)).toBe(12_000);

    rerender(<RunHealthHeader run={run} workPhase={null} now={NOW + 5_000} />);
    expect(header.textContent).toMatch(/Retry at .+ \(\+7 s\)/);
    rerender(
      <RunHealthHeader
        run={{
          ...run,
          health: { ...health, verdict: "progressing", waitingOn: null },
        }}
        workPhase={null}
        now={NOW + 12_000}
      />,
    );
    expect(header).toHaveTextContent("Progressing");
    expect(header).not.toHaveTextContent("Waiting for Shop");
  });

  it("states the exact hold, liveness, cost and preflighted recovery", async () => {
    render(<RunDiagnostics record={record} />, { wrapper: harness.wrapper });
    const header = await screen.findByTestId("run-health-header");

    expect(header).toHaveTextContent("Held");
    expect(header.textContent).toMatch(
      /Held for quiet hours · shop_sync until .+ \(\+\d+ s\)/,
    );
    expect(header).toHaveTextContent(
      "External gate: Shop · Fixture Member · Rate limited · 3× 429",
    );
    expect(header).toHaveTextContent("Cubby nudged this Run at");
    expect(header).toHaveTextContent("12 s ago");
    expect(header).toHaveTextContent("expired");
    expect(header).toHaveTextContent("cron");
    expect(header).toHaveTextContent("$0.42");
    expect(header).toHaveTextContent("12,000 in · 3,400 out");
    expect(header).toHaveTextContent("Standard");
    expect(header).not.toHaveTextContent("Flex");

    expect(
      within(header).queryByRole("button", { name: "Resume" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).getByRole("button", { name: "Retry failed slice" }),
    ).toBeInTheDocument();
    expect(
      within(header).getByRole("button", { name: "Copy error" }),
    ).toBeInTheDocument();
    expect(
      within(header).getByRole("button", { name: "Inspect last tool call" }),
    ).toBeInTheDocument();

    // The first click preflights; only the confirmation runs the control.
    fireEvent.click(within(header).getByRole("button", { name: "Wake now" }));
    expect(header).toHaveTextContent("bypassing quiet hours");
    expect(controls).toHaveLength(0);
    fireEvent.click(
      within(header).getByRole("button", { name: "Confirm wake now" }),
    );
    await waitFor(() =>
      expect(controls).toEqual([{ runId: "RUN-4K7M", action: "wake_now" }]),
    );
  });

  it("draws holds apart from compute and opens the raw pass rows", async () => {
    render(<RunDiagnostics record={record} />, { wrapper: harness.wrapper });
    const waterfall = await screen.findByTestId("run-phase-waterfall");
    const lanes = within(waterfall).getByRole("list", {
      name: "Run phases, steps and public operations",
    });
    expect(lanes).toHaveTextContent("Listing");
    expect(lanes).toHaveTextContent("10m 0s");
    expect(lanes).toHaveTextContent("held");
    expect(lanes).toHaveTextContent(
      "Held · Held for quiet hours · open · 20m 0s",
    );

    fireEvent.click(screen.getByRole("button", { name: /Debug/ }));
    const passes = await screen.findByRole("list", { name: "Passes" });
    expect(passes).toHaveTextContent("Shop 429");
    expect(passes).toHaveTextContent("5 / 5");
    expect(passes).toHaveTextContent('"page": 3');
    const debug = document.getElementById("run-debug");
    expect(debug).toHaveTextContent("shop:LPY-2345");
    expect(debug).toHaveTextContent("Synthetic 429: slow down");
  });
});

it("labels the last started operation duration in a repeated lane", () => {
  render(
    <RunPhaseWaterfall
      health={syntheticEndedRunHealth}
      waitUntil={null}
      now={NOW}
      operations={[
        {
          operationId: "first",
          kind: "fetch",
          state: "completed",
          startedAt: at(-20),
          completedAt: at(-10),
          error: null,
        },
        {
          operationId: "second",
          kind: "fetch",
          state: "completed",
          startedAt: at(-8),
          completedAt: at(-6),
          error: null,
        },
      ]}
    />,
  );

  expect(screen.getByText("Last 2.0s")).toHaveAttribute(
    "title",
    "Last started · Public operation elapsed · 2.0s",
  );
});

describe("runHealthPollInterval", () => {
  it("polls fast while progressing, slowly while parked and stops once ended", () => {
    expect(runHealthPollInterval({ verdict: "progressing" })).toBe(3_000);
    for (const verdict of ["waiting", "held", "stalled", "needs_you"] as const)
      expect(runHealthPollInterval({ verdict })).toBe(30_000);
    expect(runHealthPollInterval({ verdict: "ended" })).toBe(false);
  });
});
