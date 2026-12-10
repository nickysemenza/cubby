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

import {
  investigateClusters,
  type ClusterInvestigationResult,
} from "~/server/ai/cluster-investigator";
import {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  type ClusterEvidencePacket,
} from "~/server/ai/policy/triage-features";
import {
  createBankTriageJudge,
  resolveBankTriagePrompts,
} from "~/server/ai/triage-funnel";
import type { Database } from "~/server/db";
import { backfillOpenSourceRecordAccountIds } from "~/server/domains/financial-account/repo/financial-account";
import { loadClusterEvidencePacket } from "~/server/domains/financial-transaction/repo/evidence-packet";
import {
  bankTriagePromptsFor,
  settlesCluster,
} from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import {
  activateInducedStandingRule,
  loadActiveStandingRules,
} from "~/server/domains/standing-rules/repo/standing-rules";
import {
  acceptStatementHistory,
  emptyBookingTally,
  finalizeStatementHistoryDrain,
  planStatementHistoryAiPrompts,
  type BookingTally,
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
  "investigator_pass_through",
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
  tally: BookingTally = emptyBookingTally(),
): DrainRunProgress {
  const tiers = progress.proofTierCounts ?? emptyBookingTally().proofTierCounts;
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
    proofTierCounts: {
      member_pinned: tiers.member_pinned + tally.proofTierCounts.member_pinned,
      proven: tiers.proven + tally.proofTierCounts.proven,
      inferred: tiers.inferred + tally.proofTierCounts.inferred,
      assumed: tiers.assumed + tally.proofTierCounts.assumed,
    },
    alertsOpened: (progress.alertsOpened ?? 0) + tally.alertsOpened,
    missingFactsOpened:
      (progress.missingFactsOpened ?? 0) + tally.missingFactsOpened,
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
  /** Phase 1: the page's model questions, planned outside the money lock. */
  planAiPrompts: typeof planStatementHistoryAiPrompts;
  /** Phase 1: answers to those questions, read or paid for outside the lock. */
  resolveAiPrompts: typeof resolveBankTriagePrompts;
  /** Phase 1, Tier 2: one held cluster's cross-table evidence packet. */
  loadEvidencePacket: typeof loadClusterEvidencePacket;
  /** Phase 1, Tiers 2 and 4: prove or investigate the held clusters. */
  investigate: typeof investigateClusters;
  /** Activates a standing rule the investigator induced; its shortcode, or null. */
  activateRule: (
    db: Database,
    input: Parameters<typeof activateInducedStandingRule>[1],
  ) => Promise<string | null>;
  /** After the last page: close the cards the drain left stale. */
  finalize: typeof finalizeStatementHistoryDrain;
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
  planAiPrompts: planStatementHistoryAiPrompts,
  resolveAiPrompts: resolveBankTriagePrompts,
  loadEvidencePacket: loadClusterEvidencePacket,
  investigate: investigateClusters,
  activateRule: async (db, input) =>
    (await activateInducedStandingRule(db, input)).shortcode,
  finalize: finalizeStatementHistoryDrain,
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
  request: DrainStatementHistoryInput &
    Partial<Pick<DrainRunInput, "bookAlways" | "investigate">>,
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
    proofTierCounts: emptyBookingTally().proofTierCounts,
    alertsOpened: 0,
    missingFactsOpened: 0,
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
      bookAlways: request.bookAlways ?? request.ai,
      investigate: request.investigate ?? request.ai,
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

/**
 * Heads per AI-assisted page: one parallel wave of the page's questions plus
 * the apply finish well inside a Worker invocation.
 */
const AI_DRAIN_PAGE_SIZE = 25;

class PriorExpensesChanged extends Error {}

/** The page's history selector, shared by Phase 1 planning and Phase 2 apply. */
function drainPageSelector(
  input: Pick<DrainRunInput, "accountId" | "from" | "to">,
  progress: Pick<DrainRunProgress, "nextAfter">,
) {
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
  return input.accountId
    ? { accountId: input.accountId, ...dates }
    : { accounts: "all" as const, ...dates };
}

/** What Phase 1 learned outside the money lock, for Phase 2 to apply. */
type DrainPagePhaseOne = {
  preloaded: Map<string, unknown>;
  spentMicros: number;
  clusterInvestigations?: Map<string, ClusterInvestigationResult>;
  evidencePackets?: Map<string, ClusterEvidencePacket>;
};

/** Whether a Run books every row and investigates held clusters (older Runs: `ai`). */
const bookAlwaysFor = (input: DrainRunInput) => input.bookAlways ?? input.ai;
const investigateFor = (input: DrainRunInput) =>
  input.ai && (input.investigate ?? input.ai);

/**
 * Phase 1, outside the money lock: plan the page's model questions and held
 * clusters through the reconciler's read-only inspection; when investigating,
 * load each held cluster's Tier 2 evidence packet and let
 * `investigateClusters` prove it (free) or ask the strong tier (Tier 4),
 * activating the standing rules it induces; then answer the remaining
 * fast-tier questions (Tier 3) from the `Answer` cache or the model,
 * skipping clusters Tiers 2 and 4 already settled. Every paid call spends
 * from the Run's one budget. Runs only for a running AI drain still on this
 * page with budget left; null when Phase 1 did not run.
 */
async function resolveDrainPageAi(
  db: Database,
  runId: RunId,
  page: number,
  deps: DrainPageDependencies,
): Promise<DrainPagePhaseOne | null> {
  const run = await deps.readRun(db, runId);
  if (!run || run.progress.pagesCompleted !== page) return null;
  const { input, progress } = run;
  if (!input.ai || progress.aiCostMicros >= input.maxCostMicros) return null;
  const plan = await deps.planAiPrompts(
    db,
    drainPageSelector(input, progress),
    { pageSize: AI_DRAIN_PAGE_SIZE, standingRules: await deps.loadRules(db) },
  );
  const spent = { value: progress.aiCostMicros };
  let clusterInvestigations:
    | Map<string, ClusterInvestigationResult>
    | undefined;
  let evidencePackets: Map<string, ClusterEvidencePacket> | undefined;
  if (investigateFor(input) && plan.clusters.length) {
    const packets = await Promise.all(
      plan.clusters.map((cluster) => deps.loadEvidencePacket(db, cluster)),
    );
    evidencePackets = new Map(
      packets.map((packet) => [packet.clusterKey, packet]),
    );
    const investigated = await deps.investigate(db, packets, {
      maxCostMicros: input.maxCostMicros,
      spentCostMicros: spent,
      runId,
      activateRule: (draft, confidence) =>
        deps.activateRule(db, { draft, confidence, runId }),
    });
    clusterInvestigations = investigated.results;
  }
  const settled = new Set(
    [...(clusterInvestigations ?? [])].flatMap(([clusterKey, result]) =>
      settlesCluster(result) ? [clusterKey] : [],
    ),
  );
  const preloaded = await deps.resolveAiPrompts(
    db,
    bankTriagePromptsFor(plan, settled),
    { maxCostMicros: input.maxCostMicros, spentCostMicros: spent, runId },
  );
  return {
    preloaded,
    spentMicros: spent.value - progress.aiCostMicros,
    ...(clusterInvestigations ? { clusterInvestigations } : {}),
    ...(evidencePackets ? { evidencePackets } : {}),
  };
}

/**
 * One statement history page in two phases. Phase 1 (AI drains only, see
 * {@link resolveDrainPageAi}) plans the page, gathers evidence, investigates
 * held clusters and answers the fast-tier questions outside the money lock,
 * so the lock holds no model latency. Phase 2, under the money lock:
 * snapshot the live Expense ledger, accept the page with active finance
 * standing rules, book-always, Phase 1's cluster verdicts and evidence, and
 * the AI judge serving Phase 1's answers from memory; snapshot again and fold
 * the counters (proof tiers and cards raised included) into the Run in the
 * same transaction. Phase 1's spend joins the page's budget. A change to any
 * guarded pre-existing Expense rolls the page back and stops the drain for
 * review. The last page also closes the cards the drain left stale. A stale
 * or duplicate message is dropped.
 */
export async function executeDrainStatementHistoryPage(
  db: Database,
  message: DrainPageMessage,
  deps: DrainPageDependencies = drainPageDependencies,
): Promise<void> {
  const runId = parseEntityId("run", message.runId);
  const resolved = await resolveDrainPageAi(db, runId, message.page, deps);
  let result: {
    progress: DrainRunProgress;
    stop: DrainStopReason | "completed" | null;
  } | null;
  try {
    result = await deps.transaction(db, async (tx) => {
      const run = await deps.lockRun(tx, runId);
      if (!run || run.progress.pagesCompleted !== message.page) return null;
      const { input, progress } = run;
      const actor = actorInRun(systemActor(), runId);
      const budget = {
        maxCostMicros: input.maxCostMicros,
        spentCostMicros: {
          value: progress.aiCostMicros + (resolved?.spentMicros ?? 0),
        },
      };
      const tally = emptyBookingTally();
      const options: HistoryReconcileOptions = {
        standingRules: await deps.loadRules(tx),
        bookAlways: bookAlwaysFor(input),
        tally,
        ...(resolved?.clusterInvestigations
          ? { clusterInvestigations: resolved.clusterInvestigations }
          : {}),
        ...(resolved?.evidencePackets
          ? { evidencePackets: resolved.evidencePackets }
          : {}),
        ...(input.ai
          ? {
              pageSize: AI_DRAIN_PAGE_SIZE,
              aiTriage: {
                judge: deps.judge(db, {
                  runId,
                  ...(resolved ? { preloaded: resolved.preloaded } : {}),
                }),
                budget,
              },
            }
          : {}),
      };
      const before = await deps.snapshotLedger(tx);
      const page = await deps.acceptPage(
        tx,
        actor,
        drainPageSelector(input, progress),
        options,
      );
      const after = await deps.snapshotLedger(tx);
      if (priorExpensesChanged(before, after)) throw new PriorExpensesChanged();
      const next = foldDrainPage(
        progress,
        page,
        { before, after },
        budget.spentCostMicros.value,
        tally,
      );
      const stop = drainStopAfterPage(input, next);
      if (stop === "completed") await deps.finalize(tx, actor);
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
