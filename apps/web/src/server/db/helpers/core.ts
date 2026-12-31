import { AsyncLocalStorage } from "node:async_hooks";

import type { PgTransactionConfig } from "drizzle-orm/pg-core";

import { mergeDatabaseChanges, type DatabaseChanges } from "~/lib/doorbell";
import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db/database";
import {
  createDatabase,
  resolveDatabaseRuntime,
} from "~/server/db/database-runtime";
import { notifyDatabaseChanges } from "~/server/db/freshness/client";
import { instrumentTransactionForMoneyLock } from "~/server/db/money-lock-state";
import type { RepositoryQueryTransaction } from "~/server/db/repository-access.boundary";
import {
  isTransactionTimeout,
  isTransientConnectionError,
  noteDatabaseWriteTiming,
  transactionGateAdmissions,
} from "~/server/errors/db-errors";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const transactionLog = createLogger("db-transaction");

/** Work that must not happen unless the enclosing transaction commits. */
export type AfterCommitEffect = (committedDb: Database) => Promise<void>;

/**
 * After-commit effects of each open {@link withTransaction}, keyed by both its
 * `DrizzleTransaction` and every `Database` facade over it.
 *
 * Contract: an effect enrolled through {@link runAfterCommit} on a
 * transaction-bound handle runs only once the OUTERMOST `withTransaction`
 * commits, with that transaction's root `Database`. A nested boundary is a
 * savepoint, not a commit: on release its effects move to the parent; on
 * rollback they are dropped with its rows. Queue publications and R2 deletes
 * go through here, so a unit nested in a caller's transaction (the MCP
 * purchase-agent call, a kernel write inside a workflow) neither wakes a
 * consumer before its rows are visible nor destroys bytes for rows a later
 * rollback restores. A transaction opened with a raw `.transaction()` instead
 * of `withTransaction` has no commit boundary and rejects deferred effects.
 */
type KeyedAfterCommit = {
  key: string;
  items: unknown[];
  flush: (db: Database, items: unknown[]) => Promise<void>;
};
type AfterCommitEntry = AfterCommitEffect | KeyedAfterCommit;
const afterCommitQueues = new WeakMap<object, AfterCommitEntry[]>();
type ScopedAfterCommit = KeyedAfterCommit & { db: Database };
const afterCommitScope = new AsyncLocalStorage<ScopedAfterCommit[]>();

async function flushOrScopeAfterCommit(
  db: Database,
  entry: KeyedAfterCommit,
): Promise<void> {
  const scope = afterCommitScope.getStore();
  if (!scope) return entry.flush(db, entry.items);
  const existing = scope.find((item) => item.key === entry.key);
  if (existing) existing.items.push(...entry.items);
  else scope.push({ ...entry, db });
}

const enrollAfterCommit = (
  queue: AfterCommitEntry[],
  entry: AfterCommitEntry,
) => {
  if (typeof entry !== "function") {
    const existing = queue.find(
      (item) => typeof item !== "function" && item.key === entry.key,
    );
    if (existing && typeof existing !== "function") {
      existing.items.push(...entry.items);
      return;
    }
  }
  queue.push(entry);
};

/** Coalesce keyed effects across commits in one request scope. */
export async function withAfterCommitScope<T>(
  fn: () => Promise<T>,
  finish: (flush: () => Promise<void>) => Promise<void> = (flush) => flush(),
): Promise<T> {
  if (afterCommitScope.getStore()) return fn();
  const pending: ScopedAfterCommit[] = [];
  return afterCommitScope.run(pending, async () => {
    try {
      return await fn();
    } finally {
      await finish(async () => {
        for (const entry of pending) {
          try {
            await entry.flush(entry.db, entry.items);
          } catch (error) {
            transactionLog.error("After-commit scoped effect failed", {
              error: String(error),
            });
          }
        }
      });
    }
  });
}
const committedChanges = new WeakMap<object, DatabaseChanges>();

/** Changes follow savepoint ownership; only a successful outer commit publishes. */
export async function recordCommittedChanges(
  db: Database | RepositoryQueryTransaction,
  changes: DatabaseChanges,
): Promise<void> {
  if (!Object.keys(changes).length) return;
  const pending = committedChanges.get(db);
  if (pending) {
    mergeDatabaseChanges(pending, changes);
    return;
  }
  if ("rollback" in db)
    throw new Error("Change notifications require withTransaction");
  await notifyDatabaseChanges(changes);
}
type BeforeCommitEffect = (tx: DrizzleTransaction) => Promise<void>;
type BeforeCommitPhase = "validation" | "fence" | "capture" | "publication";
type KeyedBeforeCommit = {
  phase: BeforeCommitPhase;
  key: string;
  items: unknown[];
  flush: (tx: DrizzleTransaction, items: unknown[]) => Promise<void>;
};
type BeforeCommitEntry =
  | {
      effect: BeforeCommitEffect;
      phase: BeforeCommitPhase;
    }
  | KeyedBeforeCommit;
const beforeCommitQueues = new WeakMap<object, BeforeCommitEntry[]>();

const enrollBeforeCommit = (
  queue: BeforeCommitEntry[],
  entry: BeforeCommitEntry,
) => {
  if ("flush" in entry) {
    const existing = queue.find(
      (item): item is KeyedBeforeCommit =>
        "flush" in item && item.key === entry.key && item.phase === entry.phase,
    );
    if (existing) {
      existing.items.push(...entry.items);
      return;
    }
  }
  queue.push(entry);
};

/**
 * Enroll keyed validation items to run once in the `"validation"` phase before
 * the outermost enclosing `withTransaction` commits (promoting on savepoint
 * release and discarding on savepoint rollback). Returns `false` when `db` is
 * not inside a `withTransaction` boundary so the caller can validate immediately.
 */
export function tryEnrollBeforeCommitValidation<T>(
  db: Database | RepositoryQueryTransaction | object,
  entry: {
    key: string;
    items: readonly T[];
    flush: (tx: DrizzleTransaction, items: T[]) => Promise<void>;
  },
): boolean {
  const pending = beforeCommitQueues.get(db);
  if (!pending) return false;
  enrollBeforeCommit(pending, {
    phase: "validation",
    key: entry.key,
    items: [...entry.items],
    flush: (tx, items) => {
      // SAFETY: `key` identifies one item type, preserved when entries coalesce.
      return entry.flush(tx, items as T[]);
    },
  });
  return true;
}

const flushBeforeCommitQueue = async (
  tx: DrizzleTransaction,
  entries: readonly BeforeCommitEntry[],
): Promise<void> => {
  for (const commitPhase of [
    "validation",
    "fence",
    "capture",
    "publication",
  ] as const) {
    for (const entry of entries.filter((item) => item.phase === commitPhase)) {
      if ("flush" in entry) await entry.flush(tx, entry.items);
      else await entry.effect(tx);
    }
  }
};

/**
 * Run a savepoint's pending validations now rather than at the outermost
 * commit, so a failure rolls back only that savepoint.
 */
export async function validateSavepoint(savepoint: Database): Promise<void> {
  const tx = boundTransaction(savepoint);
  const pending = beforeCommitQueues.get(savepoint);
  if (!tx || !pending) return;
  const due = pending.filter((entry) => entry.phase === "validation");
  pending.splice(
    0,
    pending.length,
    ...pending.filter((entry) => entry.phase !== "validation"),
  );
  await flushBeforeCommitQueue(tx, due);
}

type SavepointReleaseCallback = (parentClient: object) => void;
const savepointReleaseCallbacks = new WeakMap<
  object,
  SavepointReleaseCallback[]
>();

/**
 * Register a callback to run with the enclosing transaction client when a
 * nested savepoint releases cleanly. Discarded on rollback or on a top-level
 * transaction commit.
 */
export function onSavepointRelease(
  tx: object,
  callback: SavepointReleaseCallback,
): void {
  const callbacks = savepointReleaseCallbacks.get(tx);
  if (callbacks) callbacks.push(callback);
}

/**
 * Run a native Drizzle transaction or savepoint with its own child before-commit
 * queue so deferred validations behave identically to `withTransaction`:
 * - Inside an enclosing `withTransaction` (or outer `repositorySavepoint`),
 *   entries enrolled on `tx` promote into the parent queue ONLY after the
 *   savepoint succeeds and are discarded if the savepoint rolls back.
 * - On a standalone pooled handle with no enclosing queue, entries flush right
 *   before this transaction commits (rolling back cleanly on validation failure).
 */
export async function withBeforeCommitSavepoint<T>(
  parent: object,
  client: object & {
    transaction<R>(
      run: (tx: RepositoryQueryTransaction) => Promise<R>,
    ): Promise<R>;
  },
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  const parentBefore =
    beforeCommitQueues.get(parent) ?? beforeCommitQueues.get(client);
  const childBefore: BeforeCommitEntry[] = [];
  const isNested = "rollback" in client;
  const releaseCallbacks: SavepointReleaseCallback[] = [];
  const result = await client.transaction(async (tx) => {
    beforeCommitQueues.set(tx, childBefore);
    if (isNested) savepointReleaseCallbacks.set(tx, releaseCallbacks);
    try {
      const value = await run(tx);
      if (!parentBefore) {
        // SAFETY: `client` is a native Drizzle pool/transaction whose callback
        // yields a `DrizzleTransaction` projected as `RepositoryQueryTransaction`.
        await flushBeforeCommitQueue(tx as DrizzleTransaction, childBefore);
      }
      return value;
    } finally {
      savepointReleaseCallbacks.delete(tx);
    }
  });
  if (isNested) {
    for (const callback of releaseCallbacks) {
      callback(client);
    }
  }
  if (parentBefore) {
    for (const entry of childBefore) enrollBeforeCommit(parentBefore, entry);
  }
  return result;
}

/** Metadata follows all business writes, including successfully released savepoints. */
const runBeforeCommit = async (
  db: Database | RepositoryQueryTransaction,
  effect: BeforeCommitEffect,
  phase: BeforeCommitPhase,
): Promise<void> => {
  const pending = beforeCommitQueues.get(db);
  if (pending) {
    pending.push({ effect, phase });
    return;
  }
  if ("rollback" in db)
    throw new Error(
      "Before-commit work requires a transaction opened with withTransaction",
    );
  await withTransaction(db, effect);
};

// Active savepoint ancestry lets scoped server capabilities follow kernel writes
// without granting authority to the request pool or later transactions.
const transactionParents = new WeakMap<object, Database>();

/** Enroll facade-based work in the outer commit phase. */
export const runBeforeCommitDatabase = (
  db: Database,
  effect: (tx: Database) => Promise<void>,
  phase: BeforeCommitPhase,
) => runBeforeCommit(db, (tx) => effect(databaseForTransaction(tx)), phase);

/**
 * Run `effect` now on a pool-bound handle; on a handle inside a
 * {@link withTransaction}, hold it until the outermost commit.
 */
export function runAfterCommit<T>(
  db: Database | RepositoryQueryTransaction,
  effect: {
    key: string;
    items: T[];
    flush: (db: Database, items: T[]) => Promise<void>;
  },
): Promise<void>;
export function runAfterCommit(
  db: Database | RepositoryQueryTransaction,
  effect: AfterCommitEffect,
): Promise<void>;
export async function runAfterCommit<T>(
  db: Database | RepositoryQueryTransaction,
  effect:
    | AfterCommitEffect
    | {
        key: string;
        items: T[];
        flush: (db: Database, items: T[]) => Promise<void>;
      },
): Promise<void> {
  const entry: AfterCommitEntry =
    typeof effect === "function"
      ? effect
      : {
          key: effect.key,
          items: [...effect.items],
          flush: (committedDb, items) => {
            // SAFETY: Each key identifies one item type, preserved when its entries merge.
            return effect.flush(committedDb, items as T[]);
          },
        };
  const pending = afterCommitQueues.get(db);
  if (pending) {
    enrollAfterCommit(pending, entry);
    return;
  }
  if (!("rollback" in db)) {
    if (typeof entry === "function") await entry(db);
    else await flushOrScopeAfterCommit(db, entry);
  } else {
    const parent = transactionParents.get(db);
    if (!parent)
      throw new Error(
        "After-commit work requires a transaction opened with withTransaction",
      );
    if (typeof entry === "function") await entry(parent);
    else await entry.flush(parent, entry.items);
  }
}

/** Every effect is attempted; the transaction already committed either way. */
const flushAfterCommit = async (
  db: Database,
  effects: readonly AfterCommitEntry[],
): Promise<void> => {
  const failures: unknown[] = [];
  for (const effect of effects) {
    try {
      if (typeof effect === "function") await effect(db);
      else await flushOrScopeAfterCommit(db, effect);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1)
    throw Object.assign(
      new Error("Transaction committed, but an after-commit effect failed", {
        cause: failures[0],
      }),
      { afterCommitFailure: true },
    );
  if (failures.length > 1)
    throw Object.assign(
      new AggregateError(
        failures,
        `Transaction committed, but ${failures.length} after-commit effects failed`,
      ),
      { afterCommitFailure: true },
    );
};

/**
 * Get the underlying Drizzle client from the request-scoped Database handle.
 * This should ONLY be used within repo files to access the database.
 * Services and routers should never call this - they just pass Database around.
 */
export const getDb = (db: Database): DrizzleClient => {
  return resolveDatabaseRuntime(db).client;
};

/**
 * Is this handle an already-open transaction rather than the pooled Database?
 *
 * The `"rollback"` discriminator is shared with the schema-free repository boundary: repository code receives
 * either the request-scoped Database handle or a DrizzleTransaction, and the
 * transaction carries `rollback`, so presence of that key is the structural
 * signal separating them.
 * Keep {@link unwrapDb}, {@link withTransactionOn}, and the schema-free
 * repository boundary aligned; constructor identity does not survive module reloads.
 */
export const isTransaction = (
  db: Database | DrizzleClient | DrizzleTransaction,
): db is DrizzleTransaction => "rollback" in db;

/**
 * Safely unwrap Database or use DrizzleTransaction directly.
 * Detects if the input is already a DrizzleTransaction and returns it,
 * otherwise resolves the Database handle's repository client.
 */
export const unwrapDb = (db: Database | DrizzleTransaction): DrizzleClient => {
  return isTransaction(db) ? db : getDb(db);
};

/** The open transaction behind a transaction-bound handle; none for a pool handle. */
export const boundTransaction = (
  db: Database,
): DrizzleTransaction | undefined => {
  const client = getDb(db);
  return isTransaction(client) ? client : undefined;
};

export const parentTransactionDatabase = (
  db: Database | RepositoryQueryTransaction,
): Database | undefined => {
  return transactionParents.get("rollback" in db ? db : getDb(db));
};

/**
 * Transaction wrapper for interactive transactions (sequential operations).
 * Use this in repo functions when you need multiple operations to be atomic.
 */
export const withTransaction = async <T>(
  db: Database,
  fn: (tx: DrizzleTransaction) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> => {
  const parentBefore = beforeCommitQueues.get(db);
  const pending: AfterCommitEntry[] = [];
  const changes: DatabaseChanges = {};
  const before: BeforeCommitEntry[] = [];
  const result = await withTrace(TraceNames.db("transaction"), async (span) => {
    let timeout: { error: unknown } | undefined;
    const client = getDb(db);
    if (isTransaction(client)) instrumentTransactionForMoneyLock(client);
    let admission: ReturnType<typeof transactionGateAdmissions.get>;
    const releaseCallbacks: SavepointReleaseCallback[] = [];
    const transaction = client.transaction(async (tx) => {
      instrumentTransactionForMoneyLock(tx);
      afterCommitQueues.set(tx, pending);
      committedChanges.set(tx, changes);
      beforeCommitQueues.set(tx, before);
      transactionParents.set(tx, db);
      if (isTransaction(client))
        savepointReleaseCallbacks.set(tx, releaseCallbacks);
      try {
        const value = await fn(tx);
        if (!parentBefore) {
          // Capture may wait for another writer. Recheck live ownership
          // after that work, then complete Jobs in the same transaction.
          await flushBeforeCommitQueue(tx, before);
        }
        return value;
      } catch (error) {
        if (isTransactionTimeout(error) || isTransientConnectionError(error))
          timeout = { error };
        throw error;
      } finally {
        admission = transactionGateAdmissions.get(tx);
        savepointReleaseCallbacks.delete(tx);
        transactionParents.delete(tx);
      }
    }, config);
    try {
      const result = await transaction;
      // Money-lock savepoint promotion is owned exclusively by the instrumented
      // transaction wrapper (`money-lock-state.ts`); mirror gate admission and
      // savepoint-release hooks here.
      if (isTransaction(client)) {
        if (admission?.acquiredAt != null) {
          transactionGateAdmissions.set(client, admission);
          admission = undefined;
        }
        for (const callback of releaseCallbacks) {
          callback(client);
        }
      }
      return result;
    } catch (error) {
      // ROLLBACK cannot run on a session PostgreSQL has already terminated.
      const original =
        timeout && isTransientConnectionError(error) ? timeout.error : error;
      const timing = admission ?? transactionGateAdmissions.get(client);
      if (timing)
        noteDatabaseWriteTiming(original, timing.lane, timing.waitedMs);
      throw original;
    } finally {
      if (admission)
        span.setAttributes({
          "gate.mode": admission.lane,
          "gate.wait_ms": admission.waitedMs,
          "gate.hold_ms":
            admission.acquiredAt === null
              ? 0
              : performance.now() - admission.acquiredAt,
        });
    }
  });
  // Commit succeeded: effect failures must never roll the business result back.
  if (parentBefore)
    for (const entry of before) enrollBeforeCommit(parentBefore, entry);
  const parent = afterCommitQueues.get(db);
  const parentChanges = committedChanges.get(db);
  if (parentChanges) {
    mergeDatabaseChanges(parentChanges, changes);
  } else if (Object.keys(changes).length) {
    await notifyDatabaseChanges(changes);
  }
  if (parent) for (const entry of pending) enrollAfterCommit(parent, entry);
  else await flushAfterCommit(db, pending);
  return result;
};

/**
 * Composable transaction: **join** the caller's transaction when one is already
 * open, otherwise open one.
 *
 * Deliberately a different name from {@link withTransaction} rather than an
 * overload of it, because the two make different promises:
 *
 * - `withTransaction` promises *"I own a boundary"* — and its `db.transaction`
 *   trace span says exactly that.
 * - `withTransactionOn` promises only the weaker, composable *"my writes are
 *   atomic with whatever is already open"*. On the join path there is no new
 *   boundary, so emitting a `db.transaction` span there would attribute one to a
 *   caller that never opened it — while the enclosing `withTransaction`, which
 *   really does own it, already has the span.
 *
 * Use this for a repo write that must be atomic but may also be one step of a
 * larger caller-owned transaction (see `createEntityCrud`'s `update` in `repo/repository.ts`).
 */
export const withTransactionOn = async <T>(
  db: Database | DrizzleTransaction,
  fn: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> => {
  return isTransaction(db) ? fn(db) : withTransaction(db, fn);
};

/**
 * A `Database` handle whose repository client IS the open transaction, so
 * repository functions that take a `Database` (and open their own
 * transactions) run inside the caller's boundary: nested transactions become
 * savepoints. This is how one write and its derived projections commit
 * together without every repository learning a second parameter type.
 */
export const databaseForTransaction = (tx: DrizzleTransaction): Database => {
  const database = createDatabase(() => ({
    client: tx,
    withConnection: (fn) => fn(tx),
  }));
  const pending = afterCommitQueues.get(tx);
  if (pending) afterCommitQueues.set(database, pending);
  const changes = committedChanges.get(tx);
  if (changes) committedChanges.set(database, changes);
  const before = beforeCommitQueues.get(tx);
  if (before) beforeCommitQueues.set(database, before);
  return database;
};

/** {@link withTransaction} whose callback receives a transaction-backed `Database`. */
export const withTransactionDatabase = async <T>(
  db: Database,
  fn: (transactionDb: Database) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> =>
  withTransaction(db, (tx) => fn(databaseForTransaction(tx)), config);
