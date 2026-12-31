import { sql } from "drizzle-orm";

import { sleep } from "~/lib/retry";
import type { Database } from "~/server/db/database";
import {
  MONEY_LOCK_KEY,
  MONEY_LOCK_WAIT_MS,
  moneyLockStatement,
  MoneyLockUpgradeError,
  repositoryAcquireExclusiveMoneyLock,
  repositoryMoneyLockEntry,
  repositoryParentDatabase,
  repositoryQueries,
  repositoryReserveMoneyLockHold,
  repositoryTransactionDatabase,
  type MoneyLockEntry,
  type MoneyLockHold,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  canRetryGateRefusal,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import { createLogger } from "~/server/observability/log";

export { MoneyLockUpgradeError };

const logger = createLogger("money-lock", {}, undefined, {
  inheritContext: false,
});

const SLOW_MONEY_LOCK_WAIT_MS = 100;
const SLOW_MONEY_LOCK_HOLD_MS = 250;

/**
 * Thrown inside a scoped {@link withMoneyScope} transaction when a re-read
 * under lock discovers that a concurrent writer changed record relationships
 * so the held scopes no longer cover the write. Callers roll back the
 * transaction and retry with fresh scopes (or exclusive {@link withMoneyLock}).
 */
export class MoneyScopeStaleError extends Error {
  constructor(
    message = "Money scope changed concurrently; retry with fresh scopes",
  ) {
    super(message);
    this.name = "MoneyScopeStaleError";
  }
}

/** True when `db` already holds an acquired exclusive `cubby:money` lock. */
export function hasExclusiveMoneyLock(
  db: Database | Pick<RepositoryQueryTransaction, "execute">,
): boolean {
  const entry = repositoryMoneyLockEntry(db);
  return entry?.hold.mode === "exclusive" && !entry.pending;
}

/**
 * True when `db` already holds an acquired exclusive `cubby:money` lock or
 * shared `cubby:money` covering every key in `scopes`.
 */
export function moneyLockCoversScopes(
  db: Database | Pick<RepositoryQueryTransaction, "execute">,
  scopes: Iterable<string>,
): boolean {
  const entry = repositoryMoneyLockEntry(db);
  if (!entry || entry.pending) return false;
  if (entry.hold.mode === "exclusive") return true;
  for (const key of scopes) {
    if (!entry.hold.scopes.has(key)) return false;
  }
  return true;
}

const logSlowMoneyLock = (
  mode: "exclusive" | "shared",
  waitMs: number,
  holdMs: number,
  scopeCount: number,
  label?: string,
) => {
  logger.warn("slow money lock", {
    mode,
    waitMs,
    holdMs,
    scopeCount,
    ...(label ? { label } : {}),
  });
};

/*
 * Two-tier money lock (ADR 0036). Every money writer takes `cubby:money`
 * first: exclusive for graph restructuring (merges, splits, transfer pairing,
 * unmatched bank evidence, deletes), shared for writes confined to known
 * records. A shared holder then takes each record's scope key exclusively, in
 * one statement and sorted order, so two scoped writers wait on each other
 * only when they share a record and never in a cycle. Exclusive excludes every
 * shared holder, so a restructuring write and a scoped write never interleave.
 * Beneath held scopes a transaction never upgrades to exclusive and never adds
 * scope keys; both refuse with `MoneyLockUpgradeError`.
 */

/**
 * Acquires exclusive `cubby:money` for a graph-restructuring write
 * (`Purchase`, `Expense`, `FinancialTransaction`, `LedgerTransfer`,
 * `Shipment`). Replaces ADR 0029's 3-lane speculative `seq`-fenced batch retry
 * loops (ADR 0036). Joins a transaction that already holds it exclusively.
 */
export async function acquireMoneyLock(
  tx: Pick<RepositoryQueryTransaction, "execute">,
): Promise<void> {
  const requestedAt = performance.now();
  const outcome = await repositoryAcquireExclusiveMoneyLock(tx);
  if (outcome === "acquired") {
    const waitMs = elapsedMs(requestedAt);
    if (waitMs >= SLOW_MONEY_LOCK_WAIT_MS) {
      logSlowMoneyLock("exclusive", waitMs, 0, 0, "acquireMoneyLock");
    }
  }
}

const SCOPE_KEY = /^[a-z][a-zA-Z]*:.+$/su;

/**
 * Money scope keys name one record by kind and id (`product:<id>`,
 * `vendor:<id>`, `purchase:<id>`, `account:<id>`, `expense:<id>`,
 * `email:<id>`). Deduplicated and sorted by JavaScript code-unit order, the
 * one order every scoped writer locks in.
 */
export function moneyScopeKeys(scopes: Iterable<string>): string[] {
  const keys = [...new Set(scopes)].sort();
  for (const key of keys)
    if (!SCOPE_KEY.test(key))
      throw new Error(`Money scope key ${JSON.stringify(key)} is not kind:id`);
  return keys;
}

/**
 * One statement: shared `cubby:money`, then every scope key exclusively. The
 * volatile lock calls run above the ordinality sort, which keeps the lock
 * order in Postgres (as `advisoryXactLocks` relies on).
 */
const moneyScopeLockSql = (keys: readonly string[]) =>
  keys.length
    ? sql`SELECT CASE WHEN locks.ord = 1
        THEN pg_advisory_xact_lock_shared(hashtext(locks.key))
        ELSE pg_advisory_xact_lock(hashtextextended(locks.key, 0)) END
      FROM (SELECT key, ord FROM unnest(ARRAY[${sql.join(
        [MONEY_LOCK_KEY, ...keys].map((key) => sql`${key}`),
        sql`, `,
      )}]::text[]) WITH ORDINALITY AS keys(key, ord) ORDER BY ord) locks`
    : sql`SELECT pg_advisory_xact_lock_shared(hashtext(${MONEY_LOCK_KEY}))`;

/**
 * Whether a transaction already holding `hold` covers `keys` without locking
 * again. Exclusive covers everything; shared covers a subset of its scopes. A
 * shared holder asking for more throws rather than risk a lock-order cycle.
 */
function joinsMoneyScope(
  hold: MoneyLockHold | undefined,
  keys: readonly string[],
): boolean {
  if (!hold) return false;
  if (hold.mode === "exclusive") return true;
  const missing = keys.filter((key) => !hold.scopes.has(key));
  if (missing.length)
    throw new MoneyLockUpgradeError(
      `this transaction holds money scopes ${[...hold.scopes].join(", ") || "(none)"} and cannot add ${missing.join(", ")}`,
    );
  return true;
}

/**
 * Takes shared `cubby:money` plus the sorted exclusive scope keys on this
 * transaction. Joins when the transaction already holds exclusive
 * `cubby:money` or a superset of `scopes`.
 */
export async function acquireMoneyScope(
  tx: Pick<RepositoryQueryTransaction, "execute">,
  scopes: Iterable<string>,
): Promise<void> {
  const keys = moneyScopeKeys(scopes);
  const entry = repositoryMoneyLockEntry(tx);
  if (joinsMoneyScope(entry?.hold, keys)) {
    if (entry?.pending) await entry.pending;
    return;
  }
  const reservation = repositoryReserveMoneyLockHold(tx, {
    mode: "shared",
    scopes: new Set(keys),
  });
  const requestedAt = performance.now();
  try {
    await tx.execute(moneyLockStatement(moneyScopeLockSql(keys)));
    reservation.commit();
    const waitMs = elapsedMs(requestedAt);
    if (waitMs >= SLOW_MONEY_LOCK_WAIT_MS) {
      logSlowMoneyLock("shared", waitMs, 0, keys.length, "acquireMoneyScope");
    }
  } catch (error) {
    reservation.cancel(error);
    throw error;
  }
}

const QUEUED_WRITE_MODE = "queued";

/** Limits for a queued (agent) write: bounded lock waits and a fixed budget. */
const QUEUED_WRITE_LIMITS = {
  // Background catch-up holds the lock in short chunks; 4 s outlasts one.
  lock_timeout: MONEY_LOCK_WAIT_MS,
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
  /** Optional static caller label for slow-lock warnings (never include PII). */
  label?: string;
  /** Receives the wait and hold timings once the lock scope settles, even on failure. */
  onMetrics?: (metrics: MoneyLockMetrics) => void;
};

const elapsedMs = (from: number) =>
  Math.max(0, Math.round((performance.now() - from) * 1000) / 1000);

/**
 * Native transaction clients that {@link withMoneyLock} or
 * {@link withMoneyScope} opened. A nested call joins one of these without a
 * savepoint; a lock taken by a bare `acquireMoney*` statement still gets its
 * savepoint and only skips the lock round-trip.
 */
const moneyLockBoundaries = new WeakSet<object>();

/** True when `db` is already inside a {@link withMoneyLock} or {@link withMoneyScope} boundary. */
export const hasActiveMoneyLockBoundary = (db: Database): boolean => {
  for (
    let handle: Database | undefined = db;
    handle;
    handle = repositoryParentDatabase(handle)
  )
    if (moneyLockBoundaries.has(repositoryQueries(handle))) return true;
  return false;
};

type MoneyLockRequest =
  | { mode: "exclusive" }
  | { mode: "shared"; keys: readonly string[] };

const joinsMoneyLockRequest = (
  db: Database,
  request: MoneyLockRequest,
): MoneyLockEntry | undefined => {
  const entry = repositoryMoneyLockEntry(db);
  if (!entry) return undefined;
  if (request.mode === "shared") {
    joinsMoneyScope(entry.hold, request.keys);
    return entry;
  }
  if (entry.hold.mode === "shared")
    throw new MoneyLockUpgradeError(
      `this transaction holds shared money scopes ${[...entry.hold.scopes].join(", ") || "(none)"}`,
    );
  return entry;
};

async function withMoneyHold<T>(
  db: Database,
  request: MoneyLockRequest,
  fn: (tx: Database) => Promise<T>,
  options: MoneyLockOptions,
): Promise<T> {
  const { onMetrics } = options;
  const heldEntry = joinsMoneyLockRequest(db, request);
  // Queued limits are SET LOCAL on a fresh boundary; keep that path whole.
  if (
    options.limits !== "queued" &&
    heldEntry &&
    hasActiveMoneyLockBoundary(db)
  ) {
    if (heldEntry.pending) await heldEntry.pending;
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
  let unlockAt: number | undefined;
  const hold: MoneyLockHold =
    request.mode === "exclusive"
      ? request
      : { mode: "shared", scopes: new Set(request.keys) };
  try {
    const result = await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      if (options.limits === "queued") await q.execute(queuedWriteLimits);
      requestedAt = performance.now();
      // Re-check inside the open transaction/savepoint so a concurrent bare
      // acquire on the outer handle while the savepoint was opening is observed
      // before issuing SQL (preventing shared-to-exclusive upgrades).
      const activeEntry = joinsMoneyLockRequest(tx, request);
      if (activeEntry) {
        if (activeEntry.pending) await activeEntry.pending;
      } else {
        const reservation = repositoryReserveMoneyLockHold(q, hold);
        try {
          await q.execute(
            moneyLockStatement(
              request.mode === "exclusive"
                ? sql`SELECT pg_advisory_xact_lock(hashtext(${MONEY_LOCK_KEY}))`
                : moneyScopeLockSql(request.keys),
            ),
          );
          reservation.commit();
        } catch (error) {
          reservation.cancel(error);
          throw error;
        }
      }
      moneyLockBoundaries.add(q);
      lockedAt = performance.now();
      try {
        return await fn(tx);
      } finally {
        // Stop measuring hold at the end of `fn` — `pg_advisory_xact_lock`
        // releases at COMMIT, and any `flushAfterCommit` effects run outside
        // the lock. Including them in `holdMs` would overstate contention.
        unlockAt = performance.now();
      }
    });
    // Savepoint-release promotion into the parent transaction is owned once by
    // `withTransaction` / instrumented native `.transaction` (`money-lock-state.ts`).
    return result;
  } finally {
    if (requestedAt !== undefined) {
      const waitMs =
        lockedAt === undefined
          ? elapsedMs(requestedAt)
          : Math.max(0, Math.round((lockedAt - requestedAt) * 1000) / 1000);
      const holdMs =
        lockedAt === undefined
          ? 0
          : unlockAt === undefined
            ? elapsedMs(lockedAt)
            : Math.max(0, Math.round((unlockAt - lockedAt) * 1000) / 1000);
      if (
        waitMs >= SLOW_MONEY_LOCK_WAIT_MS ||
        holdMs >= SLOW_MONEY_LOCK_HOLD_MS
      ) {
        logSlowMoneyLock(
          request.mode,
          waitMs,
          holdMs,
          request.mode === "shared" ? request.keys.length : 0,
          options.label,
        );
      }
      onMetrics?.({
        waitMs,
        holdMs,
        joined: false,
      });
    }
  }
}

/**
 * Runs `fn` inside a database transaction holding exclusive `cubby:money`,
 * for graph-restructuring writes. On a handle that already holds it, `fn`
 * joins the caller's transaction: no savepoint and no second lock round-trip,
 * so a thrown error aborts the caller's transaction like any other write in
 * it. A handle holding only shared money scopes refuses with
 * {@link MoneyLockUpgradeError}.
 */
export function withMoneyLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  options: MoneyLockOptions = {},
): Promise<T> {
  return withMoneyHold(db, { mode: "exclusive" }, fn, options);
}

/**
 * Waits before re-running a queued write whose money lock or row lock timed
 * out (`55P03`) before it wrote anything. Background convergence holds
 * `cubby:money` in short chunks, so a few spaced attempts outlast it.
 */
const GATE_RETRY_DELAYS_MS = [400, 1_000, 2_000] as const;
const GATE_RETRY_JITTER_MS = 250;

/**
 * {@link withMoneyLock} for a queued write, run again when it was refused a
 * lock before it wrote anything. Each attempt proves its own outcome, so what
 * the caller wrote earlier never makes such a refusal look uncertain.
 */
export async function withRetriedMoneyLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  { wait = sleep }: { wait?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const outcome = await withDatabaseWriteOutcome(
      async (): Promise<{ done: true; value: T } | { done: false }> => {
        try {
          return {
            done: true,
            value: await withMoneyLock(db, fn, { limits: "queued" }),
          };
        } catch (error) {
          if (
            attempt < GATE_RETRY_DELAYS_MS.length &&
            canRetryGateRefusal(error)
          )
            return { done: false };
          throw translateDatabaseWriteFailure(error) ?? error;
        }
      },
      true,
    );
    if (outcome.done) return outcome.value;
    await wait(
      GATE_RETRY_DELAYS_MS[attempt]! +
        Math.floor(Math.random() * GATE_RETRY_JITTER_MS),
    );
  }
}

/**
 * Runs `fn` inside a database transaction holding shared `cubby:money` and
 * the sorted exclusive `scopes`, for writes confined to those records. Joins
 * a handle that holds exclusive `cubby:money` or a superset of `scopes`;
 * refuses (with {@link MoneyLockUpgradeError}) a handle holding other scopes.
 * Everything `fn` calls must stay on scoped writes: an exclusive money lock
 * inside refuses the same way.
 */
export function withMoneyScope<T>(
  db: Database,
  scopes: Iterable<string>,
  fn: (tx: Database) => Promise<T>,
  options: MoneyLockOptions = {},
): Promise<T> {
  return withMoneyHold(
    db,
    { mode: "shared", keys: moneyScopeKeys(scopes) },
    fn,
    options,
  );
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
 * lock, everything else opens an ordinary transaction. A money write that
 * names its `scopes` takes shared `cubby:money` plus those keys; without
 * them it takes the exclusive lock.
 */
export function withEntityWrite<T>(
  db: Database,
  entity: string,
  fn: (tx: Database) => Promise<T>,
  scopes?: readonly string[],
): Promise<T> {
  if (!isMoneyEntity(entity)) return repositoryTransactionDatabase(db, fn);
  const options: MoneyLockOptions = { label: `entity:${entity}` };
  return scopes?.length
    ? withMoneyScope(db, scopes, fn, options)
    : withMoneyLock(db, fn, options);
}
