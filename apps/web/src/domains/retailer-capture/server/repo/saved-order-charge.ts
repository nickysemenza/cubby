import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, or } from "drizzle-orm";

import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  dismissNeedsYouForRecord,
  watchNeedsYouQuestions,
} from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, financialTransactionAllocation } from "~/server/db/schema";

import type { soleCharge } from "./recorded-payments";

export type SavedOrderCharge = NonNullable<
  Awaited<ReturnType<typeof attachSettledCharge>>
>;

/**
 * Join the charge that the trial settlement chose to a Purchase that has no
 * spending and no payment yet. Does nothing for any other Purchase, for a
 * charge that already paid for something, or for one of another amount.
 */
export async function attachSettledCharge(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  {
    transactionId,
    amountMinor,
    confirmsMerchant,
  }: NonNullable<Awaited<ReturnType<typeof soleCharge>>>,
  totalMinor: bigint,
) {
  const q = repositoryQueries(tx);
  const [spent, paid] = await Promise.all([
    q.$count(
      expense,
      and(eq(expense.purchaseId, purchaseId), notDeleted(expense)),
    ),
    q.$count(
      financialTransactionAllocation,
      and(
        or(
          eq(financialTransactionAllocation.purchaseId, purchaseId),
          eq(financialTransactionAllocation.transactionId, transactionId),
        ),
        notDeleted(financialTransactionAllocation),
      ),
    ),
  ]);
  if (spent || paid || amountMinor !== totalMinor) return null;
  const closedQuestions = await watchNeedsYouQuestions(tx, [transactionId]);
  const { allocationsByTransaction } = await commitSettlementAllocations(
    tx,
    [
      {
        transactionId,
        next: [{ purchaseId, amountMinor, confirmsMerchant }],
      },
    ],
    actor,
    { merchantConfirmation: "policy" },
  );
  const [allocation] = allocationsByTransaction.get(transactionId)!;
  await dismissNeedsYouForRecord(tx, "financialTransaction", transactionId);
  return {
    allocationId: allocation!.id,
    closedQuestions: await closedQuestions(),
  };
}
