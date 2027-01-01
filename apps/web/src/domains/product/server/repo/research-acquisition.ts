import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { sql, type SQL } from "drizzle-orm";

import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase } from "~/server/db/schema";

/** Acquisition signals shared by Product research and its Work forecast. */
export const productResearchAcquisition = (
  productId: SQL,
  member: Parameters<typeof ownedByReceipt>[0],
  visibleExpense?: (purchaseId: SQL, bookingTransactionCode: SQL) => SQL,
) => sql`
  SELECT count(*) > 0 AS owned,
    max(${expense.createdAt}) FILTER (
      WHERE ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
        AND ${expense.lineBasis} = ${expenseLineBasisSchema.enum.item_line}
    ) AS "latestItemization",
    max(${purchase.date}) AS "latestPurchaseDate",
    max(${expense.cost}) AS "maxCostMinor"
  FROM ${expense}
  JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
  WHERE ${expense.productId} = ${productId}
    AND ${notDeleted(expense)} AND ${notDeleted(purchase)}
    AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
    AND ${ownedByReceipt(member)}
    AND ${visibleExpense?.(sql`${expense.purchaseId}`, sql`${expense.bookingTransactionCode}`) ?? sql`true`}
`;
