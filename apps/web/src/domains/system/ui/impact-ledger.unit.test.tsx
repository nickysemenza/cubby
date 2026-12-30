import type { QualityOverview } from "@cubby/schemas/observability";
import type {
  ProjectionFreshness,
  WorkStatus,
} from "@cubby/schemas/work-status";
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
      queuedSweeps: 0,
      sweepsKnown: true,
      oldestWaitingSweepAgeMs: 0,
      pendingTables: [],
      waitingSweepTargets: [],
    },
    otherMemberStuckWork: false,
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
  it("distinguishes truly idle, active work, quiet hours, and degraded states in HealthLine", async () => {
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
          activeCount: 0,
          quietHoursActive: false,
          quietHoursUntil: null,
          stuckGroups: [],
          stuckCount: 0,
          sources: { runsAvailable: true, providersAvailable: true },
          alertCount: 0,
          needsYouCount: 0,
        },
        expected:
          /Idle · no active or stuck Runs\. No observed completions yet\./,
      },
      {
        name: "healthy active work",
        status: {
          readAt: NOW_ISO,
          lastFinishedAt: "2026-12-17T17:55:00.000Z",
          behind: false,
          activeCount: 2,
          quietHoursActive: false,
          quietHoursUntil: null,
          stuckGroups: [],
          stuckCount: 0,
          sources: { runsAvailable: true, providersAvailable: true },
          alertCount: 0,
          needsYouCount: 0,
        },
        expected: /No stuck Runs or blocked providers \(2 active\)\./,
      },
      {
        name: "quiet hours",
        status: {
          readAt: NOW_ISO,
          lastFinishedAt: "2026-12-17T06:50:00.000Z",
          behind: false,
          activeCount: 0,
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

  it("ranks impact items deterministically, labels auth_required honestly, and surfaces coarse member-privacy notice", async () => {
    const focusChanges: Array<string | null> = [];
    const diagnostics = makeDiagnostics({
      otherMemberStuckWork: true,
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
          kind: "account_sync",
          reason: "auth_required",
          count: 2,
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
          failureClass: "rate_limited",
          error: "Rate limited (streak 3) until 2026-12-17T18:10:00.000Z",
          at: "2026-12-17T17:58:00.000Z",
        },
        {
          target: { type: "pass", kind: "account_sync", key: "RUN-AUTH1" },
          kind: "account_sync",
          reason: "auth_required",
          record: { entity: "run", id: "RUN-AUTH1" },
          label: "account sync run",
          unknown: false,
          failureClass: "agent_authorization_required",
          controlledByViewer: true,
          error: "Waiting for agent authorization",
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
        queuedSweeps: 1,
        sweepsKnown: true,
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

    const { rerender } = render(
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
    expect(buttons[0]?.textContent ?? "").toMatch(/Provider openai · Blocked/);
    expect(buttons[1]?.textContent ?? "").toMatch(/Derived projections/);
    expect(buttons[2]?.textContent ?? "").toMatch(
      /Needs auth.*Account sync · Auth required/,
    );
    expect(buttons[3]?.textContent ?? "").toMatch(/DuplicateSettledMoney/i);
    expect(
      screen.getByText(/Another household member has stuck private work/),
    ).toBeVisible();

    fireEvent.click(buttons[2]!);
    expect(focusChanges).toEqual(["pass:account_sync:auth_required"]);
    rerender(
      <StuckWork
        now={NOW_MS}
        focus="pass:account_sync:auth_required"
        onFocusChange={() => {}}
      />,
    );
    expect(
      (
        await screen.findByRole("link", { name: "Authorize agent" })
      ).getAttribute("href"),
    ).toBe("/api/import/agent/oauth/start");

    // Active provider rate limit shows next eligible retry, enforces the limit, and links to Sources.
    rerender(
      <StuckWork
        now={NOW_MS}
        focus="pass:provider:openai:provider_blocked"
        onFocusChange={() => {}}
      />,
    );
    expect(
      await screen.findByRole("link", { name: "Open AI providers in Sources" }),
    ).toHaveAttribute(
      "href",
      "/system/sources?source=ai&focus=pass%3Aprovider%3Aopenai%3Aprovider_blocked",
    );
    const inspector = document.querySelector<HTMLElement>(
      "[data-impact-inspector-focus]",
    );
    expect(inspector).not.toBeNull();
    const retryTerm = within(inspector!).getByText("Next eligible retry");
    expect(retryTerm).toBeVisible();
    expect(retryTerm.nextElementSibling).toHaveTextContent("+10 min");
    expect(
      screen.queryByRole("button", {
        name: /Clear block|Clear expired block/i,
      }),
    ).toBeNull();
  });

  it("moves keyboard focus into the inspector on open, restores it to the triggering row after navigating inside, and handles invalid focus safely", async () => {
    const diagnostics = makeDiagnostics({
      groups: [
        {
          type: "pass",
          kind: "mail_import",
          reason: "unknown_outcome",
          count: 1,
          countAtLeast: false,
        },
        {
          type: "integrity",
          kind: "duplicateSettledMoney",
          reason: "integrity_violation",
          count: 2,
          countAtLeast: false,
        },
      ],
      failures: [
        {
          target: { type: "pass", kind: "mail_import", key: "RUN-SYNTH1" },
          kind: "mail_import",
          reason: "unknown_outcome",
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

    const { rerender } = render(<StuckWork now={NOW_MS} />, {
      wrapper: harness.wrapper,
    });

    const rowButtonA = await screen.findByRole("button", {
      name: /Mail import · Unknown outcome/i,
    });
    fireEvent.click(rowButtonA);

    const runLink = await screen.findByRole("link", {
      name: /mail import run/i,
    });
    expect(runLink).toBeVisible();
    expect(runLink.getAttribute("href")).toContain("RUN-SYNTH1");
    expect(screen.getByText("Outcome unknown")).toBeVisible();
    // Focus moved inside the inspector container (desktop card or phone sheet) on open,
    // and the focus wrapper preserves flex height constraints for vertical scrolling.
    const focusWrapper = document.querySelector(
      "[data-impact-inspector-focus]",
    );
    expect(focusWrapper?.className).toContain("min-h-0");
    expect(focusWrapper?.className).toContain("flex-1");
    expect(
      document.activeElement?.closest(
        "[data-impact-inspector-focus], [role='dialog']",
      ) !== null,
    ).toBe(true);

    // Navigate to item B inside the inspector with J, then close: focus restores to triggering row A.
    fireEvent.keyDown(document, { key: "j" });
    expect(
      await screen.findByText(/Standing data-integrity findings/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(document.activeElement).toBe(rowButtonA);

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

  it("renders three independent p95 stage bars, HTTP 429/503 labels, degraded release breakdown, and preserves last-good snapshot on null refresh", async () => {
    let callCount = 0;
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "ai.dbMetrics") {
        callCount += 1;
        if (callCount > 1) {
          return {
            ok: true,
            data: {
              rows: null,
              buckets: null,
              releasesAvailable: false,
              observedAt: "2026-12-17T18:05:00.000Z",
              windowStart: "2026-12-16T18:05:00.000Z",
              windowEnd: "2026-12-17T18:05:00.000Z",
            },
          };
        }
        return {
          ok: true,
          data: {
            observedAt: NOW_ISO,
            windowStart: "2026-12-16T18:00:00.000Z",
            windowEnd: NOW_ISO,
            buckets: [],
            releasesAvailable: false,
            rows: [
              {
                route: "POST /api/mcp",
                workload: "mcp",
                release: "",
                releaseCount: 0,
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
                releases: [],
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

    expect(await screen.findByText("3 err · 7 429/503")).toBeVisible();
    expect(screen.queryByText("Wait-dominated")).toBeNull();
    expect(screen.getByText("Acq")).toBeVisible();
    expect(screen.getByText("Queue")).toBeVisible();
    expect(screen.getByText("SQL")).toBeVisible();
    expect(
      screen.getByText(
        /Per-release breakdown is currently unavailable; aggregate route metrics above remain valid/,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Stage p50\/p95 quantiles are measured independently and are not additive/,
      ),
    ).toBeVisible();

    // Trigger a refresh that returns { rows: null }: last-good rows and original window stay visible.
    await harness.queryClient.refetchQueries();
    expect(
      await screen.findByText(
        /Analytics Engine is currently unavailable — showing last good snapshot/,
      ),
    ).toBeVisible();
    expect(screen.getByText("3 err · 7 429/503")).toBeVisible();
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
            activeCount: 0,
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
      if (operation === "observability.sourcesOverview") {
        throw new Error("Sources overview timed out");
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<SystemMap />, { wrapper: harness.wrapper });

    fireEvent.click(
      await screen.findByRole("button", { name: "Component list" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Neon Postgres/i }),
    );

    expect(
      await screen.findByRole("heading", { name: "Neon Postgres", level: 2 }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: /Connected edges/i, level: 3 }),
    ).toBeVisible();
    expect(screen.getByText(/Source activity unavailable/)).toBeVisible();
  });

  it("shows Queued (not Current) for healthy-age dirty writes on daytime Quality Lineage and issues zero live reads during quiet hours", async () => {
    const baseData: QualityOverview["data"] = {
      entityScorecard: [],
      externalIdMatrix: [],
      typedEvidence: [],
      identityDisagreements: [],
      provenanceMix: [],
      standingAnswerImpact: [],
      leverageRanking: [],
    };
    const freshnessDay: ProjectionFreshness = {
      observedAt: NOW_ISO,
      skippedQuietHours: false,
      quietHoursUntil: null,
      recompute: {
        available: true,
        health: "ok",
        summary: "5 captured writes waiting, oldest 30s",
        draining: false,
        pendingWrites: 5,
        oldestPendingAgeMs: 30_000,
        runningSweeps: 0,
        waitingSweeps: 0,
        queuedSweeps: 0,
        sweepsKnown: true,
        oldestWaitingSweepAgeMs: 0,
        pendingTables: [{ table: "Expense", rows: 5, oldestAgeMs: 30_000 }],
        waitingSweepTargets: [],
      },
    };
    const onViewChange = vi.fn();

    // 1. Daytime Lineage: shows Queued + explicit Observed timestamp via narrow projectionFreshness read.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW_ISO));
    try {
      harness = createBrowserTestHarness();
      restore = overrideOperationDispatch(async (operation) => {
        if (operation === "observability.qualityOverview") {
          return {
            ok: true,
            data: {
              meta: {
                computedAt: NOW_ISO,
                fromCache: false,
                nightMode: false,
                quietHoursActive: false,
                quietHoursUntil: null,
              },
              data: baseData,
            } as OperationWireValue,
          };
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
        if (operation === "observability.projectionFreshness") {
          return { ok: true, data: freshnessDay as OperationWireValue };
        }
        throw new Error(`Unexpected operation ${operation}`);
      });

      const dayView = render(
        <QualityPage view="lineage" onViewChange={onViewChange} />,
        { wrapper: harness.wrapper },
      );

      expect(await screen.findByText("Queued")).toBeVisible();
      expect(screen.queryByText("Current")).toBeNull();
      expect(
        screen.getByText(
          /Read-only observation · never triggers repair on navigation/,
        ),
      ).toBeVisible();
      dayView.unmount();
      restore();
      harness.dispose();

      // 2. Quiet-hours Lineage: issues ZERO projectionFreshness or recipeCoverage calls.
      const called: string[] = [];
      harness = createBrowserTestHarness();
      restore = overrideOperationDispatch(async (operation) => {
        called.push(operation);
        if (operation === "observability.qualityOverview") {
          return {
            ok: true,
            data: {
              meta: {
                computedAt: NOW_ISO,
                fromCache: true,
                nightMode: true,
                quietHoursActive: true,
                quietHoursUntil: "2026-12-17T15:00:00.000Z",
              },
              data: baseData,
            } as OperationWireValue,
          };
        }
        throw new Error(`Quiet hours must not call ${operation}`);
      });

      render(<QualityPage view="lineage" onViewChange={onViewChange} />, {
        wrapper: harness.wrapper,
      });

      expect(
        await screen.findByText(
          /Derived projection check skipped during quiet hours to keep Neon asleep/,
        ),
      ).toBeVisible();
      expect(
        screen.getByText(
          /Live recipe coverage scan paused during quiet hours to keep Neon asleep/,
        ),
      ).toBeVisible();
      expect(called).toEqual(["observability.qualityOverview"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
