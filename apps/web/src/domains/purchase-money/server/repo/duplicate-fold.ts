import type { ActorContext } from "@cubby/schemas/context";
import {
  duplicateFoldUndoResult,
  type DuplicateFoldUndoInput,
} from "@cubby/schemas/financial-booking";
import type { PurchaseId, PurchaseShortcode } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  dismissNeedsYouByDedupeKey,
  purchaseSettlementReviews,
} from "~/domains/needs-you/server/repo/needs-you";
import { undoShopCopyFold } from "~/domains/purchase/server/repo/shop-restatement";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouCandidates } from "~/server/db/tables/needs-you";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { decisionActor, DUPLICATE_FOLD_FIELD } from "./itemization-undo";
import { joinedCharge, joinReceipt, keptApart } from "./open-order-charge";
import {
  loadProtectedExpenseIds,
  reconcilePurchaseOrder,
  undoGroupedDuplicateSettlementReconcile,
} from "./reconcile-purchase-order";

/** The latest fold into this order that is not undone, for its Undo button. */
export async function readLiveDuplicateFold(
  db: Database,
  purchaseId: PurchaseShortcode,
): Promise<string | null> {
  const orderId = await resolveOrThrow(db, "purchase", purchaseId);
  // includes-deleted: grouped undo digest includes post-fold tombstoned itemization expenses,
  // while tombstones that already existed before the fold are already in the saved digest.
  const noOtherOrderExpenses = sql`NOT EXISTS (
    SELECT 1 FROM "Expense" x
    WHERE x."purchaseId" = ${orderId}
      AND x.id <> (${decisionCurrentState.value}->'donors'->0->>'expenseId')::uuid
      AND (${notDeleted("x")} OR x."createdAt" >= ${decisionCurrentState.at}))`;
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
        // Items that replaced a joined or folded charge leave nothing to take off.
        sql`(${decisionCurrentState.value}->>'joinedExpenseId' IS NULL OR (
          EXISTS (
            SELECT 1 FROM "Expense" e
            WHERE e.id = (${decisionCurrentState.value}->>'joinedExpenseId')::uuid
              AND e."lineBasis" = ${"allocation"} AND ${notDeleted("e")})
          AND NOT EXISTS (
            SELECT 1 FROM "DecisionCurrentState" d
            WHERE d.channel = ${"assignment"}
              AND d.subject = 'expense:' || (${decisionCurrentState.value}->>'joinedExpenseId')
              AND d.slot = ${"itemization"}
              AND d.kind <> ${"release"})))`,
        sql`(NOT (${decisionCurrentState.value} ? 'joinedLineBefore') OR (
          EXISTS (
            SELECT 1 FROM "Expense" e
            WHERE e.id = (${decisionCurrentState.value}->'donors'->0->>'expenseId')::uuid
              AND e."lineBasis" = ${"allocation"} AND ${notDeleted("e")})
          AND ${noOtherOrderExpenses}))`,
      ),
    )
    .orderBy(desc(decisionCurrentState.at))
    .limit(1);
  return fold?.reconcileId ?? null;
}

/**
 * Take a charge that joined an open order off it: the order is empty again and
 * the charge unbooked. The pair is distinct from now on, so no later pass joins
 * them. Null when this receipt is no join.
 */
async function removeJoinedCharge(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  reconcileId: string,
) {
  const q = repositoryQueries(tx);
  const subject = `purchase:${purchaseId}`;
  const slot = `${DUPLICATE_FOLD_FIELD}:${reconcileId}`;
  const [latest] = await q
    .select()
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, subject),
        eq(decisionCurrentState.slot, slot),
      ),
    );
  const receipt = joinReceipt.safeParse(latest?.value).data;
  if (!latest || !receipt) return null;
  const transactionId = receipt.joinedTransactionId;
  if (latest.kind !== "set") return { transactionId, replayed: true };
  const joined = await joinedCharge(tx, purchaseId);
  const edited = await loadProtectedExpenseIds(tx, [receipt.joinedExpenseId]);
  if (
    !joined ||
    edited.size ||
    joined.joinedExpenseId !== receipt.joinedExpenseId ||
    joined.joinedTransactionId !== transactionId
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "This charge cannot come off its order because the order or its spending changed afterward.",
    );
  await deleteExpensesWithPurchaseEffects(tx, [joined.shortcode], actor);
  await commitSettlementAllocations(tx, [{ transactionId, next: [] }], actor);
  await q.insert(decision).values([
    { ...decisionActor(actor), ...keptApart(transactionId, purchaseId) },
    {
      ...decisionActor(actor),
      channel: "assignment",
      kind: "none",
      subject,
      slot,
      field: DUPLICATE_FOLD_FIELD,
      value: latest.value,
    },
  ]);
  return { transactionId, replayed: false };
}

/** The caller holds the money lock and has already allocated the chosen purchase. */
export async function reconcileSiblingSettlementReviews(
  tx: Database,
  actor: ActorContext,
  settledPurchaseId: PurchaseId,
): Promise<void> {
  const siblings = await purchaseSettlementReviews(tx, settledPurchaseId);
  for (const sibling of siblings) {
    const offered = needsYouCandidates(sibling.metadata)
      .filter((c) => c.entity === "purchase" && c.id !== settledPurchaseId)
      .map((c) => c.id);
    const result = await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: sibling.transactionId },
      { actor, settlementReview: { allocateCandidateIds: offered } },
    );
    if (
      offered.length ||
      result.kind !== "noop" ||
      result.reason !== "settlement_no_match"
    )
      continue;
    // An open order takes one charge, so this one is another purchase.
    if (await joinedCharge(tx, settledPurchaseId))
      await reconcilePurchaseOrder(
        tx,
        { kind: "transaction", transactionId: sibling.transactionId },
        { actor },
      );
    // Every offered target is now taken. Never book a new lump from this refresh.
    else
      await dismissNeedsYouByDedupeKey(
        tx,
        `settlement:purchase:${sibling.transactionId}`,
      );
  }
}

export async function undoDuplicateFold(
  db: Database,
  { purchaseId, reconcileId }: DuplicateFoldUndoInput,
  actor: ActorContext,
) {
  const orderPurchaseId = await resolveOrThrow(db, "purchase", purchaseId);
  const separated = await withMoneyLock(db, async (tx) => {
    const charge = await removeJoinedCharge(
      tx,
      actor,
      orderPurchaseId,
      reconcileId,
    );
    if (!charge) return null;
    // Its spending stays in the books: the charge now books by itself, or asks.
    const { transactionId, replayed } = charge;
    const booked = await reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId },
      { actor },
    );
    const own = "purchaseShortcode" in booked && booked.purchaseShortcode;
    return { restoredBankPurchaseIds: own ? [own] : [], replayed };
  });
  const undone =
    separated ??
    (await undoShopCopyFold(db, actor, {
      orderPurchaseId,
      reconcileId,
    })) ??
    (await undoGroupedDuplicateSettlementReconcile(db, actor, {
      orderPurchaseId,
      reconcileId,
    }));
  return duplicateFoldUndoResult.parse({
    purchaseId,
    restoredPurchaseIds: undone.restoredBankPurchaseIds,
    replayed: undone.replayed,
  });
}
