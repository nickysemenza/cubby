import type { ActorContext } from "@cubby/schemas/context";
import type {
  ExpenseId,
  InventoryId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  expenseAttribution,
  inventoryEntry,
} from "~/server/db/schema";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

export type ConvergedPhysicalCopyLink = {
  inventoryId: InventoryId;
  productId: ProductId;
  expenseId: ExpenseId;
  purchaseId: PurchaseId | null;
};

/**
 * Idempotently links durable per-copy acquisition (`InventoryEntry.sourceExpenseId`
 * and `InventoryEntry.sourcePurchaseId`) when a Product has exactly ONE unlinked
 * physical stock entry and exactly ONE unclaimed positive principal acquisition
 * Expense whose ownership/beneficiary evidence does not conflict.
 *
 * Safety invariants:
 * - Never creates or modifies `InventoryEntry.amountValue` (zero double-counting).
 * - Never mutates settled money (`Expense`, `Purchase`, `FinancialTransaction`).
 * - Compares pack counts only and abstains when receipt or stock is measured.
 * - Abstains whenever multiple unlinked copies or multiple unclaimed expenses exist,
 *   or when an explicit inventory owner disagrees with explicit Expense beneficiaries.
 */
export async function convergePhysicalCopyAcquisitionLinks(
  db: Database | DrizzleTransaction,
  productIds: readonly ProductId[],
  actor: ActorContext,
): Promise<{
  linkedCount: number;
  links: ConvergedPhysicalCopyLink[];
}> {
  const uniqueProductIds = [...new Set(productIds)];
  if (uniqueProductIds.length === 0) return { linkedCount: 0, links: [] };

  const client = unwrapDb(db);
  const [entries, expenses] = await Promise.all([
    client
      .select({
        id: inventoryEntry.id,
        productId: inventoryEntry.productId,
        placement: inventoryEntry.placement,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
        sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      })
      .from(inventoryEntry)
      .where(
        and(
          inArray(inventoryEntry.productId, uniqueProductIds),
          notDeleted(inventoryEntry),
        ),
      ),
    client
      .select({
        id: expense.id,
        productId: expense.productId,
        purchaseId: expense.purchaseId,
        cost: expense.cost,
        packCount: expensePackCount(),
        quantityKnown: sql<boolean>`${expense.productQuantity} IS NOT NULL`,
      })
      .from(expense)
      .where(
        and(
          inArray(expense.productId, uniqueProductIds),
          eq(expense.lineKind, "principal"),
          eq(expense.future, false),
          notDeleted(expense),
          sql`(${expense.cost} IS NULL OR ${expense.cost} >= 0)`,
          sql`(${expense.productQuantity} IS NULL OR ${expense.productQuantity} > 0)`,
        ),
      ),
  ]);

  const entriesByProduct = new Map<ProductId, typeof entries>();
  for (const row of entries) {
    const bucket = entriesByProduct.get(row.productId) ?? [];
    bucket.push(row);
    entriesByProduct.set(row.productId, bucket);
  }

  const expensesByProduct = new Map<ProductId, typeof expenses>();
  for (const row of expenses) {
    if (!row.productId) continue;
    const bucket = expensesByProduct.get(row.productId) ?? [];
    bucket.push(row);
    expensesByProduct.set(row.productId, bucket);
  }

  // Pre-collect candidate expense IDs that need beneficiary compatibility checks.
  const candidatePairs: Array<{
    entry: (typeof entries)[number];
    expense: (typeof expenses)[number];
  }> = [];

  for (const productId of uniqueProductIds) {
    const productEntries = entriesByProduct.get(productId) ?? [];
    const productExpenses = expensesByProduct.get(productId) ?? [];
    if (productEntries.length === 0 || productExpenses.length === 0) continue;

    const claimedExpenseIds = new Set(
      productEntries
        .map((row) => row.sourceExpenseId)
        .filter((id): id is ExpenseId => id !== null),
    );
    const unlinkedEntries = productEntries.filter(
      (row) => row.placement === "stock" && row.sourceExpenseId === null,
    );
    const unclaimedExpenses = productExpenses.filter(
      (row) => !claimedExpenseIds.has(row.id),
    );

    if (unlinkedEntries.length !== 1 || unclaimedExpenses.length !== 1)
      continue;

    const [entry] = unlinkedEntries;
    const [targetExpense] = unclaimedExpenses;
    if (!entry || entry.amountUnit !== "each" || !targetExpense) continue;

    if (targetExpense.packCount === null && targetExpense.quantityKnown)
      continue;
    const acquiredQty = targetExpense.packCount ?? 1;
    if (entry.amountValue <= 0 || entry.amountValue > acquiredQty) continue;

    candidatePairs.push({ entry, expense: targetExpense });
  }

  if (candidatePairs.length === 0) return { linkedCount: 0, links: [] };

  const beneficiaryRows = await client
    .select({
      expenseId: expenseAttribution.expenseId,
      ledgerPartyId: expenseAttribution.ledgerPartyId,
    })
    .from(expenseAttribution)
    .where(
      and(
        inArray(
          expenseAttribution.expenseId,
          candidatePairs.map((pair) => pair.expense.id),
        ),
        eq(expenseAttribution.role, "beneficiary"),
        notDeleted(expenseAttribution),
      ),
    );

  const beneficiariesByExpense = new Map<ExpenseId, Set<string>>();
  for (const row of beneficiaryRows) {
    if (!row.ledgerPartyId) continue;
    const set = beneficiariesByExpense.get(row.expenseId) ?? new Set<string>();
    set.add(row.ledgerPartyId);
    beneficiariesByExpense.set(row.expenseId, set);
  }

  const links: ConvergedPhysicalCopyLink[] = [];
  for (const { entry, expense: targetExpense } of candidatePairs) {
    const beneficiaries = beneficiariesByExpense.get(targetExpense.id);
    if (
      entry.ownershipMode === "explicit" &&
      entry.ownerLedgerPartyId !== null &&
      beneficiaries &&
      beneficiaries.size > 0 &&
      !beneficiaries.has(entry.ownerLedgerPartyId)
    ) {
      // Explicit inventory owner contradicts explicit Expense beneficiary; abstain safely.
      continue;
    }

    // Never overwrite a conflicting member-set sourcePurchaseId or clear a
    // non-null sourcePurchaseId with null; bail out safely on conflict.
    if (
      entry.sourcePurchaseId !== null &&
      entry.sourcePurchaseId !== targetExpense.purchaseId
    ) {
      continue;
    }

    const nextSourcePurchaseId =
      entry.sourcePurchaseId ?? targetExpense.purchaseId;
    const sourcePurchaseChanged =
      nextSourcePurchaseId !== entry.sourcePurchaseId;

    const updated = await client
      .update(inventoryEntry)
      .set({
        sourceExpenseId: targetExpense.id,
        ...(sourcePurchaseChanged
          ? { sourcePurchaseId: nextSourcePurchaseId }
          : {}),
      })
      .where(
        and(
          eq(inventoryEntry.id, entry.id),
          isNull(inventoryEntry.sourceExpenseId),
          targetExpense.purchaseId !== null
            ? or(
                isNull(inventoryEntry.sourcePurchaseId),
                eq(inventoryEntry.sourcePurchaseId, targetExpense.purchaseId),
              )
            : isNull(inventoryEntry.sourcePurchaseId),
          notDeleted(inventoryEntry),
        ),
      )
      .returning({ id: inventoryEntry.id });

    if (updated.length === 0) continue;

    await logAuditEntry(db, actor, {
      entityKind: "inventory",
      entityId: entry.id,
      action: "update",
      changes: {
        sourceExpenseId: { from: null, to: targetExpense.id },
        ...(sourcePurchaseChanged
          ? {
              sourcePurchaseId: {
                from: entry.sourcePurchaseId,
                to: nextSourcePurchaseId,
              },
            }
          : {}),
      },
    });

    links.push({
      inventoryId: entry.id,
      productId: entry.productId,
      expenseId: targetExpense.id,
      purchaseId: nextSourcePurchaseId,
    });
  }

  return { linkedCount: links.length, links };
}

/**
 * Convenience helper for purchase-side commits: collects every live Product
 * bound on the given Purchase IDs and converges durable physical-copy links.
 */
export async function convergePhysicalCopyLinksForPurchases(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
  actor: ActorContext,
): Promise<{
  linkedCount: number;
  links: ConvergedPhysicalCopyLink[];
}> {
  const uniquePurchaseIds = [...new Set(purchaseIds)];
  if (uniquePurchaseIds.length === 0) return { linkedCount: 0, links: [] };
  const rows = await unwrapDb(db)
    .select({ productId: expense.productId })
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, uniquePurchaseIds),
        eq(expense.lineKind, "principal"),
        notDeleted(expense),
      ),
    );
  const productIds = rows
    .map((row) => row.productId)
    .filter((id): id is ProductId => id !== null);
  return convergePhysicalCopyAcquisitionLinks(db, productIds, actor);
}
