import type { DrizzleTransaction } from "~/server/db";
import { acquireMoneyLock } from "~/server/db/money-lock";

/**
 * The money lock, before a removal, detach or repoint locks its first row.
 * Re-entrant within one transaction.
 */
export async function enterRemovalGate(tx: DrizzleTransaction): Promise<void> {
  await acquireMoneyLock(tx);
}
