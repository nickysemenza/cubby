import { sql, type SQL } from "drizzle-orm";

import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";

// Only a line that brought the Product in counts as purchase evidence: an
// eBay sale or a discard is a product-linked Expense too
// (`expenseAcquisitionSql`).
export const hasAcquiringExpense = (productId: SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM "Expense" dq_acq
  WHERE dq_acq."productId" = ${productId} AND ${notDeleted("dq_acq")}
    AND ${sql.raw(actualExpenseSql("dq_acq"))}
    AND ${sql.raw(expenseAcquisitionSql("dq_acq"))}
)`;

// Identity links alone do not prove that the household acquired a Product.
// Confirmation requires a live order; it carries no item cost or quantity.
export const hasPurchaseProductLink = (productId: SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityLink" dq_pp
  JOIN "Purchase" dq_purchase ON dq_purchase."id" = dq_pp."fromEntityId" AND ${notDeleted("dq_purchase")}
  WHERE dq_pp."toEntityId" = ${productId} AND ${notDeleted("dq_pp")} AND dq_pp."kind" = 'purchaseProduct'
    AND dq_pp."acquisitionConfirmed" = true
)`;
