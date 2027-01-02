import {
  NO_PAYMENT_FOUND_PAGE_SIZE,
  type NoPaymentFoundScope,
} from "@cubby/schemas/no-payment-found";
import { and, desc, eq, notExists, sql } from "drizzle-orm";

import { executeExpenseDerivedBatch } from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { prepareExpenseDerivedRead } from "~/domains/expense/server/repo/lookup";
import {
  buildExpensePlotFilters,
  expenseAllocationRelationWithAttribution,
  prepareExpenseAttribution,
  resolveExpenseCategoryScope,
} from "~/domains/plot/server/sources/expense";
import { hasNoPaymentFound } from "~/lib/settlement-summary";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

import { loadPurchaseSettlements } from "./purchase";
import { bankSettlementAllocationWhere } from "./settlement-predicates";

export async function readNoPaymentFound(
  db: Database,
  input: NoPaymentFoundScope,
) {
  const { dateFrom, dateTo, filters, page } = input;
  const category = await resolveExpenseCategoryScope(db, filters);
  if (dateFrom > dateTo || category.kind === "empty")
    return { count: 0, totalCents: 0, orders: [] };

  const [derived, attribution] = await Promise.all([
    prepareExpenseDerivedRead(
      db,
      buildExpensePlotFilters(filters, dateFrom, dateTo, category),
    ),
    prepareExpenseAttribution({
      db,
      filters,
      dateFrom,
      dateTo,
      dimensions: ["spendingCategory"],
    }),
  ]);
  const client = getDb(db);
  const bankMatch = client
    .select({ id: financialTransactionAllocation.id })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchase.id),
        bankSettlementAllocationWhere,
      ),
    );

  const { orders: candidates } = await executeExpenseDerivedBatch(
    db,
    derived,
    (prepared) => {
      // An expense can contribute several allocation shares. Include its full
      // receipt cost once if any share qualifies for the active spending scope.
      const lines = client
        .selectDistinct({
          id: expense.id,
          purchaseId: expense.purchaseId,
          cost: expense.cost,
        })
        .from(expense)
        .innerJoin(
          expenseAllocationRelationWithAttribution(prepared, attribution),
          sql`allocation."expenseId" = ${expense.id}`,
        )
        .where(
          and(
            derived.where,
            derived.scope &&
              expenseAllocationScopeConditionSql("allocation", derived.scope),
          ),
        )
        .as("eligible_lines");

      return {
        orders: client
          .select({
            purchaseId: purchase.id,
            id: purchase.shortcode,
            name: purchase.displayLabel,
            date: purchase.date,
            cents: sql<number>`coalesce(sum(${lines.cost}), 0)`.mapWith(Number),
          })
          .from(purchase)
          .innerJoin(lines, eq(lines.purchaseId, purchase.id))
          .where(and(notDeleted(purchase), notExists(bankMatch)))
          .groupBy(purchase.id)
          .orderBy(sql`${purchase.date} DESC NULLS LAST`, desc(purchase.id)),
      };
    },
  );

  // The detail read also knows about pending shipment evidence that has
  // qualified as a match before a bank transaction is allocated.
  const settlements = await loadPurchaseSettlements(
    db,
    candidates.map(({ purchaseId }) => purchaseId),
  );
  const orders = candidates.filter(({ purchaseId }) => {
    const settlement = settlements.get(purchaseId);
    return settlement !== undefined && hasNoPaymentFound(settlement);
  });
  const offset = ((page ?? 1) - 1) * NO_PAYMENT_FOUND_PAGE_SIZE;
  return {
    count: orders.length,
    totalCents: orders.reduce((total, order) => total + order.cents, 0),
    orders:
      page === undefined
        ? []
        : orders
            .slice(offset, offset + NO_PAYMENT_FOUND_PAGE_SIZE)
            .map(({ id, name, date, cents }) => ({ id, name, date, cents })),
  };
}
