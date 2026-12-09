import type { PgTable } from "drizzle-orm/pg-core";

import type { DrizzleTransaction } from "~/server/db";
import { acquireMoneyLock } from "~/server/db/money-lock";

/**
 * The money lock, before a removal, detach or repoint locks its first row.
 * Re-entrant within one transaction.
 */
export async function enterRemovalGate(tx: DrizzleTransaction): Promise<void> {
  await acquireMoneyLock(tx);
}

/**
 * @deprecated Kernel change reporting is retired (ADR 0036); callers outside
 * removal drop this with `server/kernel/` in Commit 7.
 */
export async function reportIdentityWrites(
  _tx: DrizzleTransaction,
  _rows: readonly { id: string; kind: string; shortcode: string | null }[],
): Promise<void> {}

/**
 * @deprecated Kernel change reporting is retired (ADR 0036); callers outside
 * removal drop this with `server/kernel/` in Commit 7.
 */
export async function reportRowWrites(
  _tx: DrizzleTransaction,
  _table: PgTable,
  _before: readonly object[],
  _columns: readonly string[],
): Promise<void> {}

/**
 * @deprecated Kernel change reporting is retired (ADR 0036); callers outside
 * removal drop this with `server/kernel/` in Commit 7.
 */
export async function reportChangedRows(
  _tx: DrizzleTransaction,
  _table: PgTable,
  _before: readonly object[],
  _added: readonly string[] = [],
): Promise<void> {}
