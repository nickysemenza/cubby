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
 * The money and identity facts a Cubby-approved purchase rewrite keeps, per
 * Purchase: its header (date, stated total, Vendor and purchaser, the Vendor
 * Account's party), each surviving Expense by id with its signed cost, date
 * and every party's beneficiary and funder cents, its Product and quantity,
 * and every bank allocation
 * by id with its transaction and amount. A rewrite that splits,
 * replaces or re-dates an Expense reads back changed, so only a member or a
 * reviewed correspondence approves it. Read inside the approval's write
 * transaction.
 */
export const purchaseMoneyFacts = async (
  tx: Database,
  rows: Parameters<NonNullable<DriftPolicy["conserved"]>>[1],
  provenAllocationId?: string,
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
  const [headers, expenses, attributions, allocations, parties] =
    await Promise.all([
      q.execute<{
        id: string;
        date: string | null;
        statedTotal: string | null;
        vendorId: string | null;
        purchaser: string | null;
        deleted: boolean;
      }>(sql`
        SELECT p.id::text, p.date::text AS date, p."statedTotalMinor"::text AS "statedTotal",
          p."vendorId"::text AS "vendorId",
          coalesce(p."purchaserOverrideId", a."ledgerPartyId")::text AS purchaser,
          p."deletedAt" IS NOT NULL AS deleted
        FROM "Purchase" p LEFT JOIN "VendorAccount" a ON a.id = p."vendorAccountId"
        WHERE p.id::text = ANY(${textArrayParam(ids)})`),
      q.execute<{
        id: string;
        purchaseId: string;
        date: string | null;
        cost: string | null;
        productId: string | null;
        productQuantity: number | null;
      }>(sql`
        SELECT ${expense.id}::text AS id, ${expense.purchaseId}::text AS "purchaseId",
          ${expense.date}::text AS date, ${expense.cost}::text AS cost,
          ${expense.productId}::text AS "productId", ${expense.productQuantity} AS "productQuantity"
        FROM ${expense}
        WHERE ${expense.purchaseId}::text = ANY(${textArrayParam(ids)}) AND ${notDeleted(expense)}
        ORDER BY 1`),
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
      q.execute<{
        id: string;
        purchaseId: string;
        transactionId: string;
        amount: string;
      }>(sql`
        SELECT ${financialTransactionAllocation.id}::text AS id,
          ${financialTransactionAllocation.purchaseId}::text AS "purchaseId",
          ${financialTransactionAllocation.transactionId}::text AS "transactionId",
          ${financialTransactionAllocation.amountMinor}::text AS amount
        FROM ${financialTransactionAllocation}
        WHERE ${financialTransactionAllocation.purchaseId}::text = ANY(${textArrayParam(ids)})
          AND ${notDeleted(financialTransactionAllocation)}
          AND ${financialTransactionAllocation.id}::text IS DISTINCT FROM ${provenAllocationId ?? null}
        ORDER BY 1`),
      q.execute<{ id: string; shortcode: string }>(
        sql`SELECT id::text, shortcode FROM "LedgerParty"`,
      ),
    ]);
  const margins = recordedAttributionMargins({
    expenses: expenses.rows.map((row) => ({
      id: row.id,
      cost: row.cost === null ? null : BigInt(row.cost),
    })),
    attributions: attributions.rows.map((row) => ({ ...row, deletedAt: null })),
    parties: parties.rows,
  });
  return {
    purchases: ids.map((purchaseId) => {
      const header = headers.rows.find((row) => row.id === purchaseId);
      return {
        id: purchaseId,
        header: header
          ? [
              header.date,
              header.statedTotal,
              header.vendorId,
              header.purchaser,
              header.deleted,
            ]
          : null,
        expenses: expenses.rows
          .filter((row) => row.purchaseId === purchaseId)
          .map((row) => [
            row.id,
            row.cost,
            row.date,
            row.productId,
            row.productQuantity,
            margins
              .filter((share) => share.expenseId === row.id)
              .map(
                (share) =>
                  `${share.role}:${share.ledgerPartyId ?? ""}:${share.cents}`,
              )
              .sort(),
          ]),
        allocations: allocations.rows
          .filter((row) => row.purchaseId === purchaseId)
          .map((row) => [row.id, row.transactionId, row.amount]),
      };
    }),
  };
};
