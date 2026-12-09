import type { Database, DrizzleTransaction } from "~/server/db";
import { acquireMoneyLock } from "~/server/db/money-lock";
import type { vendor } from "~/server/db/schema";

/**
 * Take the money lock before writing a Vendor's names. Purchase
 * reconciliation matches Vendors by name and alias under the same lock, so a
 * rename never interleaves with a match (ADR 0036).
 */
export async function enterVendorNameWrite(tx: DrizzleTransaction) {
  await acquireMoneyLock(tx);
}

/**
 * @deprecated Kernel change reporting is retired (ADR 0036); purchase-import
 * drops this call with `server/kernel/` in Commit 7.
 */
export async function reportVendorNameWrite(
  _db: Database | DrizzleTransaction,
  _id: string,
  _columns: readonly string[],
  _before?: typeof vendor.$inferSelect,
): Promise<void> {}
