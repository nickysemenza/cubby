import type { LedgerPartyId } from "@cubby/schemas/identifiers";

import type { DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { acquireMoneyLock } from "~/server/db/money-lock";

/** Serialize source acceptance and settlement for one member, under the money lock. */
export async function lockPartySettlement(
  tx: Pick<DrizzleTransaction, "execute">,
  ledgerPartyId: LedgerPartyId,
): Promise<void> {
  await acquireMoneyLock(tx);
  await advisoryXactLock(tx, "purchase-settlement", ledgerPartyId);
}
