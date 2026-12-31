/**
 * Transaction-scoped money lock state shared between `helpers/core.ts`
 * (savepoint release lifecycle) and `repository-access.boundary.ts` (lock
 * acquisition and lookup). Keeping this state in a leaf module avoids an
 * import cycle while ensuring every money lock acquired inside a savepoint
 * (including native `tx.transaction()` savepoints and outer handles invoked
 * while a child savepoint is opening or active on the same connection) mirrors
 * PostgreSQL's subtransaction lock ownership without mutating
 * `withTransaction`'s `afterCommit` ancestry.
 */

export const MONEY_LOCK_WAIT_MS: number = 4_000;

/**
 * What one transaction holds of the money lock: exclusive `cubby:money`, or
 * shared `cubby:money` plus the exclusive scope keys it took beneath it.
 */
export type MoneyLockHold =
  | { readonly mode: "exclusive" }
  | { readonly mode: "shared"; readonly scopes: ReadonlySet<string> };

/**
 * An active or in-flight money lock hold on a native transaction client or
 * savepoint frame. `pending` is set while the SQL lock statement is in flight
 * so concurrent calls on the same transaction observe the reservation
 * synchronously (refusing incompatible upgrades immediately and awaiting
 * `pending` before returning on compatible joins).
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
 * Internal savepoint frame token created synchronously BEFORE Drizzle sends
 * `SAVEPOINT`, so even lock queries queued on an outer handle before the child
 * callback enters bind to the savepoint that PostgreSQL will roll back or
 * release. Once the child Drizzle transaction handle `tx` arrives, it is
 * stored on the frame so nested `outer.transaction()` calls delegate to `tx`
 * (using monotonically increasing Drizzle savepoint names `sp2`, `sp3`, ...)
 * rather than reusing `outer`'s `sp1`.
 */
type SavepointFrame = {
  readonly __moneyLockFrame: true;
  tx?: {
    transaction?: <R>(
      run: (tx: object) => Promise<R>,
      config?: unknown,
    ) => Promise<R>;
  };
};

const isSavepointFrame = (value: object): value is SavepointFrame =>
  "__moneyLockFrame" in value;

/**
 * Native transaction clients / savepoint frames that hold (or are acquiring) a
 * money lock. Pool clients are never recorded: a lock taken outside a
 * transaction ends with its statement.
 */
const moneyLockEntries = new WeakMap<object, MoneyLockEntry>();

/**
 * Child -> parent native transaction / savepoint frame ancestry strictly for
 * money lock lookup and promotion. Kept separate from `helpers/core.ts`'s
 * `transactionParents` so `repositorySavepoint` / native `tx.transaction()`
 * savepoints never alter `runAfterCommit` behavior.
 */
const moneyLockParents = new WeakMap<object, object>();

/**
 * Maps each Drizzle child transaction handle to the synchronous savepoint frame
 * created when its `.transaction()` call started.
 */
const transactionFrames = new WeakMap<object, SavepointFrame>();

/**
 * Owner -> currently open child savepoint frame on the same underlying
 * PostgreSQL connection. Updated synchronously before `SAVEPOINT` is queued and
 * restored in `finally` after `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
 */
const activeSavepointChildren = new WeakMap<object, SavepointFrame>();

/** Work each open savepoint frame hands its parent owner once it releases. */
const savepointReleaseCallbacks = new WeakMap<
  object,
  ((parentOwner: object) => void)[]
>();

const instrumentedTransactions = new WeakSet<object>();

const isNativeTransaction = (client: object): boolean =>
  "rollback" in client || isSavepointFrame(client);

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
 * Resolve the innermost active savepoint frame executing on `client`'s
 * connection, so locks acquired via an outer handle while a savepoint is
 * opening or active bind to the savepoint PostgreSQL will actually roll back
 * or release.
 */
export function activeMoneyLockOwner(client: object): object {
  if (!isNativeTransaction(client)) return client;
  let owner: object = transactionFrames.get(client) ?? client;
  let next = activeSavepointChildren.get(owner);
  while (next) {
    owner = next;
    next = activeSavepointChildren.get(owner);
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

/**
 * Run `callback` with the parent owner once the savepoint `frame` releases, so
 * other transaction-scoped lock state follows the same subtransaction as the
 * money lock. Dropped on rollback. A top-level transaction has no parent to
 * promote to, so registering on one does nothing.
 */
export function onSavepointFrameRelease(
  frame: object,
  callback: (parentOwner: object) => void,
): void {
  if (!isSavepointFrame(frame)) return;
  const callbacks = savepointReleaseCallbacks.get(frame);
  if (callbacks) callbacks.push(callback);
  else savepointReleaseCallbacks.set(frame, [callback]);
}

/**
 * Wrap a native transaction client's `.transaction()` savepoint method once so
 * even direct `outer.transaction(child => ...)` savepoints:
 * 1. Push a savepoint frame SYNCHRONOUSLY before Drizzle queues `SAVEPOINT`
 *    (binding concurrent outer-handle locks to the new savepoint).
 * 2. Parent the new frame under `activeMoneyLockOwner(client)` so calling
 *    `outer.transaction()` from inside an active child inherits that child's
 *    locks rather than skipping past it.
 * 3. Promote acquired locks, and run {@link onSavepointFrameRelease} work, to
 *    the parent frame ONLY on successful release.
 */
export function instrumentTransactionForMoneyLock(client: object): void {
  if (!("rollback" in client) || instrumentedTransactions.has(client)) return;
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
    const parentOwner = activeMoneyLockOwner(client);
    // If an inner savepoint is already active on this connection, delegate to
    // its live Drizzle transaction handle so PostgreSQL receives distinct
    // nested savepoint names (sp2, sp3, ...) instead of reusing outer's sp1.
    if (
      isSavepointFrame(parentOwner) &&
      parentOwner !== transactionFrames.get(client)
    ) {
      if (typeof parentOwner.tx?.transaction === "function") {
        return parentOwner.tx.transaction(run, config);
      }
      throw new Error(
        "Cannot open a concurrent savepoint on a transaction while another savepoint is still starting.",
      );
    }
    const frame: SavepointFrame = { __moneyLockFrame: true };
    activeSavepointChildren.set(parentOwner, frame);
    moneyLockParents.set(frame, parentOwner);
    let succeeded = false;
    try {
      const result = await originalTransaction(async (tx: object) => {
        frame.tx = tx as SavepointFrame["tx"];
        transactionFrames.set(tx, frame);
        instrumentTransactionForMoneyLock(tx);
        return await run(tx);
      }, config);
      succeeded = true;
      return result;
    } finally {
      frame.tx = undefined;
      activeSavepointChildren.delete(parentOwner);
      moneyLockParents.delete(frame);
      const releaseCallbacks = savepointReleaseCallbacks.get(frame);
      savepointReleaseCallbacks.delete(frame);
      if (succeeded) {
        promoteMoneyLockHold(frame, parentOwner);
        for (const callback of releaseCallbacks ?? []) callback(parentOwner);
      }
    }
  };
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
  instrumentTransactionForMoneyLock(client);
  const owner = activeMoneyLockOwner(client);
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
function promoteMoneyLockHold(childClient: object, parentClient: object): void {
  if (!isNativeTransaction(parentClient)) return;
  const childOwner = transactionFrames.get(childClient) ?? childClient;
  const entry = moneyLockEntries.get(childOwner);
  if (!entry) return;
  const parentOwner = transactionFrames.get(parentClient) ?? parentClient;
  const current = moneyLockEntries.get(parentOwner);
  moneyLockEntries.set(parentOwner, {
    hold: mergeMoneyLockHolds(current?.hold, entry.hold),
  });
}
