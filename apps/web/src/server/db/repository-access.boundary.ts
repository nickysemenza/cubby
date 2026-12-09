import { sql } from "drizzle-orm";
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
  runAfterCommit,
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
  // Loaded lazily so callers supplying their own Database do not eagerly
  // initialize the default pool (which requires DATABASE_URL outside Workers).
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

const MONEY_LOCK_KEY = "cubby:money";

const WRITE_LIMITS_MARK = "cubby.write_limits";

/** Row-lock and statement bounds every household write transaction runs under. */
const HOUSEHOLD_WRITE_LIMITS = {
  lock_timeout: 2_000,
  statement_timeout: 20_000,
  idle_in_transaction_session_timeout: 25_000,
} as const;

/**
 * Bound this transaction with `SET LOCAL` semantics unless an outer writer
 * already did, so a contended row lock refuses busy (`55P03`) and frees the
 * connection instead of queueing without limit.
 */
const householdWriteLimits = (mode: string) => sql`SELECT CASE
  WHEN coalesce(current_setting(${WRITE_LIMITS_MARK}, true), '') = '' THEN ${sql.join(
    Object.entries(HOUSEHOLD_WRITE_LIMITS).map(
      ([name, ms]) => sql`set_config(${name}, ${String(ms)}, true)`,
    ),
    sql` || `,
  )} || set_config(${WRITE_LIMITS_MARK}, ${mode}, true) ELSE '' END`;

/**
 * Serialize money/mail writes under the transaction-scoped Postgres money
 * lock, then bound the transaction's row-lock waits by its write mode.
 */
export async function repositoryHouseholdWriteDatabase<T>(
  db: Database,
  run: (transactionDb: Database) => Promise<T>,
  mode: "member" | "background" | "queued" = "member",
  lane: "money" | "mail" | "catalog" = "money",
): Promise<T> {
  return withTransactionDatabase(db, async (transactionDb) => {
    const q = repositoryQueries(transactionDb);
    if (lane !== "catalog")
      await q.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
      );
    await q.execute(householdWriteLimits(mode));
    return run(transactionDb);
  });
}

export async function repositoryAdmitHouseholdGate(
  q: Pick<RepositoryQueryClient, "execute">,
): Promise<void> {
  await q.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
  );
}
