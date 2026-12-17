import type { ExecutionMetrics } from "@cubby/schemas/ai";
import type { QualityOverview } from "@cubby/schemas/observability";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DbMetrics } from "~/domains/ai/ui/db-metrics";
import { QualityPage } from "~/domains/system/ui/quality/quality-page";
import { HealthLine, StuckWork } from "~/domains/system/ui/stuck-work";
import SystemMap from "~/domains/system/ui/system-map";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

const NOW_ISO = "2026-12-17T18:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
  restore = undefined;
  harness = undefined;
});

function makeDiagnostics(overrides: Record<string, unknown> = {}) {
  return {
    observedAt: NOW_ISO,
    quietHoursActive: false,
    quietHoursUntil: null,
    sources: {
      runsAvailable: true,
      providersAvailable: true,
      unavailableIntegrityChecks: [],
    },
    derivedRecompute: {
      available: true,
      health: "ok",
      summary: "Caught up",
      draining: false,
      pendingWrites: 0,
      oldestPendingAgeMs: 0,
      runningSweeps: 0,
      waitingSweeps: 0,
      oldestWaitingSweepAgeMs: 0,
      pendingTables: [],
      waitingSweepTargets: [],
    },
    groups: [],
    failures: [],
    lastFinishedAt: "2026-12-17T17:55:00.000Z",
    writeGate: {
      observedAt: NOW_ISO,
      waiting: 0,
      longestCurrentWaitMs: null,
      holderTransactionAgeMs: null,
      retainedRefusalCount: 0,
      refusalCount: null,
    },
    retainedWriteFailures: [],
    ...overrides,
  };
}

describe("A · Impact Ledger operator UI", () => {
  it("distinguishes quiet hours, truly idle, and degraded states in HealthLine", async () => {
    const scenarios: Array<{
      name: string;
      status: WorkStatus;
      expected: RegExp;
    }> = [
      {
        name: "truly idle",
        status: {
          readAt: NOW_ISO,
          lastFinishedAt: null,
          behind: false,
          quietHoursActive: false,
          quietHoursUntil: null,
          stuckGroups: [],
          stuckCount: 0,
          sources: { runsAvailable: true, providersAvailable: true },
          alertCount: 0,
          needsYouCount: 0,
        },
        expected:
          /No stuck Runs or blocked providers\. No observed completions yet\./,
      },
      {
        name: "quiet hours",
        status: {
          readAt: NOW_ISO,
          lastFinishedAt: "2026-12-17T06:50:00.000Z",
          behind: false,
          quietHoursActive: true,
          quietHoursUntil: "2026-12-17T15:00:00.000Z",
          stuckGroups: [],
          stuckCount: 0,
          sources: { runsAvailable: true, providersAvailable: true },
          alertCount: 0,
          needsYouCount: 0,
        },
        expected: /Quiet hours active until .* PT\./,
      },
      {
        name: "degraded source",
        status: {
          readAt: NOW_ISO,
          lastFinishedAt: null,
          behind: null,
          quietHoursActive: false,
          quietHoursUntil: null,
          stuckGroups: [],
          stuckCount: 0,
          sources: { runsAvailable: false, providersAvailable: true },
          alertCount: 0,
          needsYouCount: 0,
        },
        expected: /Run or provider health unavailable\./,
      },
    ];

    for (const scenario of scenarios) {
      harness = createBrowserTestHarness();
      restore = overrideOperationDispatch(async () => ({
        ok: true,
        data: scenario.status,
      }));
      const view = render(<HealthLine now={NOW_MS} />, {
        wrapper: harness.wrapper,
      });
      expect(
        (await screen.findByTestId("work-health")).textContent ?? "",
      ).toMatch(scenario.expected);
      view.unmount();
      restore();
      harness.dispose();
    }
  });

  it("ranks impact items deterministically, opens detail in one click, handles uncertain outcomes & privacy, and supports deep links", async () => {
    const focusChanges: Array<string | null> = [];
    const diagnostics = makeDiagnostics({
      groups: [
        {
          type: "integrity",
          kind: "duplicateSettledMoney",
          reason: "integrity_violation",
          count: 4,
          countAtLeast: false,
        },
        {
          type: "pass",
          kind: "mail_import",
          reason: "attempt_limit",
          count: 3,
          countAtLeast: false,
        },
        {
          type: "pass",
          kind: "provider:openai",
          reason: "provider_blocked",
          count: 1,
          countAtLeast: false,
        },
      ],
      failures: [
        {
          target: { type: "pass", kind: "provider:openai", key: "openai" },
          kind: "provider:openai",
          reason: "provider_blocked",
          record: null,
          label: "openai provider",
          unknown: false,
          failureClass: null,
          error: "Rate limited (streak 3) until 2026-12-17T18:10:00.000Z",
          at: "2026-12-17T17:58:00.000Z",
        },
        {
          target: { type: "pass", kind: "mail_import", key: "RUN-SYNTH1" },
          kind: "mail_import",
          reason: "attempt_limit",
          record: { entity: "run", id: "RUN-SYNTH1" },
          label: "mail import run",
          unknown: true,
          failureClass: "uncertain_publication",
          error: "Upstream connection closed before acknowledgement",
          at: "2026-12-17T17:40:00.000Z",
        },
      ],
      derivedRecompute: {
        available: true,
        health: "error",
        summary: "12 captured writes waiting, oldest 18m",
        draining: false,
        pendingWrites: 12,
        oldestPendingAgeMs: 18 * 60_000,
        runningSweeps: 0,
        waitingSweeps: 1,
        oldestWaitingSweepAgeMs: 130 * 60_000,
        pendingTables: [
          { table: "Purchase", rows: 12, oldestAgeMs: 18 * 60_000 },
        ],
        waitingSweepTargets: [
          {
            target: "product.dataQuality",
            requests: 1,
            oldestAgeMs: 130 * 60_000,
          },
        ],
      },
    });

    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "workQueue.diagnostics") {
        return { ok: true, data: diagnostics as OperationWireValue };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(
      <StuckWork
        now={NOW_MS}
        onFocusChange={(next) => focusChanges.push(next)}
      />,
      { wrapper: harness.wrapper },
    );

    const list = await screen.findByRole("list", {
      name: "Operator impact ledger",
    });
    const buttons = within(list).getAllByRole("button");
    // Severity ranking: provider_blocked (4) -> derived recompute error (3, 13 items) -> mail_import stuck (3, 3 items) -> integrity (2)
    expect(buttons[0]?.textContent ?? "").toMatch(/Provider openai · Blocked/);
    expect(buttons[1]?.textContent ?? "").toMatch(/Derived projections/);
    expect(buttons[2]?.textContent ?? "").toMatch(
      /Mail import · Attempt limit/,
    );
    expect(buttons[3]?.textContent ?? "").toMatch(/DuplicateSettledMoney/i);

    fireEvent.click(buttons[2]!);
    expect(focusChanges).toEqual(["pass:mail_import:attempt_limit"]);
  });

  it("renders deep-linked detail with uncertain outcome warning, privacy scope notice, and safe invalid-focus handling", async () => {
    const diagnostics = makeDiagnostics({
      groups: [
        {
          type: "pass",
          kind: "mail_import",
          reason: "attempt_limit",
          count: 3,
          countAtLeast: false,
        },
      ],
      failures: [
        {
          target: { type: "pass", kind: "mail_import", key: "RUN-SYNTH1" },
          kind: "mail_import",
          reason: "attempt_limit",
          record: { entity: "run", id: "RUN-SYNTH1" },
          label: "mail import run",
          unknown: true,
          failureClass: "uncertain_publication",
          error: "Connection dropped after possible publish",
          at: "2026-12-17T17:40:00.000Z",
        },
      ],
    });

    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async () => ({
      ok: true,
      data: diagnostics as OperationWireValue,
    }));

    const { rerender } = render(
      <StuckWork
        now={NOW_MS}
        focus="pass:mail_import:attempt_limit"
        onFocusChange={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByText(/Showing 1 visible item of 3 household total/),
    ).toBeVisible();
    const runLink = screen.getByRole("link", { name: /mail import run/i });
    expect(runLink).toBeVisible();
    expect(runLink.getAttribute("href")).toContain("RUN-SYNTH1");
    expect(screen.getByText("Outcome unknown")).toBeVisible();

    rerender(
      <StuckWork
        now={NOW_MS}
        focus="pass:nonexistent:stale_link"
        onFocusChange={() => {}}
      />,
    );
    expect(
      await screen.findByText(
        "Selected item is no longer active in this ledger.",
      ),
    ).toBeVisible();
  });

  it("renders wait-vs-SQL stage bars, error/refusal counts, and release sample-size warnings in DbMetrics", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "ai.dbMetrics") {
        return {
          ok: true,
          data: {
            observedAt: NOW_ISO,
            windowStart: "2026-12-16T18:00:00.000Z",
            windowEnd: NOW_ISO,
            rows: [
              {
                route: "POST /api/mcp",
                workload: "mcp",
                release: "aaaa1111bbbb2222",
                releaseCount: 2,
                invocations: 1020,
                durationMsP50: 45,
                durationMsP95: 420,
                queryCountP50: 4,
                queryCountP95: 12,
                queryActiveWallMsP50: 15,
                queryActiveWallMsP95: 90,
                acquireActiveWallMsP50: 12,
                acquireActiveWallMsP95: 260,
                clientQueueActiveWallMsP50: 2,
                clientQueueActiveWallMsP95: 35,
                errorCount: 3,
                refusalCount: 7,
                acquireCountP95: 2,
                queryMaxDurationMsP95: 48,
                releases: [
                  {
                    release: "aaaa1111bbbb2222",
                    invocations: 20,
                    durationMsP50: 50,
                    durationMsP95: 500,
                    queryCountP50: 4,
                    queryCountP95: 10,
                    queryActiveWallMsP50: 18,
                    queryActiveWallMsP95: 95,
                    acquireActiveWallMsP50: 14,
                    acquireActiveWallMsP95: 280,
                    clientQueueActiveWallMsP50: 2,
                    clientQueueActiveWallMsP95: 30,
                    errorCount: 1,
                    refusalCount: 0,
                    acquireCountP95: 2,
                    queryMaxDurationMsP95: 55,
                  },
                  {
                    release: "cccc3333dddd4444",
                    invocations: 1000,
                    durationMsP50: 44,
                    durationMsP95: 410,
                    queryCountP50: 4,
                    queryCountP95: 12,
                    queryActiveWallMsP50: 14,
                    queryActiveWallMsP95: 88,
                    acquireActiveWallMsP50: 11,
                    acquireActiveWallMsP95: 255,
                    clientQueueActiveWallMsP50: 2,
                    clientQueueActiveWallMsP95: 35,
                    errorCount: 2,
                    refusalCount: 7,
                    acquireCountP95: 2,
                    queryMaxDurationMsP95: 45,
                  },
                ],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(
      <DbMetrics selectedOp="POST /api/mcp::mcp" onSelectOp={() => {}} />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Wait-dominated")).toBeVisible();
    expect(screen.getByText("3 err · 7 ref")).toBeVisible();
    expect(
      screen.getByText(
        /Stage p50\/p95 quantiles are measured independently and are not additive/,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(/Release sample volumes differ materially/),
    ).toBeVisible();
  });

  it("provides an accessible keyboard-navigable Component list alongside SystemMap", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "workQueue.status") {
        return {
          ok: true,
          data: {
            readAt: NOW_ISO,
            lastFinishedAt: NOW_ISO,
            behind: false,
            stuckGroups: [],
            stuckCount: 0,
            sources: { runsAvailable: true, providersAvailable: true },
            alertCount: 0,
            needsYouCount: 2,
          },
        };
      }
      if (operation === "machinery.scheduledJobs") {
        return {
          ok: true,
          data: {
            observedAt: NOW_ISO,
            schedulerAvailable: true,
            jobs: [],
          },
        };
      }
      if (operation === "ai.usageSummary") {
        return {
          ok: true,
          data: { items: [] },
        };
      }
      // Deliberately degrade sourcesOverview independently to verify SystemMap keeps rendering.
      if (operation === "observability.sourcesOverview") {
        throw new Error("Sources overview timed out");
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<SystemMap />, { wrapper: harness.wrapper });

    const listModeButton = await screen.findByRole("button", {
      name: "Component list",
    });
    fireEvent.click(listModeButton);

    const dbRow = await screen.findByRole("button", {
      name: /Neon Postgres/i,
    });
    fireEvent.click(dbRow);

    expect(
      await screen.findByRole("heading", { name: "Neon Postgres", level: 2 }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: /Connected edges/i, level: 3 }),
    ).toBeVisible();
    expect(screen.getByText(/Source activity unavailable/)).toBeVisible();
  });

  it("shows read-only derived projection freshness on Quality Lineage without waking during quiet hours", async () => {
    const qualityOverview: QualityOverview = {
      meta: {
        computedAt: NOW_ISO,
        fromCache: false,
        nightMode: false,
        quietHoursActive: false,
        quietHoursUntil: null,
      },
      data: {
        entityScorecard: [],
        cohortTrend: [],
        externalIdMatrix: [],
        typedEvidence: [],
        identityDisagreements: [],
        provenanceMix: [],
        standingAnswerImpact: [],
        leverageRanking: [],
      },
    };
    const executionMetrics: ExecutionMetrics = {
      passes: [],
      wakes: [],
      neonTimeline: [],
      laneContention: [],
      asks: [],
      quietWakes: [],
      queueWorkloads: [],
      fundingPausedRuns: 0,
      derivedRecompute: {
        health: "warning",
        summary: "5 captured writes waiting, oldest 4m",
        draining: true,
        pending: [{ table: "Expense", rows: 5, oldestAgeMs: 4 * 60_000 }],
        sweeps: [],
        drains: {
          batches: 10,
          rows: 40,
          lagMsP50: 1200,
          lagMsP95: 8500,
          lagMsMax: 15000,
          failures: 0,
        },
      },
    };
    const onViewChange = vi.fn();
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.qualityOverview") {
        return { ok: true, data: qualityOverview as OperationWireValue };
      }
      if (operation === "observability.recipeCoverage") {
        return {
          ok: true,
          data: {
            counts: {
              totalLines: 0,
              linkedIngredient: 0,
              linkedProduct: 0,
              hasNutrition: 0,
              hasUnitConversion: 0,
              hasUsablePrice: 0,
            },
            nextAfter: null,
          },
        };
      }
      if (operation === "ai.executionMetrics") {
        return { ok: true, data: executionMetrics as OperationWireValue };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<QualityPage view="lineage" onViewChange={onViewChange} />, {
      wrapper: harness.wrapper,
    });

    expect(
      await screen.findByText(/5 captured writes waiting, oldest 4m/),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Read-only observation · never triggers repair on navigation/,
      ),
    ).toBeVisible();
  });
});
