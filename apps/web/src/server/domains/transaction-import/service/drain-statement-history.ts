import {
  actorInRun,
  systemActor,
  type ActorContext,
} from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
} from "@cubby/schemas/identifiers";
import type {
  DrainStatementHistoryInput,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import type { z } from "zod";

import { DEFAULT_TRIAGE_MAX_COST_MICROS } from "~/server/ai/policy/triage-features";
import {
  createBankTriageJudge,
  prewarmFinanceTriagePage,
} from "~/server/ai/triage-funnel";
import type { Database } from "~/server/db";
import { backfillOpenSourceRecordAccountIds } from "~/server/domains/financial-account/repo/financial-account";
import { loadActiveStandingRules } from "~/server/domains/standing-rules/repo/standing-rules";
import {
  acceptStatementHistory,
  type HistoryReconcileOptions,
} from "~/server/domains/transaction-import/repo/statement-history";
import {
  createDrainRun,
  DRAIN_KIND,
  findRunningDrain,
  lockDrainRun,
  readDrainProgress,
  saveDrainRun,
  snapshotExpenseLedger,
  withDrainTransaction,
  type DrainRunInput,
  type DrainRunProgress,
  type DrainStopReason,
  type LedgerSnapshot,
} from "~/server/domains/transaction-import/repo/statement-history-drain-run";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";

type DrainPageMessage = Extract<
  BackgroundJobMessage,
  { kind: typeof DRAIN_KIND }
>;

/** Skip reasons that settle a row for good; every other skip is a hold. */
const SETTLED_SKIPS = new Set([
  "ignored",
  "zero_amount",
  "not_a_purchase",
  "duplicate_of_other_source",
  "standing_rule_ignored",
  "p2p_pass_through",
]);

/** Pre-existing live Expenses changed: one was deleted, re-costed or moved. */
export const priorExpensesChanged = (
  before: LedgerSnapshot,
  after: LedgerSnapshot,
) =>
  before.priorCount !== after.priorCount ||
  before.priorTotalMinor !== after.priorTotalMinor ||
  before.priorDigest !== after.priorDigest;

/** Fold one accepted page into the Run's cumulative counters. */
export function foldDrainPage(
  progress: DrainRunProgress,
  page: Pick<
    z.infer<typeof statementHistoryOut>,
    "accepted" | "attached" | "skipped" | "nextAfter"
  >,
  ledger: { before: LedgerSnapshot; after: LedgerSnapshot },
  aiCostMicros: number,
): DrainRunProgress {
  let ignored = 0;
  let held = 0;
  for (const [reason, count] of Object.entries(page.skipped)) {
    if (SETTLED_SKIPS.has(reason)) ignored += count;
    else held += count;
  }
  return {
    ...progress,
    pagesCompleted: progress.pagesCompleted + 1,
    accepted: progress.accepted + page.accepted,
    attached: progress.attached + (page.attached ?? 0),
    ignored: progress.ignored + ignored,
    held: progress.held + held,
    aiCostMicros,
    expenseDeltaMinor: (
      BigInt(progress.expenseDeltaMinor) +
      ledger.after.totalMinor -
      ledger.before.totalMinor
    ).toString(),
    nextAfter: page.nextAfter,
  };
}

/** Why the drain stops after a committed page, or null to enqueue the next one. */
export function drainStopAfterPage(
  input: Pick<DrainRunInput, "ai" | "maxCostMicros">,
  progress: Pick<DrainRunProgress, "aiCostMicros" | "nextAfter">,
): DrainStopReason | "completed" | null {
  if (progress.nextAfter === null) return "completed";
  if (input.ai && progress.aiCostMicros >= input.maxCostMicros)
    return "budget_exhausted";
  return null;
}

/** What one drain page reads and writes; tests supply an in-memory set. */
export type DrainPageDependencies = {
  transaction: typeof withDrainTransaction;
  lockRun: typeof lockDrainRun;
  /** Reads the Run outside the page transaction, before the money lock. */
  readRun: typeof lockDrainRun;
  readProgress: typeof readDrainProgress;
  saveRun: typeof saveDrainRun;
  snapshotLedger: typeof snapshotExpenseLedger;
  loadRules: (db: Database) => ReturnType<typeof loadActiveStandingRules>;
  acceptPage: typeof acceptStatementHistory;
  judge: typeof createBankTriageJudge;
  prewarm: typeof prewarmFinanceTriagePage;
  enqueue: typeof enqueueBackgroundJob;
};

const drainPageDependencies: DrainPageDependencies = {
  transaction: withDrainTransaction,
  lockRun: lockDrainRun,
  // Outside a transaction the row lock ends with the statement: a plain read.
  readRun: lockDrainRun,
  readProgress: readDrainProgress,
  saveRun: saveDrainRun,
  snapshotLedger: snapshotExpenseLedger,
  loadRules: (db) => loadActiveStandingRules(db, "finance"),
  acceptPage: acceptStatementHistory,
  judge: createBankTriageJudge,
  prewarm: prewarmFinanceTriagePage,
  enqueue: enqueueBackgroundJob,
};

const pageMessage = (runId: string, page: number): DrainPageMessage => ({
  version: BACKGROUND_JOB_MESSAGE_VERSION,
  kind: DRAIN_KIND,
  runId,
  page,
});

/**
 * Start a self-paging drain of open statement history, or return the drain
 * already running. Persists any newly resolvable head accounts first, then
 * queues page 0; each page enqueues the next until the selection is empty.
 */
export async function startStatementHistoryDrain(
  db: Database,
  actor: ActorContext,
  request: DrainStatementHistoryInput,
) {
  const running = await findRunningDrain(db);
  if (running)
    return {
      runId: parseShortcodeFor("run", running.shortcode),
      started: false,
      queued: false,
    };
  await backfillOpenSourceRecordAccountIds(db);
  const progress: DrainRunProgress = {
    kind: DRAIN_KIND,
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
  const run = await createDrainRun(
    db,
    actor,
    {
      kind: DRAIN_KIND,
      accountId: request.accountId ?? null,
      from: request.from ?? null,
      to: request.to ?? null,
      ai: request.ai,
      maxCostMicros: request.maxCostMicros ?? DEFAULT_TRIAGE_MAX_COST_MICROS,
    },
    progress,
  );
  const queued = await enqueueBackgroundJob(pageMessage(run.id, 0));
  if (!queued)
    await saveDrainRun(
      db,
      run.id,
      { ...progress, stopReason: "queue_unavailable" },
      "failed",
    );
  return {
    runId: parseShortcodeFor("run", run.shortcode),
    started: true,
    queued,
  };
}

/** Smaller page size for AI-assisted drains so pre-warm + write finish in one parallel wave well under Worker timeouts. */
const AI_DRAIN_PAGE_SIZE = 20;

class PriorExpensesChanged extends Error {}

/**
 * Answer the page's AI questions before the money lock: only for a running
 * AI drain still on this page with budget left. Returns the answers for the
 * page's judge and what the pre-warm spent, or null when it did not run.
 */
async function prewarmDrainPage(
  db: Database,
  runId: RunId,
  page: number,
  deps: DrainPageDependencies,
): Promise<{ prewarmed: Map<string, unknown>; spentMicros: number } | null> {
  const run = await deps.readRun(db, runId);
  if (!run || run.progress.pagesCompleted !== page) return null;
  const { input, progress } = run;
  if (!input.ai || progress.aiCostMicros >= input.maxCostMicros) return null;
  const spent = { value: progress.aiCostMicros };
  const prewarmed = await deps.prewarm(db, {
    accountId: input.accountId,
    from: input.from,
    to: input.to,
    after: progress.nextAfter,
    standingRules: await deps.loadRules(db),
    maxCostMicros: input.maxCostMicros,
    spentCostMicros: spent,
    runId,
    limit: AI_DRAIN_PAGE_SIZE,
  });
  return { prewarmed, spentMicros: spent.value - progress.aiCostMicros };
}

/**
 * One 100-head page under the money lock: snapshot the live Expense ledger,
 * accept the page with active finance standing rules (and the AI judge when
 * the drain allows it), snapshot again and fold the counters into the Run in
 * the same transaction. An AI drain answers the page's kind and payment-app
 * questions first, outside the lock, so the judge serves them from memory and
 * the lock holds no model latency; that spend joins the page's budget. A
 * change to any pre-existing live Expense rolls the page back and stops the drain for review. A stale or duplicate message is
 * dropped.
 */
export async function executeDrainStatementHistoryPage(
  db: Database,
  message: DrainPageMessage,
  deps: DrainPageDependencies = drainPageDependencies,
): Promise<void> {
  const runId = parseEntityId("run", message.runId);
  const warmed = await prewarmDrainPage(db, runId, message.page, deps);
  let result: {
    progress: DrainRunProgress;
    stop: DrainStopReason | "completed" | null;
  } | null;
  try {
    result = await deps.transaction(db, async (tx) => {
      const run = await deps.lockRun(tx, runId);
      if (!run || run.progress.pagesCompleted !== message.page) return null;
      const { input, progress } = run;
      const budget = {
        maxCostMicros: input.maxCostMicros,
        spentCostMicros: {
          value: progress.aiCostMicros + (warmed?.spentMicros ?? 0),
        },
      };
      const options: HistoryReconcileOptions = {
        standingRules: await deps.loadRules(tx),
        ...(input.ai
          ? {
              pageSize: AI_DRAIN_PAGE_SIZE,
              aiTriage: {
                judge: deps.judge(db, {
                  runId,
                  ...(warmed ? { prewarmed: warmed.prewarmed } : {}),
                }),
                budget,
              },
            }
          : {}),
      };
      const dates = {
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        ...(progress.nextAfter
          ? {
              after: parseShortcodeFor(
                "sourceTransactionRecord",
                progress.nextAfter,
              ),
            }
          : {}),
      };
      const before = await deps.snapshotLedger(tx);
      const page = await deps.acceptPage(
        tx,
        actorInRun(systemActor(), runId),
        input.accountId
          ? { accountId: input.accountId, ...dates }
          : { accounts: "all", ...dates },
        options,
      );
      const after = await deps.snapshotLedger(tx);
      if (priorExpensesChanged(before, after)) throw new PriorExpensesChanged();
      const next = foldDrainPage(
        progress,
        page,
        { before, after },
        budget.spentCostMicros.value,
      );
      const stop = drainStopAfterPage(input, next);
      const saved = { ...next, stopReason: stop === "completed" ? null : stop };
      await deps.saveRun(
        tx,
        runId,
        saved,
        stop === null
          ? undefined
          : stop === "completed"
            ? "completed"
            : "needs_review",
      );
      return { progress: saved, stop };
    });
  } catch (error) {
    if (!(error instanceof PriorExpensesChanged)) throw error;
    const progress = await deps.readProgress(db, runId);
    await deps.saveRun(
      db,
      runId,
      { ...progress, stopReason: "pre_existing_expense_changed" },
      "needs_review",
    );
    return;
  }
  if (!result || result.stop !== null) return;
  const queued = await deps.enqueue(
    pageMessage(runId, result.progress.pagesCompleted),
  );
  if (!queued)
    await deps.saveRun(
      db,
      runId,
      { ...result.progress, stopReason: "queue_unavailable" },
      "failed",
    );
}
