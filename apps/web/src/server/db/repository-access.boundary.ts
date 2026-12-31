import { sql, type SQL } from "drizzle-orm";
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
  withBeforeCommitSavepoint,
  withTransaction,
  withTransactionDatabase,
  runAfterCommit,
  tryEnrollBeforeCommitValidation,
} from "~/server/db/helpers/core";
import {
  MONEY_LOCK_WAIT_MS,
  activeMoneyLockOwner,
  instrumentTransactionForMoneyLock,
  MoneyLockUpgradeError,
  onSavepointFrameRelease,
  readDirectMoneyLockEntry,
  readMoneyLockParent,
  reserveMoneyLockHold,
  type MoneyLockEntry,
  type MoneyLockHold,
  type MoneyLockReservation,
} from "~/server/db/money-lock-state";
import { getRequestDbScope } from "~/server/db/request-scope";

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

/**
 * Enroll keyed validation items into the enclosing `withTransaction`'s
 * `"validation"` phase right before the outermost commit, or return `false`
 * when `db` is not inside a `withTransaction` boundary.
 */
export function repositoryTryEnrollBeforeCommitValidation<T>(
  db: RepositoryQueryInput | Pick<RepositoryQueryClient, "execute">,
  entry: {
    key: string;
    items: readonly T[];
    flush: (tx: RepositoryQueryTransaction, items: T[]) => Promise<void>;
  },
): boolean {
  return tryEnrollBeforeCommitValidation(db, entry);
}

export function repositoryParentDatabase(
  db: RepositoryQueryInput,
): Database | undefined {
  return parentTransactionDatabase(db);
}

/**
 * The innermost open savepoint frame, or the transaction itself, that owns a
 * lock taken through `db` now. Undefined on a pool handle, whose locks end with
 * their statement.
 */
export function repositoryActiveSavepointOwner(
  db: RepositoryQueryInput,
): object | undefined {
  const client = repositoryQueries(db);
  if (!("rollback" in client)) return undefined;
  instrumentTransactionForMoneyLock(client);
  return activeMoneyLockOwner(client);
}

export function repositorySavepointParent(owner: object): object | undefined {
  return readMoneyLockParent(owner);
}

export function repositoryOnSavepointRelease(
  owner: object,
  callback: (parentOwner: object) => void,
): void {
  onSavepointFrameRelease(owner, callback);
}

export function repositoryQueries(
  db: RepositoryQueryInput,
): RepositoryQueryClient {
  return "rollback" in db ? db : getDb(db);
}

/** Open a native transaction or a savepoint on the caller's client. */
export async function repositorySavepoint<T>(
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
  return withBeforeCommitSavepoint(db, client, run);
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

/** Exclusive for graph restructuring, shared beneath keyed money scopes. */
export const MONEY_LOCK_KEY = "cubby:money";
export { MONEY_LOCK_WAIT_MS };

/** Force the volatile lock SELECT to finish between setting and restoring
 * the local timeout. A failed acquisition rolls back the local setting. */
export function moneyLockStatement(locks: SQL) {
  if (getRequestDbScope()?.kind !== "http") return locks;
  return sql`WITH prior AS MATERIALIZED (SELECT current_setting('lock_timeout') AS timeout)
    SELECT CASE WHEN (CASE WHEN timeout = '0'
      THEN set_config('lock_timeout',${String(MONEY_LOCK_WAIT_MS)},true)
      ELSE timeout END) IS NOT NULL
    THEN CASE WHEN (SELECT count(*) FROM (${locks}) acquired) > 0
      THEN CASE WHEN timeout = '0' THEN set_config('lock_timeout',timeout,true)
        ELSE timeout END
    END END FROM prior`;
}

export {
  MoneyLockUpgradeError,
  type MoneyLockEntry,
  type MoneyLockHold,
  type MoneyLockReservation,
};

type MoneyLockHandle =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

const moneyLockClient = (db: MoneyLockHandle): object =>
  "execute" in db ? db : repositoryQueries(db);

/** The money lock entry (including in-flight pending acquisition) for this handle or an ancestor. */
export function repositoryMoneyLockEntry(
  db: MoneyLockHandle,
): MoneyLockEntry | undefined {
  const seen = new Set<object>();
  for (
    let client: object | undefined = activeMoneyLockOwner(moneyLockClient(db));
    client;
  ) {
    if (seen.has(client)) return undefined;
    seen.add(client);
    const entry = readDirectMoneyLockEntry(client);
    if (entry) return entry;
    const directParent = readMoneyLockParent(client);
    if (!("rollback" in client) && !directParent) return undefined;
    if (directParent) {
      client = directParent;
      continue;
    }
    // SAFETY: a native client carrying `rollback` is a Drizzle transaction.
    const parent = parentTransactionDatabase(
      client as RepositoryQueryTransaction,
    );
    client = parent ? repositoryQueries(parent) : undefined;
  }
  return undefined;
}

/** Synchronously reserve a money lock hold before issuing its SQL lock query. */
export function repositoryReserveMoneyLockHold(
  db: MoneyLockHandle,
  hold: MoneyLockHold,
): MoneyLockReservation {
  return reserveMoneyLockHold(moneyLockClient(db), hold);
}

/**
 * Take exclusive `cubby:money` on this transaction unless it already holds it.
 * A transaction holding only shared `cubby:money` refuses with
 * {@link MoneyLockUpgradeError}.
 */
export async function repositoryAcquireExclusiveMoneyLock(
  db: MoneyLockHandle,
): Promise<"acquired" | "joined"> {
  const entry = repositoryMoneyLockEntry(db);
  if (entry?.hold.mode === "exclusive") {
    if (entry.pending) await entry.pending;
    return "joined";
  }
  if (entry)
    throw new MoneyLockUpgradeError(
      `this transaction holds shared money scopes ${[...entry.hold.scopes].join(", ") || "(none)"}`,
    );
  const client = moneyLockClient(db);
  const reservation = reserveMoneyLockHold(client, { mode: "exclusive" });
  try {
    // SAFETY: moneyLockClient returns a native client, which can execute SQL.
    await (client as Pick<RepositoryQueryClient, "execute">).execute(
      moneyLockStatement(
        sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
      ),
    );
    reservation.commit();
    return "acquired";
  } catch (error) {
    reservation.cancel(error);
    throw error;
  }
}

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
    if (lane !== "catalog") await repositoryAcquireExclusiveMoneyLock(q);
    await q.execute(householdWriteLimits(mode));
    return run(transactionDb);
  });
}

export async function repositoryAdmitHouseholdGate(
  q: Pick<RepositoryQueryClient, "execute">,
): Promise<void> {
  await repositoryAcquireExclusiveMoneyLock(q);
}
