import type { FinancialTransactionId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
} from "~/server/db/retained-tables";

/** Load the source transaction and its account when both rows are live. */
export async function readLiveChargeWithAccount(
  db: Database,
  transactionId: FinancialTransactionId,
) {
  const [row] = await repositoryQueries(db)
    .select({ transaction: financialTransaction, account: financialAccount })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        eq(financialTransaction.id, transactionId),
        notDeleted(financialTransaction),
        notDeleted(financialAccount),
      ),
    );
  return row;
}
