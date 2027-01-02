import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { sql } from "drizzle-orm";

import { expense } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const principal = expenseLineKindSchema.enum.principal;
const principalSql = sqlEnumConstant(expenseLineKindSchema, principal);

/** Matches isStandaloneExpenseDiscard for stored Expenses, including nulls. */
export function standaloneExpenseDiscardSql(alias: string) {
  const column = (name: string) =>
    sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  return sql<boolean>`(
    ${column("lineKind")} = ${principalSql}
    AND ${column(expense.cost.name)} IS NOT DISTINCT FROM 0
    AND ${column("productQuantity")} IS NOT NULL
    AND ${column("productQuantity")} > '-Infinity'::double precision
    AND ${column("productQuantity")} < 0
    AND ${column("productId")} IS NOT NULL
    AND ${column("purchaseId")} IS NULL
    AND ${column("projectId")} IS NULL
    AND ${column("future")} IS FALSE
  )`;
}
