/**
 * Transaction-scoped money lock state shared between `helpers/core.ts`
 * (savepoint release lifecycle) and `repository-access.boundary.ts` (lock
 * acquisition and lookup). Keeping this state in a leaf module avoids an
 * import cycle while ensuring every money lock acquired inside a savepoint
 * (including native `tx.transaction()` savepoints and outer handles invoked
 * while a child savepoint is active on the same connection) mirrors
 * PostgreSQL's subtransaction lock ownership without mutating
 * `withTransaction`'s `afterCommit` ancestry.
 */

/**
 * What one transaction holds of the money lock: exclusive `cubby:money`, or
 * shared `cubby:money` plus the exclusive scope keys it took beneath it.
 */
export type MoneyLockHold =
  | { readonly mode: "exclusive" }
  | { readonly mode: "shared"; readonly scopes: ReadonlySet<string> };

/**
 * An active or in-flight money lock hold on a native transaction client.
 * `pending` is set while the SQL lock statement is in flight so concurrent
 * calls on the same transaction observe the reservation synchronously (refusing
 * incompatible upgrades immediately and awaiting `pending` before returning on
 * compatible joins).
 */
export type MoneyLockEntry = {
  readonly hold: MoneyLockHold;
  readonly pending?: Promise<void>;
};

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
 * Native transaction clients whose (sub)transaction holds (or is acquiring) a
 * money lock. The lock lives until that subtransaction ends (or transfers to
 * its parent on RELEASE SAVEPOINT). Pool clients are never recorded: a lock
 * taken outside a transaction ends with its statement.
 */
const moneyLockEntries = new WeakMap<object, MoneyLockEntry>();

/**
 * Savepoint child -> parent native transaction ancestry strictly for money lock
 * lookup and promotion. Kept separate from `helpers/core.ts`'s
 * `transactionParents` so `repositorySavepoint` / native `tx.transaction()`
 * savepoints never alter `runAfterCommit` behavior.
 */
const moneyLockParents = new WeakMap<object, object>();

/**
 * Parent -> currently executing child savepoint on the same underlying
 * PostgreSQL connection. Because Drizzle's parent and child handles share one
 * connection, any lock SQL issued on `parent` while `child` is open runs inside
 * `child`'s savepoint and is rolled back by PostgreSQL if `child` aborts.
 */
const activeSavepointChildren = new WeakMap<object, object>();

const instrumentedTransactions = new WeakSet<object>();

const isNativeTransaction = (client: object): boolean => "rollback" in client;

const mergeMoneyLockHolds = (
  current: MoneyLockHold | undefined,
  next: MoneyLockHold,
): MoneyLockHold => {
  if (current?.mode === "exclusive" || next.mode === "exclusive")
    return { mode: "exclusive" };
  if (current?.mode === "shared")
    return {
      mode: "shared",
      scopes: new Set([...current.scopes, ...next.scopes]),
    };
  return next;
};

/**
 * Resolve the innermost active savepoint executing on `client`'s connection,
 * so locks acquired via an outer handle while a savepoint is open are bound to
 * the savepoint that PostgreSQL will actually roll back or release.
 */
export function activeMoneyLockOwner(client: object): object {
  if (!isNativeTransaction(client)) return client;
  const seen = new Set<object>();
  let owner = client;
  while (activeSavepointChildren.has(owner)) {
    if (seen.has(owner)) break;
    seen.add(owner);
    owner = activeSavepointChildren.get(owner)!;
  }
  return owner;
}

export function readDirectMoneyLockEntry(
  client: object,
): MoneyLockEntry | undefined {
  return moneyLockEntries.get(client);
}

export function readMoneyLockParent(client: object): object | undefined {
  return moneyLockParents.get(client);
}

function trackMoneyLockParent(
  childClient: object,
  parentClient: object,
): () => void {
  if (!isNativeTransaction(childClient) || !isNativeTransaction(parentClient))
    return () => {};
  moneyLockParents.set(childClient, parentClient);
  return () => {
    moneyLockParents.delete(childClient);
  };
}

/**
 * Wrap a native transaction client's `.transaction()` savepoint method once so
 * even direct `outer.transaction(child => ...)` savepoints inherit ancestor
 * money lock checks, bind outer-handle lock SQL to the active savepoint, and
 * promote acquired locks to `outer` only on release.
 */
export function instrumentTransactionForMoneyLock(client: object): void {
  if (!isNativeTransaction(client) || instrumentedTransactions.has(client))
    return;
  const candidate = client as {
    transaction?: <R>(
      run: (tx: object) => Promise<R>,
      config?: unknown,
    ) => Promise<R>;
  };
  if (typeof candidate.transaction !== "function") return;
  instrumentedTransactions.add(client);
  const originalTransaction = candidate.transaction.bind(client);
  candidate.transaction = async <R>(
    run: (tx: object) => Promise<R>,
    config?: unknown,
  ): Promise<R> => {
    let childTx: object | undefined;
    const result = await originalTransaction(async (tx: object) => {
      childTx = tx;
      instrumentTransactionForMoneyLock(tx);
      const untrack = trackMoneyLockParent(tx, client);
      const previousActive = activeSavepointChildren.get(client);
      activeSavepointChildren.set(client, tx);
      try {
        return await run(tx);
      } finally {
        if (previousActive) activeSavepointChildren.set(client, previousActive);
        else activeSavepointChildren.delete(client);
        untrack();
      }
    }, config);
    if (childTx) promoteMoneyLockHold(childTx, client);
    return result;
  };
}

/** Record what a native transaction client holds; pool handles hold nothing. */
export function noteDirectMoneyLockHold(
  client: object,
  hold: MoneyLockHold,
): void {
  if (!isNativeTransaction(client)) return;
  const owner = activeMoneyLockOwner(client);
  instrumentTransactionForMoneyLock(owner);
  const current = moneyLockEntries.get(owner);
  moneyLockEntries.set(owner, {
    hold: mergeMoneyLockHolds(current?.hold, hold),
  });
}

export type MoneyLockReservation = {
  commit: () => void;
  cancel: (error: unknown) => void;
};

/**
 * Synchronously reserve a money lock hold on `client`'s active PostgreSQL
 * subtransaction BEFORE issuing the SQL advisory lock call, closing the
 * concurrent bare-acquire race on one transaction. Call `commit()` once
 * PostgreSQL grants the lock, or `cancel(err)` if the lock statement rejects
 * so the hold is rolled back cleanly.
 */
export function reserveMoneyLockHold(
  client: object,
  hold: MoneyLockHold,
): MoneyLockReservation {
  if (!isNativeTransaction(client)) {
    return { commit: () => {}, cancel: () => {} };
  }
  const owner = activeMoneyLockOwner(client);
  instrumentTransactionForMoneyLock(owner);
  const previous = moneyLockEntries.get(owner);
  let resolvePending!: () => void;
  let rejectPending!: (error: unknown) => void;
  const pending = new Promise<void>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  pending.catch(() => {
    // SILENT: prevents unhandled rejection when no concurrent caller awaits pending.
  });
  const entry: MoneyLockEntry = {
    hold: mergeMoneyLockHolds(previous?.hold, hold),
    pending,
  };
  moneyLockEntries.set(owner, entry);
  let settled = false;
  return {
    commit: () => {
      if (settled) return;
      settled = true;
      const current = moneyLockEntries.get(owner);
      if (current === entry) {
        moneyLockEntries.set(owner, { hold: entry.hold });
      }
      resolvePending();
    },
    cancel: (error: unknown) => {
      if (settled) return;
      settled = true;
      if (moneyLockEntries.get(owner) === entry) {
        if (previous) moneyLockEntries.set(owner, previous);
        else moneyLockEntries.delete(owner);
      }
      rejectPending(error);
    },
  };
}

/**
 * PostgreSQL transfers transaction-scoped advisory locks acquired inside a
 * savepoint to its parent transaction upon `RELEASE SAVEPOINT`. Mirror that
 * transfer once the child savepoint succeeds; never promote on rollback,
 * commit failure, or onto a non-transaction pool client.
 */
export function promoteMoneyLockHold(
  childClient: object,
  parentClient: object,
): void {
  if (!isNativeTransaction(parentClient)) return;
  const entry = moneyLockEntries.get(childClient);
  if (!entry) return;
  noteDirectMoneyLockHold(parentClient, entry.hold);
}
