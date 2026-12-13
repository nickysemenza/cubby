import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";

const MONEY_LOCK_KEY = "cubby:money";

/**
 * Acquires the single transaction-scoped Postgres advisory lock for money
 * reconciliation (`Purchase`, `Expense`, `FinancialTransaction`,
 * `LedgerTransfer`, `Shipment`). Replaces ADR 0029's 3-lane speculative
 * `seq`-fenced batch retry loops (ADR 0036).
 */
export async function acquireMoneyLock(
  tx: Pick<RepositoryQueryTransaction, "execute">,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
  );
}

const QUEUED_WRITE_MODE = "queued";

/** Limits for a queued (agent) write: bounded lock waits and a fixed budget. */
const QUEUED_WRITE_LIMITS = {
  // Background catch-up holds the lock in short chunks; 4 s outlasts one.
  lock_timeout: 4_000,
  statement_timeout: 20_000,
  idle_in_transaction_session_timeout: 25_000,
  transaction_timeout: 25_000,
} as const;

/**
 * Bound this transaction with `SET LOCAL` semantics before it waits on any
 * lock, so a queued writer refuses busy (`55P03`) instead of queueing without
 * limit. `cubby.write_limits` names the mode for diagnostics.
 */
const queuedWriteLimits = sql`SELECT ${sql.join(
  Object.entries(QUEUED_WRITE_LIMITS).map(
    ([name, ms]) => sql`set_config(${name}, ${String(ms)}, true)`,
  ),
  sql`, `,
)}, set_config('cubby.write_limits', ${QUEUED_WRITE_MODE}, true)`;

/**
 * Native transaction clients whose (sub)transaction took the money lock in
 * {@link withMoneyLock}. The lock lives until that subtransaction ends, so its
 * descendants hold it too.
 */
const moneyLockedClients = new WeakSet<object>();

const holdsMoneyLock = (db: Database): boolean => {
  for (
    let handle: Database | undefined = db;
    handle;
    handle = repositoryParentDatabase(handle)
  )
    if (moneyLockedClients.has(repositoryQueries(handle))) return true;
  return false;
};

/**
 * How long one money-lock holder waited for the lock and then held it. `hold`
 * runs from acquisition until the transaction settles (commit or rollback),
 * which is when Postgres releases a transaction-scoped advisory lock. A call
 * that joined a caller already holding the lock waited for nothing and reports
 * only its own share of the caller's hold.
 */
export type MoneyLockMetrics = {
  waitMs: number;
  holdMs: number;
  joined: boolean;
};

export type MoneyLockOptions = {
  limits?: "queued";
  /** Receives the wait and hold timings once the lock scope settles, even on failure. */
  onMetrics?: (metrics: MoneyLockMetrics) => void;
};

const elapsedMs = (from: number) =>
  Math.max(0, Math.round((performance.now() - from) * 1000) / 1000);

/**
 * Runs `fn` inside a database transaction serialized under the money lock.
 * On a handle that already holds the lock, `fn` joins the caller's
 * transaction: no savepoint and no second lock round-trip, so a thrown error
 * aborts the caller's transaction like any other write in it.
 */
export async function withMoneyLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  options: MoneyLockOptions = {},
): Promise<T> {
  const { onMetrics } = options;
  // Queued limits are SET LOCAL on a fresh boundary; keep that path whole.
  if (options.limits !== "queued" && holdsMoneyLock(db)) {
    if (!onMetrics) return fn(db);
    const joinedAt = performance.now();
    try {
      return await fn(db);
    } finally {
      onMetrics({ waitMs: 0, holdMs: elapsedMs(joinedAt), joined: true });
    }
  }
  let requestedAt: number | undefined;
  let lockedAt: number | undefined;
  try {
    return await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      if (options.limits === "queued") await q.execute(queuedWriteLimits);
      requestedAt = performance.now();
      await q.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
      );
      lockedAt = performance.now();
      moneyLockedClients.add(q);
      return fn(tx);
    });
  } finally {
    if (onMetrics && requestedAt !== undefined)
      onMetrics({
        waitMs:
          lockedAt === undefined
            ? elapsedMs(requestedAt)
            : Math.max(0, Math.round((lockedAt - requestedAt) * 1000) / 1000),
        holdMs: lockedAt === undefined ? 0 : elapsedMs(lockedAt),
        joined: false,
      });
  }
}

const MONEY_ENTITIES: ReadonlySet<string> = new Set([
  "purchase",
  "expense",
  "financialTransaction",
  "ledgerTransfer",
  "shipment",
  "sourceTransactionRecord",
]);

/** True when CRUD on `entity` must serialize under the money lock. */
export const isMoneyEntity = (entity: string): boolean =>
  MONEY_ENTITIES.has(entity);

/**
 * Runs `fn` in one transaction: money entities serialize under the money
 * lock, everything else opens an ordinary transaction.
 */
export function withEntityWrite<T>(
  db: Database,
  entity: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return isMoneyEntity(entity)
    ? withMoneyLock(db, fn)
    : repositoryTransactionDatabase(db, fn);
}
