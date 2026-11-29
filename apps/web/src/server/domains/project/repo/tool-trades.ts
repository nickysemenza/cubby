import type { ProductId } from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/project";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";

import type { DrizzleClient } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, product } from "~/server/db/schema";
import { effectiveExpenseTradeSql } from "~/server/domains/expense/repo/expense-inheritance";
import { categoryFeatureSql } from "~/server/domains/product-category/repo/category-feature";

const effectiveTrade = effectiveExpenseTradeSql();

/**
 * A tool's trade, taken from its largest principal, non-future, positive
 * Expense. `Product` has no `trade` column, so every tool surface consumes this
 * one derivation rather than approximating it independently.
 *
 * The predicate deliberately omits `costType = 'tools'`. Adding it drops real
 * trade coverage. Tie-breaks are cost descending, earliest date, then trade so
 * the answer is deterministic for contested tools.
 */
export async function deriveToolTrades(
  dbc: DrizzleClient,
  productIds?: ProductId[],
): Promise<Map<ProductId, Trade>> {
  if (productIds && productIds.length === 0) return new Map();
  const rows = await dbc
    .selectDistinctOn([expense.productId], {
      productId: expense.productId,
      trade: effectiveTrade,
    })
    .from(expense)
    .innerJoin(
      product,
      and(
        eq(product.id, expense.productId),
        categoryFeatureSql(sql`${product.categoryId}`, "tools"),
        notDeleted(product),
      ),
    )
    .where(
      and(
        productIds ? inArray(expense.productId, productIds) : undefined,
        eq(expense.lineKind, "principal"),
        actualExpense(),
        gt(expense.cost, 0n),
        notDeleted(expense),
      ),
    )
    .orderBy(
      asc(expense.productId),
      desc(expense.cost),
      asc(expense.date),
      asc(effectiveTrade),
    );
  return new Map(
    rows.flatMap((row) =>
      row.productId && row.trade ? [[row.productId, row.trade] as const] : [],
    ),
  );
}
