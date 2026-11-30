import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { recordedAttributionMargins } from "~/server/domains/purchase-import/policy/replacement-attributions";
import type { DriftPolicy } from "~/server/kernel/api";

const id = z.string();

/** Purchases and Expenses the scope owns or would write. */
function touched(rows: Parameters<NonNullable<DriftPolicy["conserved"]>>[1]) {
  const purchases = new Set<string>();
  const expenses = new Set<string>();
  for (const row of rows) {
    if (row.table === "Purchase") purchases.add(row.id);
    if (row.table === "Expense") expenses.add(row.id);
    if (row.table === "ExpenseAttribution") {
      const expense = id.safeParse(row.values.expenseId);
      if (expense.success) expenses.add(expense.data);
    }
    const purchase = id.safeParse(row.values.purchaseId);
    if (purchase.success) purchases.add(purchase.data);
  }
  return { purchases: [...purchases], expenses: [...expenses] };
}

/**
 * The money facts a Cubby-approved purchase rewrite keeps, per Purchase: the
 * signed Expense cost on each date, each party's beneficiary and funder cents
 * as reports allocate them, and every bank allocation's transaction and
 * amount. Read inside the approval's write transaction.
 */
export const purchaseMoneyFacts: NonNullable<DriftPolicy["conserved"]> = async (
  tx: Database,
  rows,
) => {
  const wanted = touched(rows);
  const q = repositoryQueries(tx);
  const purchases = await q.execute<{ id: string }>(sql`
    SELECT DISTINCT id::text FROM (
      SELECT p.id FROM "Purchase" p WHERE p.id::text = ANY(${textArrayParam(wanted.purchases)})
      UNION SELECT e."purchaseId" FROM "Expense" e
      WHERE e.id::text = ANY(${textArrayParam(wanted.expenses)}) AND e."purchaseId" IS NOT NULL
    ) ids ORDER BY 1`);
  const ids = purchases.rows.map((row) => row.id);
  if (!ids.length) return { purchases: [] };
  const [expenses, attributions, allocations, parties] = await Promise.all([
    q.execute<{
      id: string;
      purchaseId: string;
      date: string | null;
      cost: string | null;
    }>(sql`
      SELECT ${expense.id}::text AS id, ${expense.purchaseId}::text AS "purchaseId",
        ${expense.date}::text AS date, ${expense.cost}::text AS cost
      FROM ${expense}
      WHERE ${expense.purchaseId}::text = ANY(${textArrayParam(ids)}) AND ${notDeleted(expense)}`),
    q.execute<{
      expenseId: string;
      role: "beneficiary" | "funder";
      ledgerPartyId: string | null;
      weight: number;
    }>(sql`
      SELECT ${expenseAttribution.expenseId}::text AS "expenseId", ${expenseAttribution.role} AS role,
        ${expenseAttribution.ledgerPartyId}::text AS "ledgerPartyId", ${expenseAttribution.weight}::float8 AS weight
      FROM ${expenseAttribution} JOIN ${expense} ON ${expense.id} = ${expenseAttribution.expenseId}
      WHERE ${expense.purchaseId}::text = ANY(${textArrayParam(ids)})
        AND ${notDeleted(expense)} AND ${notDeleted(expenseAttribution)}`),
    q.execute<{ purchaseId: string; transactionId: string; amount: string }>(
      sql`
      SELECT ${financialTransactionAllocation.purchaseId}::text AS "purchaseId",
        ${financialTransactionAllocation.transactionId}::text AS "transactionId",
        ${financialTransactionAllocation.amountMinor}::text AS amount
      FROM ${financialTransactionAllocation}
      WHERE ${financialTransactionAllocation.purchaseId}::text = ANY(${textArrayParam(ids)})
        AND ${notDeleted(financialTransactionAllocation)}
      ORDER BY 1, 2, 3`,
    ),
    q.execute<{ id: string; shortcode: string }>(
      sql`SELECT id::text, shortcode FROM "LedgerParty"`,
    ),
  ]);
  return {
    purchases: ids.map((purchaseId) => {
      const own = expenses.rows.filter((row) => row.purchaseId === purchaseId);
      const costByDate = new Map<string, bigint>();
      for (const row of own)
        costByDate.set(
          row.date ?? "",
          (costByDate.get(row.date ?? "") ?? 0n) + BigInt(row.cost ?? "0"),
        );
      const cents = new Map<string, bigint>();
      for (const share of recordedAttributionMargins({
        expenses: own.map((row) => ({
          id: row.id,
          cost: row.cost === null ? null : BigInt(row.cost),
        })),
        attributions: attributions.rows.map((row) => ({
          ...row,
          deletedAt: null,
        })),
        parties: parties.rows,
      })) {
        const slot = `${share.role}:${share.ledgerPartyId ?? ""}`;
        cents.set(slot, (cents.get(slot) ?? 0n) + share.cents);
      }
      return {
        id: purchaseId,
        costByDate: [...costByDate]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, cost]) => [date, cost.toString()]),
        parties: [...cents]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([slot, total]) => [slot, total.toString()]),
        allocations: allocations.rows
          .filter((row) => row.purchaseId === purchaseId)
          .map((row) => [row.transactionId, row.amount]),
      };
    }),
  };
};
