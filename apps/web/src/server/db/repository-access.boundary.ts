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

/** Exclusive for graph restructuring, shared beneath keyed money scopes. */
export const MONEY_LOCK_KEY = "cubby:money";

/**
 * What one transaction holds of the money lock: exclusive `cubby:money`, or
 * shared `cubby:money` plus the exclusive scope keys it took beneath it.
 */
export type MoneyLockHold =
  | { readonly mode: "exclusive" }
  | { readonly mode: "shared"; readonly scopes: ReadonlySet<string> };

type MoneyLockHandle =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

/**
 * Native transaction clients whose (sub)transaction took a money lock. The
 * lock lives until that subtransaction ends, so its descendants hold it too.
 * Pool clients are never recorded: a lock taken outside a transaction ends
 * with its statement.
 */
const moneyLockHolds = new WeakMap<object, MoneyLockHold>();

const moneyLockClient = (db: MoneyLockHandle): object =>
  "execute" in db ? db : repositoryQueries(db);

/** The money lock this handle's transaction (or an ancestor) already holds. */
export function repositoryMoneyLockHold(
  db: MoneyLockHandle,
): MoneyLockHold | undefined {
  for (let client: object | undefined = moneyLockClient(db); client;) {
    const hold = moneyLockHolds.get(client);
    if (hold) return hold;
    if (!("rollback" in client)) return undefined;
    // SAFETY: a native client carrying `rollback` is a Drizzle transaction.
    const parent = parentTransactionDatabase(
      client as RepositoryQueryTransaction,
    );
    client = parent ? repositoryQueries(parent) : undefined;
  }
  return undefined;
}

/** Record what the handle's own transaction now holds; pool handles hold nothing. */
export function repositoryNoteMoneyLockHold(
  db: MoneyLockHandle,
  hold: MoneyLockHold,
): void {
  const client = moneyLockClient(db);
  if (!("rollback" in client)) return;
  const current = moneyLockHolds.get(client);
  if (current?.mode === "exclusive") return;
  moneyLockHolds.set(
    client,
    hold.mode === "shared" && current?.mode === "shared"
      ? { mode: "shared", scopes: new Set([...current.scopes, ...hold.scopes]) }
      : hold,
  );
}

/**
 * Upgrading shared `cubby:money` to exclusive waits for every other shared
 * holder, and two upgraders wait on each other forever. Refuse it at the call
 * site instead of letting Postgres pick a deadlock victim.
 */
export class MoneyLockUpgradeError extends Error {
  override name = "MoneyLockUpgradeError";
  constructor(detail: string) {
    super(
      `Money lock upgrade refused: ${detail}. Take the exclusive money lock (withMoneyLock) before any money scope in this transaction.`,
    );
  }
}

/**
 * Take exclusive `cubby:money` on this transaction unless it already holds it.
 * A transaction holding only shared `cubby:money` refuses with
 * {@link MoneyLockUpgradeError}.
 */
export async function repositoryAcquireExclusiveMoneyLock(
  db: MoneyLockHandle,
): Promise<"acquired" | "joined"> {
  const hold = repositoryMoneyLockHold(db);
  if (hold?.mode === "exclusive") return "joined";
  if (hold)
    throw new MoneyLockUpgradeError(
      `this transaction holds shared money scopes ${[...hold.scopes].join(", ") || "(none)"}`,
    );
  const client = moneyLockClient(db);
  // SAFETY: moneyLockClient returns a native client, which can execute SQL.
  await (client as Pick<RepositoryQueryClient, "execute">).execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`,
  );
  repositoryNoteMoneyLockHold(db, { mode: "exclusive" });
  return "acquired";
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
