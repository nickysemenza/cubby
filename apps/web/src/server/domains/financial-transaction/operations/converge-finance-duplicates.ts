import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { financialTransactionAllocation } from "~/server/db/tables/finance";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
import {
  findDuplicatePurchaseCandidates,
  findTwinTransactionConvergenceActions,
  identityPairKey,
  type PurchaseConvergenceAction,
  type PurchaseDuplicateQuestion,
  type TwinConvergenceAction,
} from "~/server/domains/financial-transaction/policy/finance-duplicate-convergence";
import {
  dismissStaleDuplicatePurchaseQuestions,
  loadDistinctFinancePairs,
  loadDuplicatePurchaseCandidates,
  loadTwinTransactionCandidates,
} from "~/server/domains/financial-transaction/repo/finance-duplicate-convergence";
import { mergeTwinFinancialTransactions } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import {
  existingNeedsYouDedupeKeys,
  upsertNeedsYouQuestion,
  type UpsertNeedsYouQuestionInput,
} from "~/server/domains/needs-you/repo/needs-you";
import {
  isReplaceableBankLumpPurchase,
  loadMemberEditedExpenseIds,
  preparePurchasePairMerge,
  reconcilePurchaseOrder,
} from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { mergePurchases } from "~/server/domains/purchase/repo/purchase";

const TWIN_CLUSTER = "financeTwinDuplicate";
const PURCHASE_CLUSTER = "purchaseDuplicate";

type TwinQuestion = Extract<TwinConvergenceAction, { kind: "open_question" }>;
type PurchaseAutoMerge = Extract<
  PurchaseConvergenceAction,
  { kind: "auto_merge" }
>;

const sameAction = (
  entity: string,
  secondary: { id: string; shortcode: string },
): NeedsYouQuestionAction => ({
  id: "same",
  label: "Same, merge them",
  kind: "merge_same",
  payload: {
    secondaryEntity: entity,
    secondaryId: secondary.id,
    secondaryShortcode: secondary.shortcode,
  },
});

const distinctAction = (label: string): NeedsYouQuestionAction => ({
  id: "distinct",
  label,
  kind: "keep_distinct",
  payload: {},
});

/**
 * A twin card names the keeper first, so `merge_same` folds the copy into it.
 * `mergeTwinFinancialTransactions` refuses a pair whose sides both hold
 * allocations, so such a card offers no merge and says what blocks it.
 */
function twinQuestion({
  keeper,
  loser,
  urgency,
}: TwinQuestion): UpsertNeedsYouQuestionInput {
  const bothAllocated =
    keeper.allocations.length > 0 && loser.allocations.length > 0;
  return {
    dedupeKey: `duplicate:twin:${identityPairKey("financialTransaction", keeper.id, loser.id)}`,
    kind: "duplicate_or_conflict",
    urgency,
    clusterKey: TWIN_CLUSTER,
    prompt: bothAllocated
      ? "These two charges look like one charge listed twice, but each already pays for a Purchase, so they cannot merge here. Remove the copy's Purchase allocation first, or keep them as separate charges."
      : "Are these two charges on one account, for the same amount and merchant within a day, one charge listed twice?",
    primaryEntity: "financialTransaction",
    primaryEntityId: keeper.id,
    primaryShortcode: keeper.shortcode,
    secondaryEntity: "financialTransaction",
    secondaryEntityId: loser.id,
    secondaryShortcode: loser.shortcode,
    actions: [
      ...(bothAllocated ? [] : [sameAction("financialTransaction", loser)]),
      distinctAction("Separate charges"),
    ],
    metadata: { duplicate: "twin_transaction" },
  };
}

/**
 * A Purchase card names the settled Purchase first; merging keeps its money.
 * `mergePurchases` refuses cross-vendor merges, so a cross-vendor match offers
 * no merge button and tells the member to align the Vendor first.
 */
function purchaseQuestion({
  unallocated,
  settled,
  urgency,
}: Pick<
  PurchaseDuplicateQuestion,
  "unallocated" | "settled" | "urgency"
>): UpsertNeedsYouQuestionInput {
  const crossVendor =
    settled.vendorId === null || settled.vendorId !== unallocated.vendorId;
  return {
    dedupeKey: `duplicate:purchase:${identityPairKey("purchase", settled.id, unallocated.id)}`,
    kind: "duplicate_or_conflict",
    urgency,
    clusterKey: PURCHASE_CLUSTER,
    prompt: crossVendor
      ? "This unpaid Purchase looks like the same order as a paid Purchase with the same total, but they belong to different Vendors so they cannot merge here. Align the Vendor first, or keep them as separate orders."
      : "Is this unpaid Purchase the same order as a paid Purchase with the same total from the same vendor?",
    primaryEntity: "purchase",
    primaryEntityId: settled.id,
    primaryShortcode: settled.shortcode,
    secondaryEntity: "purchase",
    secondaryEntityId: unallocated.id,
    secondaryShortcode: unallocated.shortcode,
    actions: [
      ...(crossVendor ? [] : [sameAction("purchase", unallocated)]),
      distinctAction("Separate orders"),
    ],
    metadata: { duplicate: "purchase" },
  };
}

/**
 * Re-validates a provable duplicate Purchase pair under the money lock and
 * merges it through `sameOrder: true` booking-fold conservation. Throws if
 * concurrent edits invalidated the pair or if `planBookingFolds` finds a real
 * conflict, rolling back cleanly so the caller can fall back to NeedsYou.
 */
async function autoMergeDuplicatePurchasePair(
  db: Database,
  action: PurchaseAutoMerge,
  actor: ActorContext,
): Promise<void> {
  const settledId = parseEntityId("purchase", action.settled.id);
  const unallocatedId = parseEntityId("purchase", action.unallocated.id);
  await withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const liveRows = await q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .where(
        and(
          inArray(purchase.id, [settledId, unallocatedId]),
          notDeleted(purchase),
        ),
      );
    const primary = liveRows.find((row) => row.id === settledId);
    const secondary = liveRows.find((row) => row.id === unallocatedId);
    if (
      !primary ||
      !secondary ||
      primary.vendorId === null ||
      primary.vendorId !== secondary.vendorId
    ) {
      throw new Error("Duplicate purchase pair is no longer eligible.");
    }

    const liveAllocs = await q
      .select({ purchaseId: financialTransactionAllocation.purchaseId })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        and(
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
          notDeleted(financialTransaction),
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, [
            settledId,
            unallocatedId,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    const settledHasAlloc = liveAllocs.some(
      (row) => row.purchaseId === settledId,
    );
    const unallocatedHasAlloc = liveAllocs.some(
      (row) => row.purchaseId === unallocatedId,
    );
    if (!settledHasAlloc || unallocatedHasAlloc) {
      throw new Error("Allocation state changed before auto-merge.");
    }

    if (action.reason === "unique_bank_lump") {
      if (primary.orderId !== null) {
        throw new Error("Bank lump gained an order id before auto-merge.");
      }
      const settledExpenses = await q
        .select({
          id: expense.id,
          lineBasis: expense.lineBasis,
          lineKind: expense.lineKind,
          economicRole: expense.economicRole,
          cost: expense.cost,
          bookingTransactionCode: expense.bookingTransactionCode,
          productId: expense.productId,
          projectId: expense.projectId,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, settledId), notDeleted(expense)));
      const editedIds = await loadMemberEditedExpenseIds(
        tx,
        settledExpenses.map((row) => row.id),
      );
      if (!isReplaceableBankLumpPurchase(settledExpenses, editedIds)) {
        throw new Error(
          "Bank lump is no longer replaceable before auto-merge.",
        );
      }
    }

    const { keeper, loser } = await preparePurchasePairMerge(tx, {
      primary,
      secondary,
      actor,
    });

    await mergePurchases(
      tx,
      {
        keepId: parseShortcodeFor("purchase", keeper.shortcode),
        mergeIds: [parseShortcodeFor("purchase", loser.shortcode)],
        sameOrder: true,
      },
      actor,
    );

    const observations = await q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, keeper.id));
    for (const obs of observations) {
      await reconcilePurchaseOrder(
        tx,
        { kind: "order", observationId: obs.id },
        { actor },
      );
    }
  });
}

/**
 * Bounded catch-up pass over money duplicates. Pass A folds twin
 * FinancialTransactions: an unallocated cross-snapshot copy merges
 * automatically, any other pair asks. Pass B folds provable duplicate
 * Purchases (same normalized order id, or a unique un-edited bank lump paired
 * with an itemized order) through `sameOrder` booking-fold conservation, and
 * asks about every other pair (or any pair whose fold reports a conflict).
 * Each run opens only questions never asked before, so repeated sweeps are
 * idempotent and later sweeps reach the rest. `remaining` counts merges left
 * for the next page.
 */
export async function convergeFinanceDuplicatesPage(
  db: Database,
  options: { maxMerges?: number; maxQuestions?: number } = {},
): Promise<{
  merged: number;
  questionsOpened: number;
  skipped: number;
  remaining: number;
}> {
  const maxMerges = Math.max(1, Math.min(options.maxMerges ?? 20, 50));
  const maxQuestions = Math.max(0, Math.min(options.maxQuestions ?? 20, 50));
  await dismissStaleDuplicatePurchaseQuestions(db);
  const [distinctPairs, transactions, purchases] = await Promise.all([
    loadDistinctFinancePairs(db),
    loadTwinTransactionCandidates(db),
    loadDuplicatePurchaseCandidates(db),
  ]);

  const twinActions = findTwinTransactionConvergenceActions({
    candidates: transactions,
    distinctPairs,
  });
  const purchaseActions = findDuplicatePurchaseCandidates({
    purchases,
    distinctPairs,
  });
  const twinMerges = twinActions.flatMap((action) =>
    action.kind === "auto_merge" ? [action] : [],
  );
  const purchaseMerges = purchaseActions.flatMap((action) =>
    action.kind === "auto_merge" ? [action] : [],
  );
  const questions: UpsertNeedsYouQuestionInput[] = [
    ...twinActions.flatMap((action) =>
      action.kind === "open_question" ? [twinQuestion(action)] : [],
    ),
    ...purchaseActions.flatMap((action) =>
      action.kind === "open_question" ? [purchaseQuestion(action)] : [],
    ),
  ];

  let merged = 0;
  let skipped = 0;
  let mergeBudget = maxMerges;
  const actor = systemActor();
  for (const { keeperId, loserId } of twinMerges) {
    if (mergeBudget <= 0) break;
    mergeBudget -= 1;
    try {
      await mergeTwinFinancialTransactions(db, keeperId, loserId, actor);
      merged += 1;
    } catch {
      // SILENT: the twin merge re-validates under the money lock (a new allocation or transfer since the read); skip the pair and continue catch-up.
      skipped += 1;
    }
  }

  for (const action of purchaseMerges) {
    if (mergeBudget <= 0) break;
    mergeBudget -= 1;
    try {
      await autoMergeDuplicatePurchasePair(db, action, actor);
      merged += 1;
    } catch {
      // SILENT: re-validation or planBookingFolds found a real conflict; leave the data untouched and surface the pair to NeedsYou for member review.
      skipped += 1;
      questions.push(purchaseQuestion(action));
    }
  }

  const asked = await existingNeedsYouDedupeKeys(
    db,
    questions.map((question) => question.dedupeKey),
  );
  let questionsOpened = 0;
  for (const question of questions) {
    if (questionsOpened >= maxQuestions) break;
    if (asked.has(question.dedupeKey)) continue;
    if (await upsertNeedsYouQuestion(db, question)) questionsOpened += 1;
  }

  const totalMerges = twinMerges.length + purchaseMerges.length;
  return {
    merged,
    questionsOpened,
    skipped,
    remaining: Math.max(0, totalMerges - maxMerges),
  };
}
