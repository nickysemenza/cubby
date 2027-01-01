import type { ActorContext } from "@cubby/schemas/context";
import {
  duplicateFoldUndoResult,
  type DuplicateFoldUndoInput,
} from "@cubby/schemas/financial-booking";
import {
  parseEntityId,
  type PurchaseId,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  dismissNeedsYouByDedupeKey,
  purchaseSettlementReviews,
} from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { needsYouCandidates } from "~/server/db/tables/needs-you";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  groupedReconcileUndoReceiptSchema,
  readCurrentGroupedFold,
} from "./grouped-separation";
import { decisionActor, DUPLICATE_FOLD_FIELD } from "./itemization-undo";
import { readLiveChargeWithAccount } from "./live-charge-account";
import { joinedCharge, joinReceipt, keptApart } from "./open-order-charge";
import {
  bookSeparatedCharge,
  loadProtectedExpenseIds,
  reconcilePurchaseOrder,
  undoGroupedDuplicateSettlementReconcile,
} from "./reconcile-purchase-order";

/** Read a live fold into this order. Discovery can require an unambiguous receipt. */
export async function readLiveDuplicateFold(
  db: Database,
  purchaseId: PurchaseShortcode,
  { requireUnique = false }: { requireUnique?: boolean } = {},
): Promise<string | null> {
  const orderId = await resolveOrThrow(db, "purchase", purchaseId);
  // includes-deleted: grouped undo digest includes post-fold tombstoned itemization expenses,
  // while tombstones that already existed before the fold are already in the saved digest.
  const noOtherOrderExpenses = sql`NOT EXISTS (
    SELECT 1 FROM "Expense" x
    WHERE x."purchaseId" = ${orderId}
      AND x.id <> (${decisionCurrentState.value}->'donors'->0->>'expenseId')::uuid
      AND (${notDeleted("x")} OR x."createdAt" >= ${decisionCurrentState.at}))`;
  const [fold, another] = await getDb(db)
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
    .limit(requireUnique ? 2 : 1);
  if (another)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This Purchase has multiple live charge fold receipts. Identify the intended receipt before previewing separation.",
    );
  return fold?.reconcileId ?? null;
}

const joinedFoldReceipt = joinReceipt.extend({
  reconcileId: z.unknown().optional(),
});

const closedJoinReceipt = joinReceipt.extend({
  restoredPurchaseIds:
    duplicateFoldUndoResult.shape.restoredPurchaseIds.default([]),
});

const mismatchedJoinReceipt = () =>
  createAppError(
    "RECORD_WORK_STALE",
    "This joined charge receipt does not match the selected fold.",
  );

function parseJoinedFoldReceipt(value: unknown, reconcileId: string) {
  const receipt = joinedFoldReceipt.safeParse(value).data;
  if (receipt && receipt.reconcileId !== reconcileId)
    throw mismatchedJoinReceipt();
  return receipt;
}

async function readJoinedChargeReceipt(
  tx: Database,
  purchaseId: PurchaseId,
  reconcileId: string,
) {
  // Detect a joined receipt written into this slot with the wrong field so the
  // writer refuses it before trying the grouped inverse.
  const [latest] = await repositoryQueries(tx)
    .select()
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `purchase:${purchaseId}`),
        eq(decisionCurrentState.slot, `${DUPLICATE_FOLD_FIELD}:${reconcileId}`),
      ),
    );
  const receipt = parseJoinedFoldReceipt(latest?.value, reconcileId);
  if (!latest || !receipt) return null;
  if (latest.field !== DUPLICATE_FOLD_FIELD) throw mismatchedJoinReceipt();
  return { latest, receipt };
}

const closedJoinError = () =>
  createAppError(
    "RECORD_WORK_STALE",
    "This charge separation was already closed.",
  );

/** Scope a separation to the live fold receipt under the money lock. */
export async function prepareDuplicateFoldSeparation(
  tx: Database,
  orderId: PurchaseId,
  {
    purchaseId,
    reconcileId,
  }: Pick<DuplicateFoldUndoInput, "purchaseId" | "reconcileId">,
) {
  const current = await readCurrentGroupedFold(tx, orderId, reconcileId);
  const mismatched = () =>
    createAppError(
      "RECORD_WORK_STALE",
      "This charge fold receipt does not match the selected purchase.",
    );
  if (!current) throw mismatched();
  if (current.kind !== "set") throw closedJoinError();

  const joined = parseJoinedFoldReceipt(current.value, reconcileId);
  if (!joined) {
    const receipt = groupedReconcileUndoReceiptSchema.safeParse(
      current.value,
    ).data;
    if (
      !receipt ||
      receipt.reconcileId !== reconcileId ||
      receipt.orderPurchaseId !== orderId ||
      parseShortcode(receipt.orderShortcode)?.shortcode !== purchaseId
    )
      throw mismatched();
    return {
      donorPurchaseIds: receipt.donors.map(({ lumpId }) =>
        parseEntityId("purchase", lumpId),
      ),
      revision: {
        decisionId: current.id,
        kind: current.kind,
        value: current.value,
      },
    };
  }

  // A joined charge has no donor. Its standalone booking depends on the
  // current source, account and booking decisions.
  const q = repositoryQueries(tx);
  const transactionId = joined.joinedTransactionId;
  const [source, decisions] = await Promise.all([
    readLiveChargeWithAccount(tx, transactionId),
    q
      .select({ id: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          inArray(decisionCurrentState.subject, [
            `financialTransaction:${transactionId}`,
            `purchaseEvent:${transactionId}`,
          ]),
          inArray(decisionCurrentState.channel, ["assignment", "identity"]),
        ),
      )
      .orderBy(decisionCurrentState.decisionId),
  ]);
  return {
    donorPurchaseIds: [],
    revision: { receiptId: current.id, source, decisions },
  };
}

/** Take a joined charge off its order and book it as a standalone Purchase. */
async function removeJoinedCharge(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  reconcileId: string,
) {
  const join = await readJoinedChargeReceipt(tx, purchaseId, reconcileId);
  if (!join) return null;
  const { latest, receipt } = join;
  if (latest.kind === "none") {
    // Older closing decisions did not record a result. Later allocations cannot
    // establish which Purchase the separation originally returned.
    const { restoredPurchaseIds } = closedJoinReceipt.parse(latest.value);
    return { restoredBankPurchaseIds: restoredPurchaseIds, replayed: true };
  }
  if (latest.kind !== "set") throw closedJoinError();

  const transactionId = receipt.joinedTransactionId;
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
  await commitSettlementAllocations(tx, [{ transactionId, next: [] }], actor, {
    assertBefore: (allocations) => {
      const current = allocations.get(transactionId);
      if (current?.length !== 1 || current[0]?.purchaseId !== purchaseId)
        throw createAppError(
          "RECORD_WORK_STALE",
          "This charge cannot be separated because its allocations changed afterward.",
        );
    },
  });
  const q = repositoryQueries(tx);
  await q.insert(decision).values({
    ...decisionActor(actor),
    ...keptApart(transactionId, purchaseId),
  });
  const standalone = await bookSeparatedCharge(tx, transactionId, actor);
  await q.insert(decision).values({
    ...decisionActor(actor),
    channel: "assignment",
    kind: "none",
    subject: latest.subject,
    slot: latest.slot,
    field: DUPLICATE_FOLD_FIELD,
    value: { ...receipt, reconcileId, restoredPurchaseIds: [standalone] },
  });
  return { restoredBankPurchaseIds: [standalone], replayed: false };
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
  const separated = await withMoneyLock(db, (tx) =>
    removeJoinedCharge(tx, actor, orderPurchaseId, reconcileId),
  );
  const undone =
    separated ??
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
