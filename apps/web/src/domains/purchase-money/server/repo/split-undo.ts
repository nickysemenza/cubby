import type { ActorContext } from "@cubby/schemas/context";
import type { ExpenseSplitUndoInput } from "@cubby/schemas/financial-booking";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { validateLiveInheritedPolicies } from "~/domains/expense/server/repo/inheritance-validation";
import { syncChangedEffectivePrices } from "~/domains/product/server/repo/price-sync";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import {
  readSplitEvidence,
  splitReceipt,
} from "~/domains/purchase/server/repo/purchase-split-receipt";
import type { Database } from "~/server/db";
import { unwrapDb, withTransactionOn } from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  entityIdentity,
  expense,
  expenseAttribution,
  outing,
  product,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { restoreFoldedPurchases } from "./reconcile-purchase-order";

const refuse = (message: string) =>
  createAppError("RECORD_WORK_STALE", message);

/**
 * The parts may not have used what the original names, so its project, outing,
 * category or a party could be gone, or the Purchase default it relied on.
 */
async function assertRestorable(
  tx: Database,
  original: typeof expense.$inferSelect,
): Promise<void> {
  const q = unwrapDb(tx);
  const shares = await q
    .select({ partyId: expenseAttribution.ledgerPartyId })
    .from(expenseAttribution)
    .where(
      and(
        eq(expenseAttribution.expenseId, original.id),
        notDeleted(expenseAttribution),
      ),
    );
  const named = uniq(
    [
      original.projectId,
      original.productId,
      original.outingId,
      original.spendingCategoryId,
      ...shares.map((share) => share.partyId),
    ].filter((id) => id !== null),
  );
  if (named.length > 0) {
    const live = await q
      .select({ id: entityIdentity.id })
      .from(entityIdentity)
      .where(
        and(
          inArray(entityIdentity.id, named),
          isNull(entityIdentity.deletedAt),
        ),
      );
    if (live.length !== named.length)
      throw refuse(
        "This split cannot be undone because a record the original expense names was deleted or merged afterward.",
      );
  }
  await validateLiveInheritedPolicies(tx, {
    kind: "purchase",
    ids: [original.purchaseId!],
  });
}

/**
 * Put back the Expense one split replaced and remove its parts. The Purchase's
 * total and bank allocations are the same on both sides, so neither is
 * written. Refuses once any part was edited or something refers to it.
 */
export async function undoExpenseSplit(
  db: Database,
  { expenseId, splitId }: ExpenseSplitUndoInput,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (tx) => {
    const q = unwrapDb(tx);
    // The original is deleted, so the live-only shortcode resolver misses it.
    const [original] = await q
      .select()
      .from(expense)
      .where(eq(expense.shortcode, expenseId))
      .limit(1);
    if (!original?.purchaseId)
      throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
    const purchaseId = original.purchaseId;
    const [entry] = await q
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, purchaseId),
          sql`(${auditLog.changes}->'expenseSplit'->'to'->>'splitId' = ${splitId}
            OR ${auditLog.changes}->'undoExpenseSplit'->'to'->>'splitId' = ${splitId})`,
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    const undone = splitReceipt.safeParse(entry?.changes?.undoExpenseSplit?.to);
    const receipt = undone.success
      ? undone
      : splitReceipt.safeParse(entry?.changes?.expenseSplit?.to);
    if (!receipt.success || receipt.data.originalId !== original.id)
      throw refuse("This expense has no such split to undo.");
    const partIds = receipt.data.partIds.map((id) =>
      parseEntityId("expense", id),
    );
    const evidence = await readSplitEvidence(tx, {
      originalId: original.id,
      partIds,
    });
    const result = {
      expenseId: parseShortcodeFor("expense", original.shortcode),
      removedPartIds: evidence.parts.map((part) =>
        parseShortcodeFor("expense", part.shortcode),
      ),
    };
    if (undone.success)
      return { ...result, replayed: true, priceAffectedProductIds: [] };
    if (evidence.touched || evidence.digest !== receipt.data.evidence)
      throw refuse(
        "This split cannot be undone because one of its parts changed afterward.",
      );

    const lines = [original, ...evidence.parts];
    const productIds = uniq(
      lines
        .map((line) => line.productId)
        .filter((id): id is ProductId => id !== null),
    );
    const pricesBefore = await loadEffectiveProductPricesById(tx, productIds);
    await deleteExpensesWithPurchaseEffects(tx, result.removedPartIds, actor);
    await restoreFoldedPurchases(tx, {
      purchaseIds: [],
      redirects: [],
      expenseIds: [original.id],
      now: new Date(),
    });
    if (receipt.data.attributionIds.length > 0)
      await q
        .update(expenseAttribution)
        .set({ deletedAt: null })
        .where(
          and(
            eq(expenseAttribution.expenseId, original.id),
            inArray(
              sql`${expenseAttribution.id}::text`,
              receipt.data.attributionIds,
            ),
          ),
        );
    await assertRestorable(tx, original);
    await touchUpdatedAt(tx, product, productIds);
    await touchUpdatedAt(tx, purchase, [purchaseId]);
    if (original.outingId)
      await touchUpdatedAt(tx, outing, [original.outingId]);
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: purchaseId,
      action: "update",
      changes: { undoExpenseSplit: { from: null, to: receipt.data } },
    });
    return {
      ...result,
      replayed: false,
      priceAffectedProductIds: await withTransactionOn(tx, (open) =>
        syncChangedEffectivePrices(open, pricesBefore),
      ),
    };
  });
}
