import { systemActor } from "@cubby/schemas/context";

import type { Database } from "~/server/db/database";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
import {
  findDuplicatePurchaseCandidates,
  findTwinTransactionConvergenceActions,
  identityPairKey,
  type PurchaseDuplicateQuestion,
  type TwinConvergenceAction,
} from "~/server/domains/financial-transaction/policy/finance-duplicate-convergence";
import {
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

const TWIN_CLUSTER = "financeTwinDuplicate";
const PURCHASE_CLUSTER = "purchaseDuplicate";

type TwinQuestion = Extract<TwinConvergenceAction, { kind: "open_question" }>;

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
}: PurchaseDuplicateQuestion): UpsertNeedsYouQuestionInput {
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
 * Bounded catch-up pass over money duplicates. Pass A folds twin
 * FinancialTransactions: an unallocated cross-snapshot copy merges
 * automatically, any other pair asks. Pass B asks about unallocated Purchases
 * repeating a settled one; Purchases never merge without a member. Each run
 * opens only questions never asked before, so repeated sweeps are idempotent
 * and later sweeps reach the rest. `remaining` counts merges left for the
 * next page.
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
  const [distinctPairs, transactions, purchases] = await Promise.all([
    loadDistinctFinancePairs(db),
    loadTwinTransactionCandidates(db),
    loadDuplicatePurchaseCandidates(db),
  ]);

  const twinActions = findTwinTransactionConvergenceActions({
    candidates: transactions,
    distinctPairs,
  });
  const merges = twinActions.flatMap((action) =>
    action.kind === "auto_merge" ? [action] : [],
  );
  const questions = [
    ...twinActions.flatMap((action) =>
      action.kind === "open_question" ? [twinQuestion(action)] : [],
    ),
    ...findDuplicatePurchaseCandidates({ purchases, distinctPairs }).map(
      purchaseQuestion,
    ),
  ];

  let merged = 0;
  let skipped = 0;
  const actor = systemActor();
  for (const { keeperId, loserId } of merges.slice(0, maxMerges)) {
    try {
      await mergeTwinFinancialTransactions(db, keeperId, loserId, actor);
      merged += 1;
    } catch {
      // SILENT: the twin merge re-validates under the money lock (a new allocation or transfer since the read); skip the pair and continue catch-up.
      skipped += 1;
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

  return {
    merged,
    questionsOpened,
    skipped,
    remaining: Math.max(0, merges.length - maxMerges),
  };
}
