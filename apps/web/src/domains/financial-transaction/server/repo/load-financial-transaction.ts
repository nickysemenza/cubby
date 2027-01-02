import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialTransaction } from "~/server/db/schema";

export async function loadActiveFinancialTransaction(
  tx: Database,
  transactionId: string,
) {
  const id = parseEntityId("financialTransaction", transactionId);
  const [row] = await repositoryQueries(tx)
    .select()
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
    )
    .limit(1);
  return row ?? null;
}
