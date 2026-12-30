import type { ExpenseId } from "@cubby/schemas/identifiers";
import { and, inArray, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerSourceClaim } from "~/server/db/schema";

const claimOccurredOn = sql<
  string | null
>`(${ledgerSourceClaim.normalizedEvidence}->>'occurredOn')`;

/**
 * Live source-claim dates by Expense, for the credit lines only: a later claim
 * date is refund evidence and means nothing on a charge. `cost` may be minor
 * units or dollars, since only its sign is read.
 */
export async function loadCreditClaimDates(
  db: Database,
  expenses: readonly {
    id: ExpenseId;
    cost: bigint | number | null;
    sourceCostMinor: number | null;
  }[],
): Promise<Map<string, string[]>> {
  const dates = new Map<string, string[]>();
  const creditIds = expenses
    .filter(
      (line) =>
        (line.cost !== null && line.cost < 0) ||
        (line.sourceCostMinor !== null && line.sourceCostMinor < 0),
    )
    .map((line) => line.id);
  if (creditIds.length === 0) return dates;
  const claims = await repositoryQueries(db)
    .select({
      expenseId: sql<ExpenseId>`${ledgerSourceClaim.expenseId}`,
      occurredOn: claimOccurredOn,
    })
    .from(ledgerSourceClaim)
    .where(
      and(
        inArray(ledgerSourceClaim.expenseId, creditIds),
        notDeleted(ledgerSourceClaim),
        sql`${claimOccurredOn} IS NOT NULL`,
      ),
    );
  for (const { expenseId, occurredOn } of claims) {
    if (!occurredOn) continue;
    const existing = dates.get(expenseId);
    if (existing) existing.push(occurredOn);
    else dates.set(expenseId, [occurredOn]);
  }
  return dates;
}
