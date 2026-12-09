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

/** Runs `fn` inside a database transaction serialized under the money lock. */
export async function withMoneyLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await repositoryQueries(tx).execute(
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
