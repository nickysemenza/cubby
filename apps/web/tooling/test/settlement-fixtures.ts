import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { transactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { Database } from "~/server/db";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import type { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

/** Seed a reconciled transaction and its synthetic settlement allocation. */
export async function insertSettlementTransaction(
  db: Database,
  values: Omit<
    Parameters<typeof insertWithShortcode<"financialTransaction">>[2],
    "amount"
  > & {
    purchaseId: PurchaseId;
    amount: number;
  },
) {
  const { amount, purchaseId, ...transactionValues } = values;
  const amountMinor = moneyToMinor(amount);
  const transaction = await seedBankTransaction(db, {
    ...transactionValues,
    amount: amountMinor,
  });
  await createPurchaseEventRecord(db, "FinancialTransactionAllocation", {
    transactionId: transaction.id,
    purchaseId,
    amountMinor,
  });
  return transactionDollars(transaction);
}
