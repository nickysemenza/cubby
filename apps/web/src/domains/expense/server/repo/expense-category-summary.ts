import type {
  ExpenseId,
  FinancialTransactionId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  spendingCategorySummarySchema,
  type SpendingCategorySummary,
} from "@cubby/schemas/spending-classification";
import { cents, dollars } from "@cubby/schemas/values/money";
import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

import {
  loadExpenseSpendingAllocations,
  type ExpenseSpendingAllocationRow,
} from "./expense-spending-allocation";

export function emptySpendingCategorySummary(
  notApplicable = false,
): SpendingCategorySummary {
  return {
    state: notApplicable ? "not_applicable" : "unclassified",
    categories: [],
    lineCount: 0,
    categorizedLineCount: 0,
    uncategorizedLineCount: 0,
    complete: notApplicable,
    amountsKnown: false,
  };
}

function summaryState(
  categoryCount: number,
  uncategorizedLineCount: number,
): SpendingCategorySummary["state"] {
  if (!categoryCount) return "unclassified";
  if (uncategorizedLineCount > 0) return "partial";
  return categoryCount > 1 ? "mixed" : "single";
}

type CategoryAllocation = Pick<
  ExpenseSpendingAllocationRow,
  "spendingCategoryShortcode" | "spendingCategoryName" | "amount"
> & { incomplete: boolean | null; suggested?: boolean | null };

export function summarizeCategoryAllocations(
  lines: Iterable<readonly CategoryAllocation[]>,
  monetary: boolean,
): SpendingCategorySummary {
  const categories = new Map<
    string,
    SpendingCategorySummary["categories"][number]
  >();
  let categorizedLineCount = 0;
  let lineCount = 0;
  let amountsKnown = monetary;
  for (const rows of lines) {
    lineCount++;
    if (
      rows.length &&
      rows.every(
        (row) =>
          row.spendingCategoryShortcode &&
          row.spendingCategoryName &&
          !row.incomplete,
      )
    )
      categorizedLineCount++;
    if (!rows.length || rows.some((row) => row.amount === null))
      amountsKnown = false;
    for (const row of rows) {
      if (!row.spendingCategoryShortcode || !row.spendingCategoryName) continue;
      const id = parseShortcodeFor(
        "spendingCategory",
        row.spendingCategoryShortcode,
      );
      const existing = categories.get(id);
      const amount =
        !monetary || row.amount === null || existing?.amount === null
          ? null
          : dollars(cents(existing?.amount ?? 0) + cents(row.amount));
      categories.set(id, {
        id,
        name: row.spendingCategoryName,
        amount,
        ...(row.suggested || existing?.suggested ? { suggested: true } : {}),
      });
    }
  }
  const uncategorizedLineCount = lineCount - categorizedLineCount;
  return spendingCategorySummarySchema.parse({
    state: summaryState(categories.size, uncategorizedLineCount),
    categories: [...categories.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    ),
    lineCount,
    categorizedLineCount,
    uncategorizedLineCount,
    complete: lineCount > 0 && uncategorizedLineCount === 0,
    amountsKnown: amountsKnown && lineCount > 0,
  });
}

async function purchaseLines(
  db: Database | DrizzleTransaction,
  ids: readonly PurchaseId[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({ id: expense.id, purchaseId: expense.purchaseId })
    .from(expense)
    .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
    .where(
      and(
        inArray(purchase.id, [...ids]),
        notDeleted(purchase),
        notDeleted(expense),
      ),
    );
}

async function loadPurchaseCategoryInputs(
  db: Database | DrizzleTransaction,
  ids: readonly PurchaseId[],
) {
  const lines = await purchaseLines(db, ids);
  const lineIdsByPurchase = new Map<PurchaseId, ExpenseId[]>();
  for (const { id, purchaseId } of lines) {
    if (purchaseId === null) continue;
    const lineIds = lineIdsByPurchase.get(purchaseId);
    if (lineIds) lineIds.push(id);
    else lineIdsByPurchase.set(purchaseId, [id]);
  }
  const allocations = lines.length
    ? await loadExpenseSpendingAllocations(
        db,
        lines.map(({ id }) => id),
      )
    : new Map<ExpenseId, ExpenseSpendingAllocationRow[]>();
  return { lineIdsByPurchase, allocations };
}

export async function loadPurchaseSpendingCategorySummaries(
  db: Database | DrizzleTransaction,
  ids: readonly PurchaseId[],
): Promise<Map<PurchaseId, SpendingCategorySummary>> {
  const { lineIdsByPurchase, allocations } = await loadPurchaseCategoryInputs(
    db,
    ids,
  );
  return new Map(
    ids.map((id) => [
      id,
      summarizeCategoryAllocations(
        (lineIdsByPurchase.get(id) ?? []).map(
          (lineId) => allocations.get(lineId) ?? [],
        ),
        true,
      ),
    ]),
  );
}

/** Purchase links identify context only: bank settlement amounts have no item/category attribution. */
export async function loadTransactionSpendingCategorySummaries(
  db: Database | DrizzleTransaction,
  ids: readonly FinancialTransactionId[],
): Promise<Map<FinancialTransactionId, SpendingCategorySummary>> {
  if (!ids.length) return new Map();
  const database = unwrapDb(db);
  const [transactions, links] = await Promise.all([
    database
      .select({
        id: financialTransaction.id,
        kind: financialTransaction.kind,
        status: financialTransaction.status,
        ledgerTransferId: financialTransaction.ledgerTransferId,
      })
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, [...ids]),
          notDeleted(financialTransaction),
        ),
      ),
    database
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: purchase.id,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        purchase,
        eq(purchase.id, financialTransactionAllocation.purchaseId),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [...ids]),
          notDeleted(financialTransactionAllocation),
          notDeleted(purchase),
        ),
      ),
  ]);
  const { lineIdsByPurchase, allocations } = await loadPurchaseCategoryInputs(
    db,
    [...new Set(links.map((link) => link.purchaseId))],
  );
  const purchasesByTransaction = new Map<
    (typeof links)[number]["transactionId"],
    Set<(typeof links)[number]["purchaseId"]>
  >();
  for (const { transactionId, purchaseId } of links) {
    const purchaseIds = purchasesByTransaction.get(transactionId);
    if (purchaseIds) purchaseIds.add(purchaseId);
    else purchasesByTransaction.set(transactionId, new Set([purchaseId]));
  }
  return new Map(
    transactions.map((transaction) => {
      if (
        transaction.status === "void" ||
        transaction.ledgerTransferId ||
        transaction.kind === "account_transfer" ||
        transaction.kind === "credit_card_payment"
      )
        return [transaction.id, emptySpendingCategorySummary(true)];
      const purchaseIds = purchasesByTransaction.get(transaction.id);
      const lineIds = [...(purchaseIds ?? [])].flatMap(
        (id) => lineIdsByPurchase.get(id) ?? [],
      );
      return [
        transaction.id,
        summarizeCategoryAllocations(
          lineIds.map((id) => allocations.get(id) ?? []),
          false,
        ),
      ];
    }),
  );
}
