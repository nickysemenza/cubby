import type { ActorContext } from "@cubby/schemas/context";
import { financialTransactionProofTier } from "@cubby/schemas/financial-transaction-fields";
import {
  financialAccountShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { recordChange } from "~/server/generic/changes/repo/change";

/** `Run.input.kind` and the queue message kind of a statement history drain. */
export const DRAIN_KIND = "drain_statement_history";
/** A running drain untouched this long lost its page message; a new start replaces it. */
const STALLED_AFTER_MS = 30 * 60_000;

const drainRunInput = z.strictObject({
  kind: z.literal(DRAIN_KIND),
  accountId: financialAccountShortcode.nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
  ai: z.boolean(),
  maxCostMicros: z.number().int().nonnegative(),
  /** Book rows no tier settles at `assumed`; absent on older Runs (then `ai`). */
  bookAlways: z.boolean().optional(),
  /** Run Tier 2 evidence and the Tier 4 investigator; absent on older Runs (then `ai`). */
  investigate: z.boolean().optional(),
});
export type DrainRunInput = z.infer<typeof drainRunInput>;

const drainStopReason = z.enum([
  "budget_exhausted",
  "pre_existing_expense_changed",
  "queue_unavailable",
]);
export type DrainStopReason = z.infer<typeof drainStopReason>;

const drainRunProgress = z.strictObject({
  kind: z.literal(DRAIN_KIND),
  pagesCompleted: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
  attached: z.number().int().nonnegative(),
  ignored: z.number().int().nonnegative(),
  held: z.number().int().nonnegative(),
  aiCostMicros: z.number().int().nonnegative(),
  /** Cumulative change in live `SUM(Expense.costMinor)`, as a decimal string. */
  expenseDeltaMinor: z.string().regex(/^-?\d+$/),
  nextAfter: z.string().nullable(),
  stopReason: drainStopReason.nullable(),
  /** New bookings by proof tier; absent on older Runs. */
  proofTierCounts: z
    .strictObject({
      member_pinned: z.number().int().nonnegative(),
      proven: z.number().int().nonnegative(),
      inferred: z.number().int().nonnegative(),
      assumed: z.number().int().nonnegative(),
    })
    .optional(),
  alertsOpened: z.number().int().nonnegative().optional(),
  missingFactsOpened: z.number().int().nonnegative().optional(),
});
export type DrainRunProgress = z.infer<typeof drainRunProgress>;

/**
 * Live Expense totals, and a digest of the guarded rows that existed before
 * this transaction: Expenses with no booking transaction or one a member
 * pinned or evidence proved. Expenses booked from an `inferred` or `assumed`
 * transaction may be refined by a firmer tier, so they stay out of the digest.
 */
export type LedgerSnapshot = {
  count: number;
  totalMinor: bigint;
  priorCount: number;
  priorTotalMinor: bigint;
  priorDigest: string;
};

/** Run work under the household money lock, in one transaction. */
export const withDrainTransaction = <T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
) => withMoneyLock(db, work);

/** A pre-existing Expense the drain must never change (see {@link LedgerSnapshot}). */
const guardedPrior = sql`e."createdAt" < transaction_timestamp()
  AND (t.id IS NULL OR t."proofTier" IN (${sqlEnumConstant(financialTransactionProofTier, "member_pinned")}, ${sqlEnumConstant(financialTransactionProofTier, "proven")}))`;

/**
 * Live Expense count and total, plus a digest over the guarded live Expenses
 * created before this transaction (see {@link LedgerSnapshot}).
 * `transaction_timestamp()` is fixed for the page transaction, so rows the
 * page inserts are never counted as pre-existing. A page that upgrades a
 * booking into a guarded tier changes the digest, which stops the drain:
 * conservative, never silent.
 */
export async function snapshotExpenseLedger(
  db: Database,
): Promise<LedgerSnapshot> {
  const { rows } = await repositoryQueries(db).execute<{
    count: number;
    total: string;
    priorCount: number;
    priorTotal: string;
    priorDigest: string;
  }>(sql`
    SELECT count(*)::int AS count,
      coalesce(sum(e."costMinor"), 0)::text AS total,
      (count(*) FILTER (WHERE ${guardedPrior}))::int AS "priorCount",
      coalesce(sum(e."costMinor") FILTER (WHERE ${guardedPrior}), 0)::text AS "priorTotal",
      coalesce(md5(string_agg(e.id::text || ':' || e."costMinor"::text || ':' || coalesce(e."purchaseId"::text, ''), ',' ORDER BY e.id)
        FILTER (WHERE ${guardedPrior})), '') AS "priorDigest"
    FROM "Expense" e
    LEFT JOIN "FinancialTransaction" t
      ON t.shortcode = e."bookingTransactionCode" AND ${notDeleted("t")}
    WHERE ${notDeleted("e")}`);
  const row = rows[0]!;
  return {
    count: row.count,
    totalMinor: BigInt(row.total),
    priorCount: row.priorCount,
    priorTotalMinor: BigInt(row.priorTotal),
    priorDigest: row.priorDigest,
  };
}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;

/**
 * The drain already running, if any. One idle past the stall window lost its
 * page message: it is failed here so a new drain can start.
 */
export async function findRunningDrain(
  db: Database,
): Promise<{ shortcode: string } | null> {
  const q = repositoryQueries(db);
  const [running] = await q
    .select({
      id: runTable.id,
      shortcode: runTable.shortcode,
      updatedAt: runTable.updatedAt,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.purpose, "background"),
        eq(runTable.status, "running"),
        sql`${runTable.input}->>'kind' = ${DRAIN_KIND}`,
        notDeleted(runTable),
      ),
    )
    .limit(1);
  if (!running) return null;
  const stalledBefore = new Date(Date.now() - STALLED_AFTER_MS);
  if (running.updatedAt >= stalledBefore) return running;
  await q
    .update(runTable)
    .set({
      status: "failed",
      endedAt: new Date(),
      notes: "Statement history drain stalled; a new drain replaced it.",
    })
    .where(
      and(eq(runTable.id, running.id), lt(runTable.updatedAt, stalledBefore)),
    );
  return null;
}

/** A running background Run holding the drain's selection and zeroed counters. */
export async function createDrainRun(
  db: Database,
  actor: ActorContext,
  input: DrainRunInput,
  progress: DrainRunProgress,
): Promise<{ id: RunId; shortcode: string }> {
  const id = await ensureRun(db, actor, {
    purpose: "background",
    trigger: "backfill",
    status: "running",
    execution: false,
    notes: "Statement history drain",
  });
  // `Run.input`/`progress` are typed by the shared Run vocabularies; the drain
  // keeps its own strict shape there and parses it back with this module.
  const [created] = await repositoryQueries(db)
    .update(runTable)
    .set({ input: jsonb(input), progress: jsonb(progress) })
    .where(eq(runTable.id, id))
    .returning({ shortcode: runTable.shortcode });
  return { id, shortcode: created!.shortcode };
}

/**
 * Lock a running drain's Run row for this page transaction and read its
 * state; null when it is not a running drain. Uses `FOR NO KEY UPDATE` so
 * out-of-transaction `AiUsage` / `Answer` inserts referencing `Run.id` via FK
 * (`FOR KEY SHARE`) never deadlock against the page lock.
 */
export async function lockDrainRun(
  db: Database,
  runId: RunId,
): Promise<{ input: DrainRunInput; progress: DrainRunProgress } | null> {
  const [row] = await repositoryQueries(db)
    .select({
      status: runTable.status,
      input: runTable.input,
      progress: runTable.progress,
    })
    .from(runTable)
    .where(and(eq(runTable.id, runId), notDeleted(runTable)))
    .for("no key update")
    .limit(1);
  const input = drainRunInput.safeParse(row?.input);
  const progress = drainRunProgress.safeParse(row?.progress);
  return row?.status === "running" && input.success && progress.success
    ? { input: input.data, progress: progress.data }
    : null;
}

/** The drain's last committed counters. */
export async function readDrainProgress(
  db: Database,
  runId: RunId,
): Promise<DrainRunProgress> {
  const [row] = await repositoryQueries(db)
    .select({ progress: runTable.progress })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .limit(1);
  return drainRunProgress.parse(row?.progress);
}

/**
 * Save the drain's counters (also shown as the Run's imported, updated and
 * skipped counts) and, with a status, end the Run.
 */
export async function saveDrainRun(
  db: Database,
  runId: RunId,
  progress: DrainRunProgress,
  status?: "completed" | "needs_review" | "failed",
): Promise<void> {
  await repositoryQueries(db)
    .update(runTable)
    .set({
      progress: jsonb(progress),
      imported: progress.accepted,
      updated: progress.attached,
      skipped: progress.held,
      ...(status
        ? {
            status,
            endedAt: new Date(),
            notes: progress.stopReason
              ? `Statement history drain stopped: ${progress.stopReason}.`
              : "Statement history drain completed.",
          }
        : {}),
    })
    .where(eq(runTable.id, runId));
  await recordChange(db, { kind: "source", categories: ["run"] });
}
