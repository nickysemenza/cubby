/**
 * Transaction-scoped money lock state shared between `helpers/core.ts`
 * (savepoint release lifecycle) and `repository-access.boundary.ts` (lock
 * acquisition and lookup). Keeping this state in a leaf module avoids an
 * import cycle while ensuring every money lock acquired inside a savepoint
 * propagates to its parent transaction upon successful release.
 */

/**
 * What one transaction holds of the money lock: exclusive `cubby:money`, or
 * shared `cubby:money` plus the exclusive scope keys it took beneath it.
 */
export type MoneyLockHold =
  | { readonly mode: "exclusive" }
  | { readonly mode: "shared"; readonly scopes: ReadonlySet<string> };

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
 * Native transaction clients whose (sub)transaction took a money lock. The
 * lock lives until that subtransaction ends (or transfers to its parent on
 * RELEASE SAVEPOINT). Pool clients are never recorded: a lock taken outside a
 * transaction ends with its statement.
 */
const moneyLockHolds = new WeakMap<object, MoneyLockHold>();

export function readDirectMoneyLockHold(
  client: object,
): MoneyLockHold | undefined {
  return moneyLockHolds.get(client);
}

/** Record what a native transaction client holds; pool handles hold nothing. */
export function noteDirectMoneyLockHold(
  client: object,
  hold: MoneyLockHold,
): void {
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
 * PostgreSQL transfers transaction-scoped advisory locks acquired inside a
 * savepoint to its parent transaction upon `RELEASE SAVEPOINT`. Mirror that
 * transfer once the child savepoint succeeds; never promote on rollback,
 * commit failure, or onto a non-transaction pool client.
 */
export function promoteMoneyLockHold(
  childClient: object,
  parentClient: object,
): void {
  if (!("rollback" in parentClient)) return;
  const hold = moneyLockHolds.get(childClient);
  if (!hold) return;
  noteDirectMoneyLockHold(parentClient, hold);
}
