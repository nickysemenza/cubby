import type { ActorContext } from "@cubby/schemas/context";
import {
  duplicateFoldUndoResult,
  type DuplicateFoldUndoInput,
} from "@cubby/schemas/financial-booking";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { decisionCurrentState } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  DUPLICATE_FOLD_FIELD,
  undoGroupedDuplicateSettlementReconcile,
} from "./reconcile-purchase-order";

/** The latest fold into this order that is not undone, for its Undo button. */
export async function readLiveDuplicateFold(
  db: Database,
  purchaseId: PurchaseShortcode,
): Promise<string | null> {
  const orderId = await resolveOrThrow(db, "purchase", purchaseId);
  const [fold] = await getDb(db)
    .select({
      reconcileId: sql<string>`${decisionCurrentState.value}->>'reconcileId'`,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `purchase:${orderId}`),
        eq(decisionCurrentState.field, DUPLICATE_FOLD_FIELD),
        eq(decisionCurrentState.kind, "set"),
      ),
    )
    .orderBy(desc(decisionCurrentState.at))
    .limit(1);
  return fold?.reconcileId ?? null;
}

export async function undoDuplicateFold(
  db: Database,
  { purchaseId, reconcileId }: DuplicateFoldUndoInput,
  actor: ActorContext,
) {
  const undone = await undoGroupedDuplicateSettlementReconcile(db, actor, {
    orderPurchaseId: await resolveOrThrow(db, "purchase", purchaseId),
    reconcileId,
  });
  return duplicateFoldUndoResult.parse({
    purchaseId,
    restoredPurchaseIds: undone.restoredBankPurchaseIds,
    replayed: undone.replayed,
  });
}
