import type { ActorContext } from "@cubby/schemas/context";
import type { ExpenseId, PurchaseId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  dataExceptionRecord,
  expense,
  expenseAttribution,
  importSourceProduct,
  inventoryEntry,
  ledgerSourceClaim,
  shipmentItem,
} from "~/server/db/schema";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

/** What one split wrote, kept in the Purchase's audit log for its undo. */
export const splitReceipt = z.object({
  originalId: z.uuid(),
  partIds: z.array(z.uuid()).min(2),
  /** The original's own party shares, which the split retired. */
  attributionIds: z.array(z.uuid()),
  evidence: z.hash("sha256"),
});
export type SplitReceipt = z.output<typeof splitReceipt>;

/**
 * Everything a split's undo depends on: the original, its parts and their
 * party shares. `touched` is true once anything else refers to a part or a
 * part has been edited, even when the edit was reverted.
 */
export async function readSplitEvidence(
  db: Database | DrizzleTransaction,
  { originalId, partIds }: { originalId: ExpenseId; partIds: ExpenseId[] },
) {
  const q = unwrapDb(db);
  const ids = [originalId, ...partIds];
  const lines = await q
    .select()
    .from(expense)
    .where(inArray(expense.id, ids))
    .orderBy(asc(expense.id));
  const shares = await q
    .select()
    .from(expenseAttribution)
    .where(inArray(expenseAttribution.expenseId, ids))
    .orderBy(asc(expenseAttribution.id));
  const references = await Promise.all([
    q
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          inArray(auditLog.entityId, partIds),
          ne(auditLog.action, "create"),
        ),
      )
      .limit(1),
    q
      .select({ id: ledgerSourceClaim.id })
      .from(ledgerSourceClaim)
      .where(
        and(
          inArray(ledgerSourceClaim.expenseId, partIds),
          notDeleted(ledgerSourceClaim),
        ),
      )
      .limit(1),
    q
      .select({ id: expense.id })
      .from(expense)
      .where(and(inArray(expense.offsetsExpenseId, ids), notDeleted(expense)))
      .limit(1),
    q
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          inArray(inventoryEntry.sourceExpenseId, partIds),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(1),
    q
      .select({ id: shipmentItem.id })
      .from(shipmentItem)
      .where(inArray(shipmentItem.expenseId, partIds))
      .limit(1),
    q
      .select({ id: importSourceProduct.expenseId })
      .from(importSourceProduct)
      .where(inArray(importSourceProduct.expenseId, partIds))
      .limit(1),
    q
      .select({ id: dataExceptionRecord.entityId })
      .from(dataExceptionRecord)
      .where(inArray(dataExceptionRecord.entityId, partIds))
      .limit(1),
  ]);
  const stable = <T extends { updatedAt: Date }>({
    updatedAt: _touched,
    ...row
  }: T) => row;
  return {
    original: lines.find((line) => line.id === originalId),
    parts: lines.filter((line) => line.id !== originalId),
    touched: references.some((rows) => rows.length > 0),
    digest: await sha256CanonicalJson(
      jsonSnapshot.parse({
        lines: lines.map(stable),
        shares: shares.map(stable),
      }),
    ),
  };
}

/** Record a finished split so `undoExpenseSplit` can reverse it. */
export async function recordSplitReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  split: {
    purchaseId: PurchaseId;
    originalId: ExpenseId;
    partIds: ExpenseId[];
    attributionIds: string[];
  },
): Promise<void> {
  const { purchaseId, ...receipt } = split;
  const { digest } = await readSplitEvidence(tx, receipt);
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: purchaseId,
    action: "update",
    changes: {
      expenseSplit: {
        from: null,
        to: { ...receipt, evidence: digest } satisfies SplitReceipt,
      },
    },
  });
}
