import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { acceptedOrderLinesForObservationsSql } from "./accepted-order-read";

/**
 * How much of what this capture booked is still live on its Purchase, and
 * what those live lines sum to. A deleted Purchase does not count: a reimport
 * may have replaced it.
 */
export async function bookedLines(tx: Database, observationId: string) {
  const { rows } = await repositoryQueries(tx).execute<{
    live: number;
    itemIndices: number[] | null;
    gone: number;
    liveCostMinor: string;
    purchaseId: string | null;
  }>(sql`
    SELECT count(expense.id)::int AS live,
      array_agg(DISTINCT line."lineIndex") FILTER (
        WHERE expense."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.item_line)}
          AND expense."economicRole" = ${sqlEnumConstant(expenseEconomicRoleSchema, expenseEconomicRoleSchema.enum.vendor)}
          AND NOT expense.future
      ) AS "itemIndices",
      count(line."expenseId") FILTER (WHERE expense.id IS NULL)::int AS gone,
      coalesce(sum(expense."costMinor"), 0)::text AS "liveCostMinor",
      min(line."purchaseId"::text) AS "purchaseId"
    FROM ${acceptedOrderLinesForObservationsSql(sql`observation.id = ${observationId}`)} line
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId"
      AND expense."purchaseId" = line."purchaseId" AND ${notDeleted("expense")}
    WHERE line."purchaseId" IS NOT NULL`);
  const row = rows[0]!;
  return {
    live: row.live,
    itemIndices: new Set(row.itemIndices ?? []),
    gone: row.gone,
    liveCostMinor: BigInt(row.liveCostMinor),
    purchaseId: row.purchaseId,
  };
}
