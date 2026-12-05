import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type {
  PgAsyncDatabase,
  PgAsyncTransaction,
  PgTransactionConfig,
} from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import {
  getDb,
  parentTransactionDatabase,
  withTransaction,
  withTransactionDatabase,
  withHouseholdWriteDatabase,
  runAfterCommit,
  runBeforeCommit,
} from "~/server/db/helpers/core";

/** Native SQL builders without the assembled relational schema or pool ownership. */
export type RepositoryQueryClient = Pick<
  PgAsyncDatabase<NodePgQueryResultHKT>,
  | "select"
  | "selectDistinct"
  | "selectDistinctOn"
  | "insert"
  | "update"
  | "delete"
  | "execute"
  | "$with"
  | "with"
  | "$count"
>;
export type RepositoryQueryTransaction = RepositoryQueryClient &
  Pick<
    PgAsyncTransaction<NodePgQueryResultHKT, Record<string, never>>,
    "rollback"
  >;
export type RepositoryQueryInput = Database | RepositoryQueryTransaction;

export const repositoryBeforeCommit = (
  db: RepositoryQueryInput,
  effect: (tx: RepositoryQueryTransaction) => Promise<void>,
  options?: {
    phase?: "validation" | "fence" | "capture" | "publication";
    key?: string;
  },
): Promise<void> => runBeforeCommit(db, effect, options);

export const repositoryAfterCommit = (
  db: RepositoryQueryInput,
  effect: (committedDb: Database) => Promise<void>,
  key?: string,
): Promise<void> =>
  key
    ? runAfterCommit(db, { key, items: [], flush: effect })
    : runAfterCommit(db, effect);

export function repositoryParentDatabase(
  db: RepositoryQueryInput,
): Database | undefined {
  return parentTransactionDatabase(db);
}

export function repositoryQueries(
  db: RepositoryQueryInput,
): RepositoryQueryClient {
  return "rollback" in db ? db : getDb(db);
}

/**
 * Promote only the root bounded-stale handle (`HYPERDRIVE_CACHED`, read-only)
 * to the strong read/write handle (`HYPERDRIVE`). Scoped transactions and
 * injected test databases keep their own handle unchanged.
 */
export async function repositoryWritableDatabase(
  database: Database,
): Promise<Database> {
  const { boundedStaleDb, db } = await import("~/server/db");
  return database === boundedStaleDb ? db : database;
}

/** Open a native transaction or a savepoint on the caller's client. */
export function repositorySavepoint<T>(
  db: RepositoryQueryInput | Pick<RepositoryQueryClient, "execute">,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  // SAFETY: repositoryQueries projects the native pool/transaction without
  // replacing it. Its native transaction method is deliberately erased from
  // RepositoryQueryClient so schema-specific transaction types cannot escape.
  const client = (
    "execute" in db ? db : repositoryQueries(db)
  ) as RepositoryQueryClient & {
    transaction<R>(
      run: (tx: RepositoryQueryTransaction) => Promise<R>,
    ): Promise<R>;
  };
  return client.transaction(run);
}

/** Reuse the request/transaction runtime; projection never owns another client. */
export function repositoryTransaction<T>(
  db: Database,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  return withTransaction(db, run, config);
}

/** A passed native transaction is joined; a handle uses the existing savepoint policy. */
export function repositoryTransactionOn<T>(
  db: RepositoryQueryInput,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  return "rollback" in db ? run(db) : repositoryTransaction(db, run);
}

export function repositoryTransactionDatabase<T>(
  db: Database,
  run: (transactionDb: Database) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  return withTransactionDatabase(db, run, config);
}

/** Admit the household gate on the current native SQL transaction. */
export async function repositoryAdmitHouseholdGate(
  q: Pick<RepositoryQueryClient, "execute">,
): Promise<void> {
  const { admitHouseholdGate } = await import("~/server/kernel/gate");
  await admitHouseholdGate(q);
}

/** A write under a lane-scoped household gate, taken before any row lock. */
export function repositoryHouseholdWriteDatabase<T>(
  db: Database,
  run: (transactionDb: Database) => Promise<T>,
  mode?: "member" | "background" | "queued",
  lane?: "money" | "mail" | "catalog",
): Promise<T> {
  return withHouseholdWriteDatabase(db, run, mode, lane);
}
