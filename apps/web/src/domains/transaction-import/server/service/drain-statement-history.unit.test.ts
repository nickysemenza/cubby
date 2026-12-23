import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import type { HistoryReconcileOptions } from "~/domains/transaction-import/server/repo/statement-history";
import type {
  DrainRunInput,
  DrainRunProgress,
  LedgerSnapshot,
} from "~/domains/transaction-import/server/repo/statement-history-drain-run";
import type { Database } from "~/server/db";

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
  input?: DrainRunInput;
  progress?: DrainRunProgress;
  /** What Phase 1 spends answering the page's questions. */
  aiSpend?: number;
  /** What the Run's recorded calls were charged so far. */
  charged?: number;
}) {
  let committed = {
    input: options.input ?? input,
    progress: options.progress ?? progress,
    status: "running" as string,
  };
  const saves: { progress: DrainRunProgress; status?: string }[] = [];
  const enqueued: unknown[] = [];
  const selectors: unknown[] = [];
  /** The order the page reached Phase 1, the transaction and the judge. */
  const events: string[] = [];
  const judged: { preloaded?: Map<string, unknown> }[] = [];
  const planned: { selector: unknown; pageSize?: number }[] = [];
  const prompts = {
    duplicateSubjects: ["synthetic-duplicate"],
    p2pSubjects: [],
    kindSubjects: ["kind:finance:acc:other:outflow"],
  };
  const accepted: HistoryReconcileOptions[] = [];
  let finalized = 0;
  const resolvedPrompts: unknown[] = [];
  const preloaded = new Map<string, unknown>([["synthetic:v1:subject", {}]]);
  let working = committed;
  const deps: DrainPageDependencies = {
    transaction: async (_db, work) => {
      events.push("transaction");
      working = { ...committed };
      const value = await work(pageTransaction);
      committed = working;
      return value;
    },
    lockRun: async () =>
      working.status === "running"
        ? { input: working.input, progress: working.progress }
        : null,
    readRun: async () =>
      committed.status === "running"
        ? { input: committed.input, progress: committed.progress }
        : null,
    readProgress: async () => committed.progress,
    saveRun: async (_db, _runId, saved, status) => {
      saves.push({ progress: saved, status });
      working = { ...working, progress: saved, status: status ?? "running" };
      if (_db === db) committed = working;
    },
    snapshotLedger: async () => options.snapshots.shift()!,
    loadRules: async () => [],
    acceptPage: async (_db, _actor, selector, reconcileOptions) => {
      selectors.push(selector);
      if (reconcileOptions) accepted.push(reconcileOptions);
      // Two book-always fallbacks land at `assumed`.
      if (reconcileOptions?.tally)
        reconcileOptions.tally.proofTierCounts.assumed += 2;
      return options.page;
    },
    judge: (_db, context) => {
      events.push("judge");
      judged.push({ preloaded: context?.preloaded });
      return {} as ReturnType<DrainPageDependencies["judge"]>;
    },
    planAiPrompts: async (_db, selector, request) => {
      events.push("plan");
      planned.push({ selector, pageSize: request.pageSize });
      return prompts;
    },
    resolveAiPrompts: async (_db, request, budget) => {
      events.push("resolve");
      resolvedPrompts.push(request);
      budget.spentCostMicros.value += options.aiSpend ?? 0;
      return preloaded;
    },
    chargedMicros: async () => options.charged ?? 0,
    finalize: async () => {
      events.push("finalize");
      finalized++;
      return {
        staleRecordCards: 0,
        transferCards: 0,
        purchaseCards: 0,
        assumedUpgraded: 0,
        alertsDowngraded: 0,
      };
    },
    enqueue: async (job) => {
      enqueued.push(job);
      return true;
    },
  };
  return {
    deps,
    saves,
    enqueued,
    selectors,
    events,
    judged,
    planned,
    resolvedPrompts,
    preloaded,
    accepted,
    finalized: () => finalized,
    committed: () => committed,
  };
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
      proofTierCounts: { member_pinned: 0, proven: 0, inferred: 0, assumed: 0 },
      alertsOpened: 0,
      missingFactsOpened: 0,
    });
  });

  it("adds a page's proof tiers and raised cards to an older Run's counters", () => {
    expect(
      foldDrainPage(
        progress,
        page,
        { before: snap("a"), after: snap("a") },
        0,
        {
          proofTierCounts: {
            member_pinned: 0,
            proven: 3,
            inferred: 1,
            assumed: 2,
          },
          alertsOpened: 1,
          missingFactsOpened: 2,
        },
      ),
    ).toMatchObject({
      proofTierCounts: { member_pinned: 0, proven: 3, inferred: 1, assumed: 2 },
      alertsOpened: 1,
      missingFactsOpened: 2,
    });
  });

  it("detects any change to pre-existing live Expenses", () => {
    expect(priorExpensesChanged(snap("a", 1n), snap("a", 9n))).toBe(false);
    expect(priorExpensesChanged(snap("a"), snap("b"))).toBe(true);
  });

  it("stops when the selection ends or the AI budget is spent", () => {
    const budget = { ai: true, maxCostMicros: 100, bookAlways: false };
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

  it("keeps a book-always drain going past its budget", () => {
    for (const bookAlways of [true, undefined])
      expect(
        drainStopAfterPage(
          { ai: true, maxCostMicros: 100, bookAlways },
          { aiCostMicros: 250, nextAfter: "STR-X" },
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

  it("counts what a rolled-back page was charged before it asks again", async () => {
    const retried = (charged: number) =>
      memoryDrain({
        snapshots: [snap("same"), snap("same")],
        page,
        input: { ...input, ai: true, maxCostMicros: 10_000 },
        progress: { ...progress, aiCostMicros: 500 },
        aiSpend: 1_000,
        charged,
      });

    const within = retried(4_000);
    await executeDrainStatementHistoryPage(db, message, within.deps);
    expect(within.committed().progress.aiCostMicros).toBe(5_000);

    const spent = retried(12_000);
    await executeDrainStatementHistoryPage(db, message, spent.deps);
    expect(spent.resolvedPrompts).toEqual([]);
    expect(spent.committed().progress.aiCostMicros).toBe(12_000);
  });

  it("plans and resolves AI answers before the money lock and books their spend", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page,
      progress: { ...progress, aiCostMicros: 500, nextAfter: "STR-AAAAA" },
      aiSpend: 3_000,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.events).toEqual(["plan", "resolve", "transaction", "judge"]);
    // Phase 1 plans exactly the page Phase 2 applies.
    expect(drain.planned).toEqual([
      { selector: { accounts: "all", after: "STR-AAAAA" }, pageSize: 25 },
    ]);
    expect(drain.selectors).toEqual([{ accounts: "all", after: "STR-AAAAA" }]);
    expect(drain.resolvedPrompts).toEqual([
      {
        duplicateSubjects: ["synthetic-duplicate"],
        p2pSubjects: [],
        kindSubjects: ["kind:finance:acc:other:outflow"],
      },
    ]);
    expect(drain.judged).toEqual([{ preloaded: drain.preloaded }]);
    expect(drain.committed().progress.aiCostMicros).toBe(3_500);
  });

  it("skips Phase 1 when the drain runs without AI", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page,
      input: { ...input, ai: false },
      aiSpend: 3_000,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.events).toEqual(["transaction"]);
    expect(drain.committed().progress.aiCostMicros).toBe(0);
  });

  it("skips Phase 1 and stops when a review drain's AI budget is spent", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page,
      input: { ...input, bookAlways: false },
      progress: { ...progress, aiCostMicros: input.maxCostMicros },
      aiSpend: 3_000,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.events).toEqual(["transaction", "judge"]);
    expect(drain.judged).toEqual([{ preloaded: undefined }]);
    expect(drain.committed()).toMatchObject({
      status: "needs_review",
      progress: {
        aiCostMicros: input.maxCostMicros,
        stopReason: "budget_exhausted",
      },
    });
    expect(drain.enqueued).toEqual([]);
  });

  it("keeps a spent book-always drain booking without AI", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page,
      progress: { ...progress, aiCostMicros: input.maxCostMicros },
      aiSpend: 3_000,
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    // No Phase 1 call once spent; the judge reads only its cache.
    expect(drain.events).toEqual(["transaction", "judge"]);
    expect(drain.judged).toEqual([{ preloaded: undefined }]);
    expect(drain.accepted[0]?.bookAlways).toBe(true);
    expect(drain.committed()).toMatchObject({
      status: "running",
      progress: {
        pagesCompleted: 1,
        aiCostMicros: input.maxCostMicros,
        stopReason: null,
        proofTierCounts: { assumed: 2 },
      },
    });
    expect(drain.enqueued).toEqual([
      expect.objectContaining({ runId: RUN_ID, page: 1 }),
    ]);
  });

  it("completes the Run when the selection ends", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page: { ...page, nextAfter: null },
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.committed().status).toBe("completed");
    expect(drain.enqueued).toEqual([]);
    expect(drain.finalized()).toBe(1);
  });

  it("guards the last page's card sweep with the Expense ledger check", async () => {
    const drain = memoryDrain({
      snapshots: [snap("before"), snap("after")],
      page: { ...page, nextAfter: null },
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    // The sweep ran inside the page, so the changed ledger rolled it back.
    expect(drain.finalized()).toBe(1);
    expect(drain.committed()).toMatchObject({
      status: "needs_review",
      progress: {
        pagesCompleted: 0,
        stopReason: "pre_existing_expense_changed",
      },
    });
  });

  it("never books always when an older Run turned AI off", async () => {
    const drain = memoryDrain({
      snapshots: [snap("same"), snap("same")],
      page,
      input: { ...input, ai: false },
    });

    await executeDrainStatementHistoryPage(db, message, drain.deps);

    expect(drain.events).toEqual(["transaction"]);
    expect(drain.accepted[0]?.bookAlways).toBe(false);
  });

  it("intercepts post-commit FX snaps and runs them inside the page transaction before the Expense drift check", async () => {
    const foreignPurchaseId = parseEntityId(
      "purchase",
      "00000000-0000-4000-8000-00000000f001",
    );
    const snapped: string[][] = [];
    const order: string[] = [];
    let snappedMutatedPrior = false;
    const drain = memoryDrain({
      snapshots: [],
      page: { ...page, nextAfter: null },
      input: { ...input, ai: false },
    });
    const deps: DrainPageDependencies = {
      ...drain.deps,
      snapshotLedger: async () => {
        order.push("snapshot");
        return snappedMutatedPrior
          ? snap("fx-changed", 11_000n)
          : snap("orig", 10_500n);
      },
      acceptPage: async (tx, _actor, _selector) => {
        order.push("accept");
        await snapForeignPurchasesFxAfterCommit(tx, [foreignPurchaseId]);
        return { ...page, nextAfter: null };
      },
      snapFxInTransaction: async (_tx, ids) => {
        order.push("fx-snap");
        snapped.push([...ids]);
        snappedMutatedPrior = true;
        return ids.length;
      },
    };

    await executeDrainStatementHistoryPage(db, message, deps);

    expect(order).toEqual(["snapshot", "accept", "fx-snap", "snapshot"]);
    expect(snapped).toEqual([[foreignPurchaseId]]);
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
});
