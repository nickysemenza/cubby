import type { DrizzleTransaction } from "~/server/db";
import { acquireMoneyLock } from "~/server/db/money-lock";

/**
 * Take the money lock before writing a Vendor's names. Purchase
 * reconciliation matches Vendors by name and alias under the same lock, so a
 * rename never interleaves with a match (ADR 0036).
 */
export async function enterVendorNameWrite(tx: DrizzleTransaction) {
  await acquireMoneyLock(tx);
}
