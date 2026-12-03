import type { KernelLane } from "@cubby/schemas/kernel/machinery";
import { retryWithBackoff } from "@cubby/shared/retry";
/**
 * The household write gate (ADR 0029 section 6): every transaction that
 * writes a money-lane column, raises or fences a kernel revision, or dirties a
 * scope takes this one transaction-scoped advisory lock at read committed.
 * `SET LOCAL` timeouts let Postgres release the gate when a Worker dies
 * mid-transaction.
 */
import { sleep } from "@cubby/shared/retry";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { findPgError } from "~/server/errors/db-errors";
import { WorkRetryableError } from "~/server/kernel/work-errors";

import { inPassPage, routineGate } from "./context";

type Q = Pick<RepositoryQueryClient, "execute">;

export type WriteMode = "background" | "member" | "queued";

const ROUTINE_HOLD_MS = 1_500;
const QUEUED_WAIT_MS = 15_000;

const TIMEOUTS = {
  // A member waits at most 2 s behind a background apply.
  member: { lock: 2_000, statement: 15_000, idle: 20_000, transaction: 20_000 },
  queued: {
    lock: 500,
    statement: ROUTINE_HOLD_MS,
    idle: ROUTINE_HOLD_MS,
    transaction: ROUTINE_HOLD_MS,
  },
  background: {
    // A held member gate must produce 55P03 before the transaction deadline.
    lock: 500,
    statement: 20_000,
    idle: 30_000,
    transaction: ROUTINE_HOLD_MS,
  },
} satisfies Record<
  WriteMode,
  { lock: number; statement: number; idle: number; transaction: number }
>;

/** Gate admission was busy; retry without treating the work as a target fault. */
export class HouseholdWriteBusyError extends WorkRetryableError {
  override name = "HouseholdWriteBusyError";
  constructor(cause?: unknown) {
    super("Cubby is applying other changes; try again in a moment.", {
      cause,
    });
  }
}

/** A queued writer exhausted its admission budget before starting publication. */
export class QueuedHouseholdGateBusyError extends HouseholdWriteBusyError {
  override name = "QueuedHouseholdGateBusyError";
}

/** Retry an admission refusal after the rolled-back transaction released its locks. */
export function retryWriteAdmission<T>(write: () => Promise<T>) {
  return retryWithBackoff(write, {
    delayFor: (result, attempt) =>
      !result.ok &&
      result.error instanceof HouseholdWriteBusyError &&
      attempt === 0
        ? 250
        : null,
  });
}

/** Delay before retrying background work refused admission to the write gate. */
export const HOUSEHOLD_GATE_RETRY_MS = 5_000;

const LIMITS_MARK = "cubby.write_limits";

/**
 * Set this transaction's limits with `SET LOCAL` semantics, unless an earlier
 * write entry already set them: a nested writer keeps the outer transaction's
 * limits and never resets its budget.
 */
const writeLimits = (mode: WriteMode) => {
  const limits = TIMEOUTS[mode];
  // PostgreSQL leaves an already-running transaction timer at its original
  // deadline when one positive setting replaces another. Capture the remaining
  // budget before disarming and rearming it at the shorter deadline.
  const transactionLimit =
    mode === "member"
      ? sql`set_config('transaction_timeout', ${String(limits.transaction)}, true)`
      : sql`(WITH budget AS MATERIALIZED (
        SELECT CASE WHEN current_setting('transaction_timeout')::interval = interval '0'
          THEN ${limits.transaction}::int ELSE greatest(1, least(${limits.transaction},
            ceil(extract(epoch FROM transaction_timestamp() + current_setting('transaction_timeout')::interval
              - clock_timestamp()) * 1000)))::int END AS ms
      ), disarmed AS MATERIALIZED (
        SELECT ms, set_config('transaction_timeout', '0', true) AS reset FROM budget
      ) SELECT set_config('transaction_timeout', ms::text, true) FROM disarmed WHERE reset IS NOT NULL)`;
  return sql`CASE WHEN coalesce(current_setting(${LIMITS_MARK}, true), '') = '' THEN
    set_config('lock_timeout', ${String(limits.lock)}, true)
    || set_config('statement_timeout', ${String(limits.statement)}, true)
    || set_config('idle_in_transaction_session_timeout', ${String(limits.idle)}, true)
    || ${transactionLimit}
    || set_config(${LIMITS_MARK}, ${mode}, true) ELSE '' END`;
};

const GATE_LOCK = sql`pg_advisory_xact_lock(hashtextextended('cubby:household-write', 0))`;

const effectiveMode = (mode: WriteMode): WriteMode =>
  mode === "member" && (inPassPage() || routineGate()) ? "queued" : mode;

// Inline revision statements are composed once. Render the limits in the
// work context that executes the statement, preserving the outer timer.
export const takeHouseholdGate = sql`${{ getSQL: () => writeLimits(inPassPage() || routineGate() ? "background" : "member") }} AS limits, ${GATE_LOCK} AS gate`;

/**
 * Top-level transactions whose first statement took the gate
 * ({@link openHouseholdWriteTransaction}). Everything nested in one runs while
 * it holds the gate and limits, so a nested entry is a no-op statement and is
 * skipped. Only a first statement is recorded: no savepoint is open then, so
 * no rollback to a savepoint can release the lock while the transaction lives.
 */
const gatedTransactions = new WeakSet<Q>();

const parentTransaction = (q: Q): Q | undefined => {
  if (!("rollback" in q)) return undefined;
  // SAFETY: a query client carrying `rollback` is a native transaction.
  const parent = repositoryParentDatabase(q as RepositoryQueryTransaction);
  return parent ? repositoryQueries(parent) : undefined;
};

/** Whether `q` runs inside a top-level transaction recorded as holding the gate. */
const gateHeld = (q: Q): boolean => {
  for (
    let candidate: Q | undefined = q;
    candidate && "rollback" in candidate;
    candidate = parentTransaction(candidate)
  )
    if (gatedTransactions.has(candidate)) return true;
  return false;
};

/**
 * Take the gate in a statement of its own, ahead of a writer's revision reads
 * and kernel-keyed row writes. A revision read belongs in a later statement:
 * at read committed a statement's snapshot predates a gate wait inside it.
 */
export async function admitHouseholdGate(q: Q): Promise<void> {
  if (gateHeld(q)) return;
  await q.execute(sql`SELECT ${takeHouseholdGate}`);
}

/** Whether this transaction holds the household write gate. */
export const holdsHouseholdGate = sql`EXISTS (
  SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
    AND classid = ((hashtextextended('cubby:household-write', 0) >> 32) & 4294967295)::oid
    AND objid = (hashtextextended('cubby:household-write', 0) & 4294967295)::oid
    AND objsubid = 1 AND granted
)`;

/**
 * One statement: refuse unless the gate is held or the transaction has taken
 * no lock yet, then apply the limits and take the gate. A writer that held a
 * row while waiting for the gate could deadlock a gated apply, so every path
 * that takes the gate ahead of its row locks enters here.
 */
async function enterGate(
  q: Q,
  mode: WriteMode,
  nonblocking = false,
): Promise<boolean> {
  mode = effectiveMode(mode);
  if (gateHeld(q)) return true;
  if (mode === "queued" && !nonblocking) return enterQueuedGate(q);
  const lock = nonblocking
    ? sql`pg_try_advisory_xact_lock(hashtextextended('cubby:household-write', 0))`
    : sql`${GATE_LOCK}::text IS NOT NULL`;
  // Arm the queued holder's timer only after acquisition. Time spent polling
  // owns no gate and has its own admission deadline.
  const acquire =
    mode === "queued"
      ? sql`CASE WHEN ${lock} THEN ${writeLimits(mode)} IS NOT NULL
          WHEN current_setting('idle_in_transaction_session_timeout')::interval = interval '0'
          THEN set_config('idle_in_transaction_session_timeout', ${String(QUEUED_WAIT_MS)}, true) IS NULL
          ELSE false END`
      : sql`CASE WHEN ${writeLimits(mode)} IS NOT NULL THEN ${lock} END`;
  const state = await q.execute<{ ordered: boolean; acquired: boolean }>(sql`
    WITH state AS MATERIALIZED (SELECT ${holdsHouseholdGate} OR (
      pg_current_xact_id_if_assigned() IS NULL AND NOT EXISTS (
        SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
      )) AS ordered)
    SELECT ordered, CASE WHEN ordered THEN ${acquire} END AS acquired FROM state`);
  if (!state.rows[0]?.ordered)
    throw new Error(
      "The household write gate must be the transaction's first lock; open householdWrite at the mutation boundary",
    );
  return state.rows[0].acquired;
}

/** How often a queued writer looks again while the gate is held or awaited. */
const QUEUED_POLL_MS = 50;

/**
 * Bulk output never waits in the gate's lock queue: it takes the gate only
 * when it is free and no writer waits for it (a waiting request makes a
 * non-blocking one fail), and looks again until its lock budget is spent. A
 * member write therefore waits for at most the page that holds the gate.
 */
async function enterQueuedGate(q: Q): Promise<boolean> {
  const until = Date.now() + QUEUED_WAIT_MS;
  for (;;) {
    if (await enterGate(q, "queued", true)) return true;
    if (Date.now() >= until) throw new QueuedHouseholdGateBusyError();
    await sleep(QUEUED_POLL_MS);
  }
}

/**
 * Take the gate at the start of a writer that locks records ahead of its
 * kernel writes, before any of its row locks.
 */
export async function enterHouseholdGate(
  db: Database | Q,
  mode: WriteMode = "member",
): Promise<void> {
  await enterGate("execute" in db ? db : repositoryQueries(db), mode);
}

/**
 * Session limits for this transaction only, then the gate, in one statement.
 * A money write enters with the gate as its first lock. A catalog apply takes
 * it the way a kernel statement carries it, since a synchronous reconcile may
 * run nested in a transaction that already holds other locks. A locked
 * background computation tries the gate before spending its budget on reads;
 * busy admission throws the existing retryable gate error.
 */
export async function enterWriteTransaction(
  q: Q,
  options: {
    lane: KernelLane | null;
    mode: WriteMode;
    nonblockingGate?: boolean;
  },
): Promise<void> {
  const mode = effectiveMode(options.mode);
  if (options.lane === "money" || options.nonblockingGate) {
    const acquired = await enterGate(q, options.mode, options.nonblockingGate);
    if (!acquired) throw new HouseholdWriteBusyError();
    return;
  }
  if (gateHeld(q)) return;
  await q.execute(
    sql`SELECT ${writeLimits(mode)} AS limits, ${GATE_LOCK}::text IS NOT NULL AS gate`,
  );
}

/**
 * The first statement of a gated transaction: a money-lane entry. A top-level
 * transaction records that it holds the gate for its nested entries.
 */
export async function openHouseholdWriteTransaction(
  q: Q,
  mode: WriteMode,
): Promise<void> {
  try {
    await enterWriteTransaction(q, { lane: "money", mode });
  } catch (error) {
    if (findPgError(error)?.code === "55P03")
      throw new HouseholdWriteBusyError(error);
    throw error;
  }
  const parent = parentTransaction(q);
  if (parent && !("rollback" in parent)) gatedTransactions.add(q);
}

/**
 * A member or service write to money-lane columns: read committed, the gate,
 * and a lock timeout reported as {@link HouseholdWriteBusyError}.
 */
export async function householdWrite<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  options: {
    mode?: WriteMode;
    onAdmissionBusy?: (error: HouseholdWriteBusyError) => never;
  } = {},
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    try {
      await openHouseholdWriteTransaction(
        repositoryQueries(tx),
        options.mode ?? "member",
      );
    } catch (error) {
      if (error instanceof HouseholdWriteBusyError)
        options.onAdmissionBusy?.(error);
      throw error;
    }
    return work(tx);
  });
}
