import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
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
  lock_timeout: 2_000,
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

/** Runs `fn` inside a database transaction serialized under the money lock. */
export async function withMoneyLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  options: { limits?: "queued" } = {},
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    if (options.limits === "queued") await q.execute(queuedWriteLimits);
    await q.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
    );
    return fn(tx);
  });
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
