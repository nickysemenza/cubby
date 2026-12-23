import {
  and,
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";

import { productLinkHeld } from "~/domains/expense/server/repo/product-link-hold";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase } from "~/server/db/schema";

/** The lines of Purchases that are one charge in US dollars, paid at once and
 * without an order, of which Cubby does not yet know what it was for. */
export async function openCharges(db: Database, where: SQL | undefined) {
  const { id, shortcode, name, productQuantity } = getTableColumns(expense);
  const rows = await repositoryQueries(db)
    .select({
      id,
      shortcode,
      name,
      productQuantity,
      held: productLinkHeld(sql`${expense.id}`),
      date: purchase.date,
      amountMinor: expense.cost,
    })
    .from(purchase)
    .innerJoin(expense, eq(expense.purchaseId, purchase.id))
    .where(
      and(
        where,
        isNull(purchase.orderId),
        isNull(purchase.sourceCurrency),
        isNotNull(purchase.date),
        eq(expense.lineBasis, "allocation"),
        eq(expense.lineKind, "principal"),
        notDeleted(purchase),
        notDeleted(expense),
        sql`(SELECT count(*) FROM "Expense" line
          WHERE line."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("line")}) = 1`,
        sql`(SELECT array_agg(paid."amountMinor") FROM "FinancialTransactionAllocation" paid
          WHERE paid."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("paid")})
          = ARRAY[${outer(expense.cost)}]`,
      ),
    );
  return rows.flatMap(({ date, amountMinor, ...line }) =>
    date === null || amountMinor === null ? [] : { ...line, date, amountMinor },
  );
}
