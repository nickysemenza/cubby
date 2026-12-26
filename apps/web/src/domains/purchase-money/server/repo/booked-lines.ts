import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { acceptedOrderLinesForObservationsSql } from "./accepted-order-read";

/**
 * How much of what this capture booked is still live on its Purchase. A
 * deleted Purchase does not count: a reimport may have replaced it.
 */
export async function bookedLines(tx: Database, observationId: string) {
  const { rows } = await repositoryQueries(tx).execute<{
    live: number;
    gone: number;
    purchaseId: string | null;
  }>(sql`
    SELECT count(expense.id)::int AS live,
      count(line."expenseId") FILTER (WHERE expense.id IS NULL)::int AS gone,
      min(line."purchaseId"::text) AS "purchaseId"
    FROM ${acceptedOrderLinesForObservationsSql(sql`observation.id = ${observationId}`)} line
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId"
      AND expense."purchaseId" = line."purchaseId" AND ${notDeleted("expense")}
    WHERE line."purchaseId" IS NOT NULL`);
  return rows[0]!;
}
