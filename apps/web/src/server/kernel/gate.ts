import type { KernelLane } from "@cubby/schemas/kernel/machinery";
import { retryWithBackoff } from "@cubby/shared/retry";
/**
 * Household write transaction limits: every write transaction sets `SET LOCAL`
 * Postgres timeouts (`lock_timeout`, `statement_timeout`,
 * `idle_in_transaction_session_timeout`, `transaction_timeout`) so a stalled
 * Worker or dead peer releases row locks promptly without serializing
 * unrelated writes behind global household advisory locks.
 */
import { sql, type SQL } from "drizzle-orm";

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

import { inPassPage, inWorkContext, routineGate } from "./context";

type Q = Pick<RepositoryQueryClient, "execute">;

export type WriteMode = "background" | "member" | "queued";
export type WriteBudget = "atomic" | "page" | "scope";
export type GateLane = KernelLane | "mail" | "media";

const MONEY_GATE_ENTITIES = new Set<string>([
  "expense",
  "purchase",
  "financialTransaction",
  "financialAccount",
  "ledgerTransfer",
  "sourceTransactionRecord",
  "sourceOccurrence",
  "transactionImport",
  "spendingCategory",
  "vendorAccount",
  "shipment",
  "shopOrder",
]);

/**
 * Which write lane classifies CRUD on `entity`, or `null` when non-money
 * CRUD runs in an ordinary transaction.
 */
export function entityGateLane(entity: string): GateLane | null {
  if (MONEY_GATE_ENTITIES.has(entity)) return "money";
  if (entity === "email") return "mail";
  return null;
}

const LOCK_TIMEOUT_MS = 2_000;
const STATEMENT_TIMEOUT_MS = 20_000;
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 25_000;
const TRANSACTION_TIMEOUT_MS = 25_000;

/** Write admission hit a lock wait timeout; retry without treating the work as a target fault. */
export class HouseholdWriteBusyError extends WorkRetryableError {
  override name = "HouseholdWriteBusyError";
  constructor(cause?: unknown) {
    super("Cubby is applying other changes; try again in a moment.", {
      cause,
    });
  }
}

/** A queued writer yielded before starting publication. */
export class QueuedHouseholdGateBusyError extends HouseholdWriteBusyError {
  override name = "QueuedHouseholdGateBusyError";
}

/** True when `error` (or any wrapped cause / AggregateError branch) is a transient write-admission refusal. */
export function isHouseholdWriteBusy(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (
      current instanceof HouseholdWriteBusyError ||
      ("name" in current &&
        (current.name === "HouseholdWriteBusyError" ||
          current.name === "QueuedHouseholdGateBusyError"))
    ) {
      return true;
    }
    if (current instanceof AggregateError) {
      for (const child of current.errors) stack.push(child);
    }
    if ("cause" in current && current.cause) stack.push(current.cause);
  }
  return false;
}

/** True when Postgres detected a row-lock deadlock (`40P01`) or serialization/lock-set retry (`40001`). */
export function isPgDeadlock(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "afterCommitFailure" in error &&
    error.afterCommitFailure === true
  ) {
    return false;
  }
  const code = findPgError(error)?.code;
  return code === "40P01" || code === "40001";
}

/** Retry a top-level write on transient admission refusal or Postgres deadlock (`40P01`). */
export function retryWriteAdmission<T>(write: () => Promise<T>) {
  return retryWithBackoff(write, {
    delayFor: (result, attempt) => {
      if (result.ok) return null;
      if (result.error instanceof HouseholdWriteBusyError && attempt === 0) {
        return 250;
      }
      if (isPgDeadlock(result.error) && attempt < 3) {
        return 25 + attempt * 50;
      }
      return null;
    },
  });
}

/** Delay before retrying background work refused admission on lock contention. */
export const HOUSEHOLD_GATE_RETRY_MS = 5_000;

const LIMITS_MARK = "cubby.write_limits";

/**
 * Set this transaction's limits with `SET LOCAL` semantics, unless an earlier
 * write entry already set them: a nested writer keeps the outer transaction's
 * limits and never resets its budget.
 */
const writeLimits = (mode: WriteMode) => {
  // PostgreSQL leaves an already-running transaction timer at its original
  // deadline when one positive setting replaces another. Capture the remaining
  // budget before disarming and rearming it at the shorter deadline.
  const transactionLimit =
    mode === "member"
      ? sql`set_config('transaction_timeout', ${String(TRANSACTION_TIMEOUT_MS)}, true)`
      : sql`(WITH budget AS MATERIALIZED (
        SELECT CASE WHEN current_setting('transaction_timeout')::interval = interval '0'
          THEN ${TRANSACTION_TIMEOUT_MS}::int ELSE greatest(1, least(${TRANSACTION_TIMEOUT_MS},
            ceil(extract(epoch FROM transaction_timestamp() + current_setting('transaction_timeout')::interval
              - clock_timestamp()) * 1000)))::int END AS ms
      ), disarmed AS MATERIALIZED (
        SELECT ms, set_config('transaction_timeout', '0', true) AS reset FROM budget
      ) SELECT set_config('transaction_timeout', ms::text, true) FROM disarmed WHERE reset IS NOT NULL)`;
  return sql`CASE WHEN coalesce(current_setting(${LIMITS_MARK}, true), '') = '' THEN
    set_config('lock_timeout', ${String(LOCK_TIMEOUT_MS)}, true)
    || set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)
    || set_config('idle_in_transaction_session_timeout', ${String(IDLE_IN_TRANSACTION_TIMEOUT_MS)}, true)
    || ${transactionLimit}
    || set_config(${LIMITS_MARK}, ${mode}, true) ELSE '' END`;
};

const effectiveMode = (mode: WriteMode): WriteMode =>
  mode === "member" && (inPassPage() || routineGate() || inWorkContext())
    ? "queued"
    : mode;

/**
 * Top-level transactions known to have entered a bounded write transaction.
 * A nested admission may be rolled back to its savepoint, so only top-level
 * entries are recorded here.
 */
const gatedTransactions = new WeakMap<Q, Set<GateLane>>();

const parentTransaction = (q: Q): Q | undefined => {
  if (!("rollback" in q)) return undefined;
  // SAFETY: a query client carrying `rollback` is a native transaction.
  const parent = repositoryParentDatabase(q as RepositoryQueryTransaction);
  return parent ? repositoryQueries(parent) : undefined;
};

/** Whether `q` runs inside a top-level transaction with write limits configured. */
export const anyGateHeld = (q: Q): boolean => {
  for (
    let candidate: Q | undefined = q;
    candidate && "rollback" in candidate;
    candidate = parentTransaction(candidate)
  ) {
    const held = gatedTransactions.get(candidate);
    if (held && held.size > 0) return true;
  }
  return false;
};

/**
 * Assert that `q` is inside a write transaction whose `SET LOCAL` limits have
 * been configured.
 */
export async function requireGate(q: Q, _lane?: GateLane): Promise<void> {
  if (anyGateHeld(q)) return;
  const { rows } = await q.execute<{ held: boolean }>(
    sql`SELECT coalesce(current_setting(${LIMITS_MARK}, true), '') <> '' AS held`,
  );
  if (rows[0]?.held) return;
  throw new Error(
    "A seq fence reads inside a bounded write transaction; enter the write transaction in an earlier statement",
  );
}

/**
 * Configure `SET LOCAL` write transaction limits ahead of kernel-keyed row
 * writes without acquiring a household-wide advisory lock.
 */
export async function admitHouseholdGate(
  q: Q,
  lane: GateLane = "money",
): Promise<void> {
  await enterGate(q, "member", { lane });
}

/** Legacy predicate for diagnostics queries over `pg_locks`; advisory write gates are removed. */
export const householdGateLock: SQL = sql`false`;

async function enterGate(
  q: Q,
  requestedMode: WriteMode,
  {
    lane = "money",
  }: {
    lane?: GateLane;
    requireFirstLock?: boolean;
    probeOnly?: boolean;
    acceptAnyHeldGate?: boolean;
    budget?: WriteBudget;
  } = {},
): Promise<void> {
  if (anyGateHeld(q)) return;
  const mode = effectiveMode(requestedMode);
  const started = performance.now();
  try {
    await q.execute(sql`SELECT ${writeLimits(mode)} AS applied`);
    const acquiredAt = performance.now();
    transactionGateAdmissions.set(q, {
      lane: mode,
      waitedMs: acquiredAt - started,
      acquiredAt,
    });
    const parent = parentTransaction(q);
    if (parent && !("rollback" in parent)) {
      let held = gatedTransactions.get(q);
      if (!held) {
        held = new Set();
        gatedTransactions.set(q, held);
      }
      held.add(lane);
    }
  } catch (error) {
    const refusal =
      findPgError(error)?.code === "55P03"
        ? new HouseholdWriteBusyError(error)
        : error;
    const waitedMs = performance.now() - started;
    transactionGateAdmissions.set(q, {
      lane: mode,
      waitedMs,
      acquiredAt: null,
    });
    noteDatabaseWriteTiming(refusal, mode, waitedMs);
    throw refusal;
  }
}

/**
 * Configure write transaction limits at the start of a writer.
 */
export async function enterHouseholdGate(
  db: Database | Q,
  mode: WriteMode = "member",
  budget?: WriteBudget,
  lane: GateLane = "money",
  options?: { acceptAnyHeldGate?: boolean },
): Promise<void> {
  await enterGate("execute" in db ? db : repositoryQueries(db), mode, {
    lane,
    budget,
    acceptAnyHeldGate: options?.acceptAnyHeldGate,
  });
}

/**
 * Enter a bounded write transaction with sane Postgres `SET LOCAL` timeouts.
 */
export function enterWriteTransaction(
  q: Q,
  options: {
    lane: GateLane | null;
    mode: WriteMode;
    nonblockingGate?: boolean;
    budget?: WriteBudget;
  },
): Promise<void> {
  const lane: GateLane = options.lane ?? "money";
  return enterGate(q, options.mode, {
    lane,
    ...(options.budget ? { budget: options.budget } : {}),
  });
}

/**
 * The first statement of a write transaction. A top-level transaction records
 * its bounded write entry for nested callers.
 */
export async function openHouseholdWriteTransaction(
  q: Q,
  mode: WriteMode,
  lane: GateLane = "money",
  budget?: WriteBudget,
): Promise<void> {
  await enterWriteTransaction(q, {
    lane,
    mode,
    ...(budget ? { budget } : {}),
  });
}

/**
 * A member or service write transaction with bounded `SET LOCAL` Postgres
 * timeouts and lock-wait timeouts reported as {@link HouseholdWriteBusyError}.
 */
export async function householdWrite<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  options: { mode?: WriteMode; lane?: GateLane; budget?: WriteBudget } = {},
): Promise<T> {
  const run = () =>
    repositoryTransactionDatabase(db, async (tx) => {
      await openHouseholdWriteTransaction(
        repositoryQueries(tx),
        options.mode ?? "member",
        options.lane ?? "money",
        options.budget,
      );
      return work(tx);
    });
  if ("rollback" in repositoryQueries(db)) return run();
  return retryWithBackoff(run, {
    delayFor: (result, attempt) =>
      !result.ok && isPgDeadlock(result.error) && attempt < 3
        ? 25 + attempt * 50
        : null,
  });
}
