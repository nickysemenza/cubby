import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import {
  acceptedOrders,
  acceptedOrdersBoundTo,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { ReconcilePurchaseOrderResult } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

type Order = typeof sourceOrderObservation.$inferSelect;

// Capture both sides before changing redirects. The raw observation still
// names the Purchase on which it first arrived.
export async function readFoldSources(
  db: Database,
  ids: PurchaseId[],
  additional?: string,
) {
  const q = repositoryQueries(db);
  const rows = await q
    .select()
    .from(acceptedOrdersBoundTo((id) => inArray(id, ids)));
  const sources = new Map(rows.map((row) => [row.id, row]));
  if (additional && !sources.has(additional)) {
    const [requested] = await q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, additional));
    if (!requested || requested.purchaseId !== null)
      throw createAppError(
        "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
        "The review no longer owns this order observation.",
      );
    sources.set(requested.id, requested);
  }
  return [...sources.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The one Purchase holding every line, payment and accepted document of a
 * merge, all of it final, or null when the other side holds bookings too or
 * any booking is planned or cancelled. Read before the fold moves anything.
 */
export async function oneSideHoldsAllBookings(
  db: Database,
  ids: PurchaseId[],
  sources: readonly Pick<Order, "purchaseId" | "extraction">[],
): Promise<PurchaseId | null> {
  if (!sources.length) return null;
  const q = repositoryQueries(db);
  const [orders, lines, allocations] = await Promise.all([
    q
      .select({ disposition: purchase.lifecycleDisposition })
      .from(purchase)
      .where(inArray(purchase.id, ids)),
    q
      .selectDistinct({
        purchaseId: expense.purchaseId,
        future: expense.future,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, ids), notDeleted(expense))),
    q
      .selectDistinct({ purchaseId: financialTransactionAllocation.purchaseId })
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);
  const holders = new Set(
    [...lines, ...allocations, ...sources].map((row) => row.purchaseId),
  );
  const [holder] = holders;
  return holders.size === 1 &&
    holder &&
    lines.length > 0 &&
    !lines.some((line) => line.future) &&
    !orders.some((order) => order.disposition === "cancelled") &&
    !sources.some(
      (source) => source.extraction.candidate?.sourceEvent === "cancelled",
    )
    ? holder
    : null;
}

// A decision conflict can appear as a waiting outcome. Check the original
// result so a pending question cannot make a destructive merge succeed.
export function foldResultRefusal(
  result: ReconcilePurchaseOrderResult,
  survivorId: PurchaseId,
): string | null {
  // A document that no longer finds its own Purchase books a second one.
  if (
    "purchaseId" in result &&
    result.purchaseId &&
    result.purchaseId !== survivorId
  )
    return "other_purchase";
  if (result.kind === "conflict" || result.kind === "conservation_mismatch")
    return `${result.kind}:${result.reason}`;
  return result.kind === "ambiguous" ? "ambiguous" : null;
}

export function assertFoldResult(
  result: ReconcilePurchaseOrderResult,
  survivorId: PurchaseId,
) {
  const reason = foldResultRefusal(result, survivorId);
  if (!reason) return;
  throw createAppError(
    "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
    reason === "other_purchase"
      ? "An accepted document settled on another Purchase. Review its vendor and order number before merging."
      : "Duplicate source ownership did not reconcile. Review the accepted documents and their line assignments.",
  );
}

export async function verifyFoldBindings(
  db: Database,
  sources: readonly Pick<Order, "id">[],
  survivorId: PurchaseId,
) {
  if (!sources.length) return;
  const current = await repositoryQueries(db)
    .select({ id: acceptedOrders.id, purchaseId: acceptedOrders.purchaseId })
    .from(acceptedOrders)
    .where(
      inArray(
        acceptedOrders.id,
        sources.map((row) => row.id),
      ),
    );
  const bound = new Set(
    current.filter((row) => row.purchaseId === survivorId).map((row) => row.id),
  );
  if (
    sources.some((row) => !bound.has(row.id)) ||
    current.some((row) => row.purchaseId !== survivorId)
  )
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Source convergence did not retain every accepted capture.",
    );
}
