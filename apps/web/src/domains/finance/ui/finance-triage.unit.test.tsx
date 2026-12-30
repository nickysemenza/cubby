import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { RunDetail } from "~/domains/run/run.contract";
import { TriageRulesSection } from "~/domains/work-queue/ui/triage-rules";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";

import { FinanceTriagePage } from "./finance-triage";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
});

describe("FinanceTriagePage", () => {
  it("removes the parallel queue and rules wrapper, links to filtered Work and standing rules, and preserves drain, run progress, assumed bookings and held previews", async () => {
    const calls: Array<{ operation: string; input: OperationWireValue }> = [];
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "standingRules.previewClusters") {
        return {
          ok: true,
          data: {
            clusters: [
              {
                clusterKey: "finance:fac-1:corner-bakery:outflow",
                sampleDescriptor: "CORNER BAKERY #42",
                normalizedDescriptor: "corner bakery",
                direction: "outflow",
                accountShortcode: "FAC-AAA2",
                openCount: 4,
                totalAmountMinor: 8400,
                sampleShortcode: "STR-AAA2",
                matchingRuleShortcode: null,
                matchingRuleStatus: null,
              },
            ],
          },
        };
      }
      if (operation === "sourceTransactionRecord.previewDrain") {
        return {
          ok: true,
          data: {
            totalOpenHeads: 14,
            uniqueKeys: 6,
            cachedCount: 2,
            uncachedCount: 4,
            estimatedCostMicros: 120_000,
            maxCostMicros: 2_000_000,
            exceedsBudget: false,
          },
        };
      }
      if (operation === "sourceTransactionRecord.drainHistory") {
        return {
          ok: true,
          data: {
            runId: "RUN-AA22",
            started: true,
            queued: true,
          },
        };
      }
      if (operation === "run.work") {
        const detail: RunDetail = {
          publicId: parseShortcodeFor("run", "RUN-AA22"),
          purpose: "member_session",
          status: "completed",
          trigger: "manual",
          startedAt: "2026-12-01T12:00:00.000Z",
          endedAt: "2026-12-01T12:01:00.000Z",
          ordersSeen: 14,
          imported: 9,
          updated: 3,
          skipped: 2,
          failureCode: null,
          notes: "drain stopped: budget_exhausted",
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
          source: { kind: "statement_drain", vendorName: null },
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
            coordinatorStartedAt: "2026-12-01T12:00:00.000Z",
          },
          progress: [],
          latestProgress: null,
          health: syntheticEndedRunHealth,
        };
        return { ok: true, data: detail };
      }
      if (operation === "entity.list") {
        return { ok: true, data: { items: [], totalCount: 0 } };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<FinanceTriagePage />, { wrapper: harness.wrapper });

    // Held-statement preview renders from standingRules.previewClusters.
    expect(await screen.findByText("CORNER BAKERY #42")).toBeVisible();
    expect(screen.getByText("4 open rows")).toBeVisible();
    expect(screen.getByRole("button", { name: "Create rule" })).toBeVisible();

    // Direct links to filtered Work, filtered Standing rules, and Assumed bookings.
    expect(
      screen.getByRole("link", { name: "Open Finance questions in Work" }),
    ).toHaveAttribute("href", "/work?domain=finance");
    expect(
      screen.getByRole("link", { name: "Finance standing rules" }),
    ).toHaveAttribute("href", "/work/standing-rules?domain=finance");
    expect(
      screen.getByRole("link", { name: "Review Assumed bookings" }),
    ).toHaveAttribute("href", "/financial-transactions?proofTier=assumed");

    // No parallel NeedsYou queue, counters, or finance rules wrapper.
    expect(screen.queryByRole("list", { name: "Finance clusters" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Finance rules" })).toBeNull();
    expect(calls.map((c) => c.operation)).not.toContain("machinery.needsYou");
    expect(calls.map((c) => c.operation)).not.toContain(
      "machinery.decideCluster",
    );
    expect(calls.map((c) => c.operation)).not.toContain("standingRules.list");

    // Statement drain cost preview still works.
    fireEvent.click(screen.getByRole("button", { name: "Preview AI cost" }));
    const preview = await screen.findByTestId("drain-preview");
    expect(preview).toHaveTextContent("14");
    expect(preview).toHaveTextContent("$0.12");

    // Starting a drain follows run progress and stop reason.
    fireEvent.click(screen.getByRole("button", { name: "Start drain" }));
    const progress = await screen.findByTestId("drain-progress");
    expect(await screen.findByText("Stopped: AI budget spent.")).toBeVisible();
    const counts = within(progress);
    expect(
      counts.getByText("Accepted").nextElementSibling?.textContent?.trim(),
    ).toBe("9");
    expect(
      counts.getByText("Attached").nextElementSibling?.textContent?.trim(),
    ).toBe("3");
    expect(
      counts.getByText("Held for you").nextElementSibling?.textContent?.trim(),
    ).toBe("2");
  });

  it("pre-filters TriageRulesSection when navigated to with domain='finance'", async () => {
    const inputs: OperationWireValue[] = [];
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "standingRules.list") {
        inputs.push(input);
        return { ok: true, data: { items: [] } };
      }
      if (operation === "entity.list") {
        return { ok: true, data: { items: [], totalCount: 0 } };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<TriageRulesSection domain="finance" />, {
      wrapper: harness.wrapper,
    });

    await waitFor(() => {
      expect(inputs).toEqual([{ domain: "finance" }]);
    });
    expect(
      screen.getByRole("button", { name: "Finance", pressed: true }),
    ).toBeVisible();
  });
});
