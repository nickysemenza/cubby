import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vitest";

import type { Database } from "~/server/db";
import type {
  DrainRunInput,
  DrainRunProgress,
  LedgerSnapshot,
} from "~/server/domains/transaction-import/repo/statement-history-drain-run";

import {
  drainStopAfterPage,
  executeDrainStatementHistoryPage,
  foldDrainPage,
  priorExpensesChanged,
  type DrainPageDependencies,
} from "./drain-statement-history";

const RUN_ID = "00000000-0000-4000-8000-00000000e001";
const db = {} as Database;
const pageTransaction = {} as Database;

const input: DrainRunInput = {
  kind: "drain_statement_history",
  accountId: null,
  from: null,
  to: null,
  ai: true,
  maxCostMicros: 2_000_000,
};
const progress: DrainRunProgress = {
  kind: "drain_statement_history",
  pagesCompleted: 0,
  accepted: 0,
  attached: 0,
  ignored: 0,
  held: 0,
  aiCostMicros: 0,
  expenseDeltaMinor: "0",
  nextAfter: null,
  stopReason: null,
};
const message = {
  version: 4 as const,
  kind: "drain_statement_history" as const,
  runId: RUN_ID,
  page: 0,
};
const NEXT_AFTER = parseShortcodeFor("sourceTransactionRecord", "STR-ABCDE");
const page: {
  accepted: number;
  attached: number;
  alreadyBooked: number;
  skipped: Record<string, number>;
  nextAfter: typeof NEXT_AFTER | null;
} = {
  accepted: 4,
  attached: 1,
  alreadyBooked: 0,
  skipped: { zero_amount: 2, needs_review: 3 },
  nextAfter: NEXT_AFTER,
};

const snap = (priorDigest: string, totalMinor = 10_000n): LedgerSnapshot => ({
  count: 3,
  totalMinor,
  priorCount: 3,
  priorTotalMinor: 10_000n,
  priorDigest,
});

/** An in-memory drain Run whose page transaction rolls back on throw. */
function memoryDrain(options: {
  snapshots: LedgerSnapshot[];
  page: typeof page;
}) {
  let committed = { input, progress, status: "running" as string };
  const saves: { progress: DrainRunProgress; status?: string }[] = [];
  const enqueued: unknown[] = [];
  const selectors: unknown[] = [];
  let working = committed;
  const deps: DrainPageDependencies = {
    transaction: async (_db, work) => {
      working = { ...committed };
      const value = await work(pageTransaction);
      committed = working;
      return value;
    },
    lockRun: async () =>
      working.status === "running"
        ? { input: working.input, progress: working.progress }
        : null,
    readProgress: async () => committed.progress,
    saveRun: async (_db, _runId, saved, status) => {
      saves.push({ progress: saved, status });
      working = { ...working, progress: saved, status: status ?? "running" };
      if (_db === db) committed = working;
    },
    snapshotLedger: async () => options.snapshots.shift()!,
    loadRules: async () => [],
    acceptPage: async (_db, _actor, selector) => {
      selectors.push(selector);
      return options.page;
    },
    judge: () => ({}) as ReturnType<DrainPageDependencies["judge"]>,
    enqueue: async (job) => {
      enqueued.push(job);
      return true;
    },
  };
  return { deps, saves, enqueued, selectors, committed: () => committed };
}

describe("drain policy", () => {
  it("folds page counts, settled skips and the ledger delta into the Run", () => {
    expect(
      foldDrainPage(
        { ...progress, accepted: 10, expenseDeltaMinor: "500" },
        page,
        { before: snap("a", 1_000n), after: snap("a", 1_250n) },
        1_500,
      ),
    ).toEqual({
      ...progress,
      pagesCompleted: 1,
      accepted: 14,
      attached: 1,
      ignored: 2,
      held: 3,
      aiCostMicros: 1_500,
      expenseDeltaMinor: "750",
      nextAfter: "STR-ABCDE",
    });
  });

  it("detects any change to pre-existing live Expenses", () => {
    expect(priorExpensesChanged(snap("a", 1n), snap("a", 9n))).toBe(false);
    expect(priorExpensesChanged(snap("a"), snap("b"))).toBe(true);
  });

  it("stops when the selection ends or the AI budget is spent", () => {
    const budget = { ai: true, maxCostMicros: 100 };
    expect(
      drainStopAfterPage(budget, { aiCostMicros: 0, nextAfter: null }),
    ).toBe("completed");
    expect(
      drainStopAfterPage(budget, { aiCostMicros: 100, nextAfter: "STR-X" }),
    ).toBe("budget_exhausted");
    expect(
      drainStopAfterPage(
        { ...budget, ai: false },
        { aiCostMicros: 100, nextAfter: "STR-X" },
      ),
    ).toBeNull();
  });
});

describe("executeDrainStatementHistoryPage", () => {
  it("accepts one page, saves counters and enqueues the next page", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same", 12_500n)],
      page,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.selectors).toEqual([{ accounts: "all" }]);
    expect(drain.committed().progress).toMatchObject({
      pagesCompleted: 1,
      accepted: 4,
      held: 3,
      expenseDeltaMinor: "2500",
      nextAfter: "STR-ABCDE",
    });
    expect(drain.enqueued).toEqual([
      expect.objectContaining({ runId: RUN_ID, page: 1 }),
    ]);
  });

  it("rolls the page back and stops for review when pre-existing Expenses change", async () => {
    const drain = memoryDrain({
      snapshots: [snap("before"), snap("after")],
      page,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.committed()).toMatchObject({
      status: "needs_review",
      progress: {
        pagesCompleted: 0,
        accepted: 0,
        stopReason: "pre_existing_expense_changed",
      },
    });
    expect(drain.enqueued).toEqual([]);
  });

  it("drops a stale page message", async () => {
    const drain = memoryDrain({ snapshots: [], page });

    await executeDrainStatementHistoryPage(
      db,
      { ...message, page: 3 },
      drain.deps,
    );

    expect(drain.selectors).toEqual([]);
    expect(drain.saves).toEqual([]);
    expect(drain.enqueued).toEqual([]);
  });

  it("completes the Run when the selection ends", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page: { ...page, nextAfter: null },
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.committed().status).toBe("completed");
    expect(drain.enqueued).toEqual([]);
  });
});
