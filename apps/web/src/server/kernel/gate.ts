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
import {
  findPgError,
  noteDatabaseWriteTiming,
  transactionGateAdmissions,
} from "~/server/errors/db-errors";
import { WorkRetryableError } from "~/server/kernel/work-errors";

import {
  inPassPage,
  inWorkContext,
  passWriteBudget,
  routineGate,
} from "./context";

type Q = Pick<RepositoryQueryClient, "execute">;

export type WriteMode = "background" | "member" | "queued";
export type WriteBudget = "atomic" | "page" | "scope";

const ROUTINE_HOLD_MS = 1_500;
const QUEUED_WAIT_MS = 15_000;
export const BACKGROUND_GATE_WAIT_MS = 500;
const MEMBER_GATE_WAIT_MS = 10_000;

const TIMEOUTS = {
  atomic: {
    statement: 15_000,
    idle: 20_000,
    transaction: 20_000,
  },
  page: {
    statement: ROUTINE_HOLD_MS,
    idle: ROUTINE_HOLD_MS,
    transaction: ROUTINE_HOLD_MS,
  },
  scope: {
    statement: 20_000,
    idle: 30_000,
    transaction: ROUTINE_HOLD_MS,
  },
} satisfies Record<
  WriteBudget,
  { statement: number; idle: number; transaction: number }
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
const writeLimits = (mode: WriteMode, budget: WriteBudget) => {
  const limits = TIMEOUTS[budget];
  const lock = mode === "member" ? MEMBER_GATE_WAIT_MS : 500;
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
    set_config('lock_timeout', ${String(lock)}, true)
    || set_config('statement_timeout', ${String(limits.statement)}, true)
    || set_config('idle_in_transaction_session_timeout', ${String(limits.idle)}, true)
    || ${transactionLimit}
    || set_config(${LIMITS_MARK}, ${mode}, true) ELSE '' END`;
};

const GATE_LOCK = sql`pg_advisory_xact_lock(hashtextextended('cubby:household-write', 0))`;

const effectiveMode = (mode: WriteMode): WriteMode =>
  mode === "member" && (inPassPage() || routineGate() || inWorkContext())
    ? "queued"
    : mode;

/**
 * Top-level transactions known to hold the gate. A nested admission may be
 * rolled back to its savepoint, so only top-level acquisitions are recorded.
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
  await enterGate(q, "member", { requireFirstLock: false });
}

/** Identify the household gate in pg_locks. */
export const householdGateLock = sql`locktype = 'advisory'
    AND classid = ((hashtextextended('cubby:household-write', 0) >> 32) & 4294967295)::oid
    AND objid = (hashtextextended('cubby:household-write', 0) & 4294967295)::oid
    AND objsubid = 1`;

/** Whether this transaction holds the household write gate. */
export const holdsHouseholdGate = sql`EXISTS (
  SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND ${householdGateLock} AND granted
)`;

/** How often a background writer probes while the gate is held or awaited. */
const QUEUED_POLL_MS = 50;

async function enterGate(
  q: Q,
  requestedMode: WriteMode,
  {
    requireFirstLock = true,
    probeOnly = false,
    budget = requestedMode === "member"
      ? (passWriteBudget() ?? "atomic")
      : requestedMode === "queued"
        ? "page"
        : "scope",
  }: {
    requireFirstLock?: boolean;
    probeOnly?: boolean;
    budget?: WriteBudget;
  } = {},
): Promise<void> {
  if (gateHeld(q)) return;
  const mode = effectiveMode(requestedMode);
  const started = performance.now();
  const member = mode === "member";
  const waitMs =
    mode === "background" ? BACKGROUND_GATE_WAIT_MS : QUEUED_WAIT_MS;
  const acquire = member
    ? sql`CASE WHEN ${writeLimits(mode, budget)} IS NOT NULL THEN ${GATE_LOCK}::text IS NOT NULL END`
    : sql`CASE WHEN pg_try_advisory_xact_lock(hashtextextended('cubby:household-write', 0))
        THEN ${writeLimits(mode, budget)} IS NOT NULL
        WHEN current_setting('idle_in_transaction_session_timeout')::interval = interval '0'
          THEN set_config('idle_in_transaction_session_timeout', ${String(QUEUED_WAIT_MS)}, true) IS NULL
        ELSE false END`;
  try {
    for (;;) {
      const {
        rows: [state],
      } = await q.execute<{
        held: boolean;
        first: boolean;
        acquired: boolean;
      }>(sql`
        WITH state AS MATERIALIZED (SELECT ${holdsHouseholdGate} AS held,
          pg_current_xact_id_if_assigned() IS NULL AND NOT EXISTS (
            SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
          ) AS first)
        SELECT held, first, CASE WHEN held THEN true
          WHEN first OR ${!requireFirstLock} THEN ${acquire} END AS acquired FROM state`);
      if (!state?.held && !state?.first && requireFirstLock)
        throw new Error(
          "The household write gate must be the transaction's first lock; open householdWrite at the mutation boundary",
        );
      if (state?.acquired) {
        if (!state.held)
          transactionGateAdmissions.set(q, {
            lane: mode,
            waitedMs: performance.now() - started,
          });
        const parent = parentTransaction(q);
        if (parent && !("rollback" in parent)) gatedTransactions.add(q);
        return;
      }
      // An inline writer may already own rows that the gate holder needs.
      // Abandon that transaction on a busy probe, leaving no waiter behind.
      if (probeOnly || !state?.first) throw new HouseholdWriteBusyError();
      // Try-lock honors PostgreSQL's waiting members without queueing behind
      // them. The short transaction budget is armed only after acquisition.
      if (performance.now() - started >= waitMs) {
        if (mode === "queued") throw new QueuedHouseholdGateBusyError();
        throw new HouseholdWriteBusyError();
      }
      await sleep(QUEUED_POLL_MS);
    }
  } catch (error) {
    noteDatabaseWriteTiming(error, mode, performance.now() - started);
    throw error;
  }
}

/**
 * Take the gate at the start of a writer that locks records ahead of its
 * kernel writes, before any of its row locks.
 */
export async function enterHouseholdGate(
  db: Database | Q,
  mode: WriteMode = "member",
  budget?: WriteBudget,
): Promise<void> {
  await enterGate("execute" in db ? db : repositoryQueries(db), mode, {
    budget,
  });
}

/**
 * Catalog applies and inline revision writers may be nested in an existing
 * transaction. If they already own locks, background admission takes one
 * nonblocking probe so it can release those locks promptly on contention.
 */
export function enterWriteTransaction(
  q: Q,
  options: {
    lane: KernelLane | null;
    mode: WriteMode;
    nonblockingGate?: boolean;
  },
): Promise<void> {
  return enterGate(q, options.mode, {
    requireFirstLock:
      options.lane === "money" || options.nonblockingGate === true,
    probeOnly: options.nonblockingGate ?? false,
  });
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
