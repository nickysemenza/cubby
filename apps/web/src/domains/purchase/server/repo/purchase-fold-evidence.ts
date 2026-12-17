import type { PurchaseId } from "@cubby/schemas/identifiers";
import { eq, inArray } from "drizzle-orm";

import {
  acceptedOrders,
  acceptedOrdersBoundTo,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { ReconcilePurchaseOrderResult } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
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

// A decision conflict can appear as a waiting outcome. Check the original
// result so a pending question cannot make a destructive merge succeed.
export function assertFoldResult(result: ReconcilePurchaseOrderResult) {
  if (
    result.kind === "conflict" ||
    result.kind === "conservation_mismatch" ||
    result.kind === "ambiguous"
  )
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Duplicate source ownership did not reconcile. Review the accepted documents and their line assignments.",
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
