import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { and, eq, inArray, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  DUPLICATE_PURCHASE_FLOOR_MINOR,
  findDuplicatePurchaseCandidates,
  findTwinTransactionConvergenceActions,
  identityPairKey,
  matchRefundToPurchase,
  REFUND_MATCH_WINDOW,
  type PurchaseConvergenceAction,
  type PurchaseDuplicateQuestion,
  type RefundPurchaseCandidate,
  type TwinConvergenceAction,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import {
  matchP2pReimbursementToPurchase,
  P2P_REIMBURSEMENT_MATCH_WINDOW,
  type P2pReimbursementPurchaseCandidate,
} from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import {
  dismissStaleDuplicatePurchaseQuestions,
  loadDistinctFinancePairs,
  loadDuplicatePurchaseCandidates,
  loadTwinTransactionCandidates,
} from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { splitOrderPayments } from "~/domains/financial-transaction/server/repo/split-order-payments";
import {
  existingNeedsYouDedupeKeys,
  upsertNeedsYouQuestion,
  type UpsertNeedsYouQuestionInput,
} from "~/domains/needs-you/server/repo/needs-you";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { arePurchasersCompatible } from "~/domains/purchase-money/server/policy/order-match";
import { bookFinancialTransaction } from "~/domains/purchase-money/server/repo/financial-booking";
import { hasEqualRival } from "~/domains/purchase-money/server/repo/open-order-charge";
import {
  applyGroupedDuplicateSettlementReconcile,
  dismissStaleGroupedDuplicateSettlementReviews,
  groupedDuplicateDedupeKey,
  loadProtectedExpenseIds,
  openGroupedDuplicateSettlementReview,
  retireMatchingBankLumpBeforeFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  foldPurchasePair,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, financialTransaction, purchase } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { financialTransactionAllocation } from "~/server/db/tables/finance";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
import {
  findUnsettledOrdersWithBankDuplicatesDetailed,
  type GroupedDuplicateSettlementResult,
} from "~/server/generic/problems/repo/unsettled-order-duplicates";
import { createLogger } from "~/server/observability/log";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

const TWIN_CLUSTER = "financeTwinDuplicate";
const PURCHASE_CLUSTER = "purchaseDuplicate";
/** Leave headroom before the page deadline so the current merge finishes before placed-fetch timeout. */
const CONVERGE_PAGE_HEADROOM_MS = 5_000;
const DEFAULT_MAX_FINANCE_MERGES = 6;
const DEFAULT_MAX_P2P_BOOKINGS = 8;
const DEFAULT_MAX_REFUND_BOOKINGS = 8;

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

/** Thrown under the money lock when a pair's purchaser overrides now disagree. */
class IncompatibleDuplicatePurchaseError extends Error {}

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
        purchaserOverrideId: purchase.purchaserOverrideId,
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
    if (
      !arePurchasersCompatible(
        primary.purchaserOverrideId,
        secondary.purchaserOverrideId,
      )
    ) {
      throw new IncompatibleDuplicatePurchaseError(
        "Duplicate purchase pair has conflicting purchaser overrides.",
      );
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
      const editedIds = await loadProtectedExpenseIds(
        tx,
        settledExpenses.map((row) => row.id),
      );
      if (!isReplaceableBankLumpPurchase(settledExpenses, editedIds)) {
        throw new Error(
          "Bank lump is no longer replaceable before auto-merge.",
        );
      }
    }

    await foldPurchasePair(tx, { primary, secondary, actor });
  });
}

const log = createLogger("finance-convergence");

// Progress is the last attempted candidate, including refusals. Successful
// folds disappear from the next query, so a numeric offset would skip rows.
function financePage(limit: number, stopAtMs: number | null) {
  let applied = 0;
  let skipped = 0;
  let remaining = 0;
  let last: string | null = null;

  async function attempt(
    kind: string,
    key: string,
    apply: () => Promise<boolean>,
  ) {
    if (
      applied >= limit ||
      skipped >= 8 ||
      (last !== null && stopAtMs !== null && Date.now() >= stopAtMs)
    ) {
      remaining++;
      return;
    }
    last = key;
    let reason = "stale";
    try {
      if (await apply()) {
        applied++;
        return;
      }
    } catch (error) {
      reason = error instanceof Error ? error.name : "unknown";
    }
    skipped++;
    log.warn("finance_candidate_refused", {
      kind,
      candidate: digestValue({ key }),
      reason,
    });
  }

  return {
    attempt,
    result: () => ({
      applied,
      skipped,
      remaining,
      next: remaining ? last : null,
    }),
  };
}

function pendingPairs<T>(
  items: T[],
  keyOf: (item: T) => string,
  after?: string | null,
) {
  return items
    .map((item) => ({ item, key: keyOf(item) }))
    .filter(({ key }) => !after || key > after)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const groupKey = (group: GroupedDuplicateSettlementResult) =>
  groupedDuplicateDedupeKey(group.orderUuid, group.item.reviewDigest);

/** The orders that have only their number, each with the one booked charge that
 * is proven to pay it. */
async function provenEmptyOrders(
  db: Database,
  groups: readonly GroupedDuplicateSettlementResult[],
) {
  const proven: GroupedDuplicateSettlementResult[] = [];
  for (const group of groups)
    if (
      group.proven &&
      (group.proven.isNamed ||
        !(await hasEqualRival(db, group.proven.transactionId, group.orderUuid)))
    )
      proven.push(group);
  return proven;
}

/**
 * Bounded catch-up pass over money duplicates. Pass A folds twin
 * FinancialTransactions: an unallocated cross-snapshot copy merges
 * automatically, any other pair asks. Pass B folds provable duplicate
 * Purchases (same normalized order id, or a unique un-edited bank lump paired
 * with an itemized order) through `sameOrder` booking-fold conservation, and
 * asks about every other pair (or any pair whose fold reports a conflict).
 * Pass C gives an order that has only its number the one booked charge that is
 * proven to pay it, with an Undo.
 * Each run opens only questions never asked before, so repeated sweeps are
 * idempotent and later sweeps reach the rest. `remaining` counts merges left
 * for the next page; `questionsLeft` says the question cap was reached, so a
 * later sweep has to look again even if nothing changes.
 */
export async function convergeFinanceDuplicatesPage(
  db: Database,
  options: {
    maxMerges?: number;
    maxQuestions?: number;
    after?: string | null;
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
): Promise<{
  merged: number;
  questionsOpened: number;
  questionsLeft: boolean;
  skipped: number;
  remaining: number;
  next: string | null;
}> {
  const maxMerges = Math.max(
    1,
    Math.min(options.maxMerges ?? DEFAULT_MAX_FINANCE_MERGES, 50),
  );
  const maxQuestions = Math.max(0, Math.min(options.maxQuestions ?? 20, 50));
  const stopAtMs = options.claim
    ? options.claim.deadline.getTime() - CONVERGE_PAGE_HEADROOM_MS
    : null;
  await dismissStaleDuplicatePurchaseQuestions(db);
  await dismissStaleGroupedDuplicateSettlementReviews(db);
  // Recheck under the same money lock as retirement and allocation moves.
  // Run before twin detection so each ticket is covered by its reservation.
  const actor = systemActor();
  const page = financePage(maxMerges, stopAtMs);
  const splits = await splitOrderPayments(db);
  for (const { item: proposed, key } of pendingPairs(
    splits,
    (row) => "1:" + row.id,
    options.after,
  )) {
    await page.attempt("split", key, () =>
      withMoneyLock(db, async (tx) => {
        const group = (await splitOrderPayments(tx, proposed.id)).find(
          (row) => row.id === proposed.id,
        );
        if (!group) return false;
        for (const donor of group.donors) {
          await retireMatchingBankLumpBeforeFold(
            tx,
            group.id,
            donor.id,
            actor,
            {
              matchTotalMinor: donor.amount,
            },
          );
        }
        const remaining = await repositoryQueries(tx)
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(
              inArray(
                expense.purchaseId,
                group.donors.map((row) => row.id),
              ),
              notDeleted(expense),
            ),
          )
          .limit(1);
        if (remaining.length)
          throw new Error("Split payment still has a live bank expense.");
        await mergePurchases(
          tx,
          {
            keepId: parseShortcodeFor("purchase", group.shortcode),
            mergeIds: group.donors.map((row) =>
              parseShortcodeFor("purchase", row.shortcode),
            ),
          },
          actor,
        );
        return true;
      }),
    );
  }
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

  const purchaseMergeDedupeKey = (action: PurchaseAutoMerge) =>
    `duplicate:purchase:${identityPairKey("purchase", action.settled.id, action.unallocated.id)}`;
  const previouslyBlockedPurchases = await existingNeedsYouDedupeKeys(
    db,
    purchaseMerges.map(purchaseMergeDedupeKey),
  );
  const runnablePurchaseMerges = purchaseMerges.filter(
    (action) => !previouslyBlockedPurchases.has(purchaseMergeDedupeKey(action)),
  );

  for (const { item, key } of pendingPairs(
    twinMerges,
    (row) => "2:" + row.keeperId + ":" + row.loserId,
    options.after,
  )) {
    await page.attempt("twin", key, async () => {
      await mergeTwinFinancialTransactions(
        db,
        item.keeperId,
        item.loserId,
        actor,
      );
      return true;
    });
  }

  for (const { item: action, key } of pendingPairs(
    runnablePurchaseMerges,
    (row) => "3:" + purchaseMergeDedupeKey(row),
    options.after,
  )) {
    await page.attempt("purchase", key, async () => {
      try {
        await autoMergeDuplicatePurchasePair(db, action, actor);
        return true;
      } catch (error) {
        if (
          !(error instanceof IncompatibleDuplicatePurchaseError) &&
          action.unallocated.statedTotalMinor >= DUPLICATE_PURCHASE_FLOOR_MINOR
        )
          questions.push(purchaseQuestion(action));
        throw error;
      }
    });
  }

  // What is not proven is asked below, with the other orders.
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(db);
  const emptyOrders = await provenEmptyOrders(db, groups);
  // A proven one that this run does not reach waits for the next, unasked.
  const waiting = new Set(emptyOrders.map(({ orderUuid }) => orderUuid));
  const askedEmptyOrders = await existingNeedsYouDedupeKeys(
    db,
    emptyOrders.map(groupKey),
  );
  for (const { item, key } of pendingPairs(
    emptyOrders.filter((group) => !askedEmptyOrders.has(groupKey(group))),
    (group) => "4:" + group.orderUuid,
    options.after,
  )) {
    await page.attempt("empty_order", key, () => {
      waiting.delete(item.orderUuid);
      return withMoneyLock(db, async (tx) => {
        const group = (
          await provenEmptyOrders(
            tx,
            await findUnsettledOrdersWithBankDuplicatesDetailed(tx),
          )
        ).find(({ orderUuid }) => orderUuid === item.orderUuid);
        if (!group) return false;
        await applyGroupedDuplicateSettlementReconcile(tx, actor, {
          orderPurchaseId: group.orderUuid,
          candidateKey: group.item.candidates[0]!.candidateKey,
          expectedReviewDigest: group.item.reviewDigest,
        });
        return true;
      });
    });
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

  // Materialize grouped duplicate-settlement reviews for any remaining
  // unsettled or partially settled itemized orders (multi-lump subsets,
  // signed USD deltas, delayed forward-window charges, compact-name and
  // corroborated cross-Vendor candidates, or subset-search overflow).
  if (questionsOpened < maxQuestions) {
    const groupedReviews = emptyOrders.length
      ? await findUnsettledOrdersWithBankDuplicatesDetailed(db)
      : groups;
    const existingGroupedKeys = await existingNeedsYouDedupeKeys(
      db,
      groupedReviews.map(groupKey),
    );
    for (const group of groupedReviews) {
      if (questionsOpened >= maxQuestions) break;
      if (existingGroupedKeys.has(groupKey(group))) continue;
      if (waiting.has(group.orderUuid)) continue;
      const opened = await openGroupedDuplicateSettlementReview(
        db,
        group.orderUuid,
      );
      if (opened.kind === "review_opened" && opened.opened) {
        questionsOpened += 1;
      }
    }
  }

  const { applied, ...progress } = page.result();
  return {
    merged: applied,
    questionsOpened,
    questionsLeft: questionsOpened >= maxQuestions,
    ...progress,
  };
}

type CreditRow = { id: string; dt: string };
type CreditMatch = {
  key: string;
  txShortcode: string;
  purchaseShortcode: string;
};
const creditKey = (row: CreditRow) => row.dt + ":" + row.id;
const CREDIT_PAGE_SIZE = 200;

// Same order as both credit queries, including ties on the posting date.
function creditAfter(after?: string | null) {
  if (!after) return sql``;
  const [date, id] = after.split(":");
  return sql`AND (coalesce(ft."postedDate",ft."transactionDate") < ${date}::date
    OR (coalesce(ft."postedDate",ft."transactionDate") = ${date}::date AND ft.id > ${id}::uuid))`;
}

async function bookCredits(
  db: Database,
  rows: CreditRow[],
  matches: CreditMatch[],
  role: "vendor" | "reimbursement",
  limit: number,
  stopAtMs: number | null,
) {
  const page = financePage(limit, stopAtMs);
  const actor = systemActor();
  for (const item of matches) {
    await page.attempt(role, item.key, async () => {
      await bookFinancialTransaction(
        db,
        financialBookingInput.parse({
          transactionId: item.txShortcode,
          purchaseId: item.purchaseShortcode,
          economicRole: role,
          costType: role === "vendor" ? "materials" : "services",
          trade: "other",
        }),
        actor,
      );
      return true;
    });
  }
  const { applied, skipped, remaining, next } = page.result();
  return {
    booked: applied,
    skipped,
    remaining,
    next:
      next ??
      (rows.length === CREDIT_PAGE_SIZE
        ? creditKey(rows[rows.length - 1]!)
        : null),
  };
}

/**
 * Bounded catch-up pass over unallocated posted P2P `income` reimbursements on
 * stored-value accounts. When a payment memo uniquely names one paid Purchase
 * within the reimbursement window at a plausible share, books it as a negative
 * reimbursement Credit onto that Purchase and stamps the Credit's name with
 * `Person — memo`. Leaves ambiguous or memo-less rows untouched.
 */
export async function convergeP2pReimbursementsPage(
  db: Database,
  options: {
    maxBookings?: number;
    after?: string | null;
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
) {
  const maxBookings = Math.max(
    1,
    Math.min(options.maxBookings ?? DEFAULT_MAX_P2P_BOOKINGS, 50),
  );
  const stopAtMs = options.claim
    ? options.claim.deadline.getTime() - CONVERGE_PAGE_HEADROOM_MS
    : null;
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const incomeKind = sqlEnumConstant(financialTransactionKind, "income");
  const storedValueKind = sqlEnumConstant(
    financialAccountIdentityKind,
    "stored_value",
  );
  const vendorRole = sqlEnumConstant(expenseEconomicRoleSchema, "vendor");
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
  const inflows = await q.execute<{
    id: string;
    shortcode: string;
    amount_minor: string;
    dt: string;
    merchant: string | null;
    raw_description: string | null;
    notes: string | null;
  }>(sql`
    SELECT
      ft.id,
      ft.shortcode,
      ft."amountMinor"::text AS amount_minor,
      coalesce(ft."postedDate", ft."transactionDate")::text AS dt,
      ft.merchant,
      ft."rawDescription" AS raw_description,
      ft.notes
    FROM "FinancialTransaction" ft
    JOIN "FinancialAccount" fa ON fa.id = ft."accountId"
    WHERE ${notDeleted("ft")}
      AND ft.status = ${postedStatus}
      AND ft.kind = ${incomeKind}
      AND ft."amountMinor" < 0
      AND ${notDeleted("fa")}
      AND fa.identity->>'kind' = ${storedValueKind}
      AND coalesce(ft."postedDate", ft."transactionDate") IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fta
        WHERE fta."transactionId" = ft.id AND ${notDeleted("fta")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Expense" e
        WHERE e."bookingTransactionCode" = ft.shortcode AND ${notDeleted("e")}
      )
    ${creditAfter(options.after)}
    ORDER BY coalesce(ft."postedDate", ft."transactionDate") DESC, ft.id
    LIMIT ${CREDIT_PAGE_SIZE}
  `);
  if (inflows.rows.length === 0) {
    return { booked: 0, skipped: 0, remaining: 0, next: null };
  }

  let minDate = inflows.rows[0]!.dt;
  let maxDate = inflows.rows[0]!.dt;
  for (const row of inflows.rows) {
    if (row.dt < minDate) minDate = row.dt;
    if (row.dt > maxDate) maxDate = row.dt;
  }
  const purchaseFrom = shiftPlainDate(
    minDate,
    -P2P_REIMBURSEMENT_MATCH_WINDOW.daysBefore,
  );
  const purchaseTo = shiftPlainDate(
    maxDate,
    P2P_REIMBURSEMENT_MATCH_WINDOW.daysAfter,
  );

  const candidateRows = await q.execute<{
    id: string;
    shortcode: string;
    date: string;
    vendor_name: string | null;
    display_label: string | null;
    vendor_total_minor: string;
  }>(sql`
    SELECT
      p.id,
      p.shortcode,
      p.date::text AS date,
      v.name AS vendor_name,
      p."displayLabel" AS display_label,
      coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0)::text AS vendor_total_minor
    FROM "Purchase" p
    LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      AND ${sql.raw(actualExpenseSql("e"))}
    WHERE ${notDeleted("p")}
      AND p."lifecycleDisposition" = ${activeDisposition}
      AND p.date BETWEEN ${purchaseFrom}::date AND ${purchaseTo}::date
      AND EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fta
        WHERE fta."purchaseId" = p.id AND ${notDeleted("fta")}
      )
    GROUP BY p.id, v.name
    HAVING coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0) > 0
  `);
  const candidates: P2pReimbursementPurchaseCandidate[] =
    candidateRows.rows.map((row) => ({
      id: row.id,
      shortcode: row.shortcode,
      date: row.date,
      vendorName: row.vendor_name,
      displayLabel: row.display_label,
      vendorTotalMinor: BigInt(row.vendor_total_minor),
    }));

  const matches: CreditMatch[] = [];
  for (const row of inflows.rows) {
    const match = matchP2pReimbursementToPurchase(
      {
        amountMinor: BigInt(row.amount_minor),
        date: row.dt,
        merchant: row.merchant,
        rawDescription: row.raw_description,
        notes: row.notes,
      },
      candidates,
    );
    if (match) {
      matches.push({
        key: creditKey(row),
        txShortcode: row.shortcode,
        purchaseShortcode: match.purchaseShortcode,
      });
    }
  }

  return bookCredits(
    db,
    inflows.rows,
    matches,
    "reimbursement",
    maxBookings,
    stopAtMs,
  );
}

async function loadRefundPurchaseCandidates(
  db: Database,
  window: { chargeFrom: string; chargeTo: string },
): Promise<RefundPurchaseCandidate[]> {
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const voidStatus = sqlEnumConstant(financialTransactionStatus, "void");
  const refundCreditKinds = sqlEnumList(financialTransactionKind, [
    "refund",
    "adjustment",
  ]);
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
  const candidateRows = await q.execute<{
    purchase_id: string;
    purchase_shortcode: string;
    vendor_name: string | null;
    charge_dates: string[] | null;
    charge_amount_minor: string;
    existing_refund_minor: string;
    account_ids: string[] | null;
    charge_descriptors:
      | { merchant: string | null; rawDescription: string | null }[]
      | null;
  }>(sql`
    WITH windowed_purchases AS (
      SELECT DISTINCT fta."purchaseId" AS purchase_id
      FROM "FinancialTransaction" ft
      JOIN "FinancialTransactionAllocation" fta
        ON fta."transactionId" = ft.id AND ${notDeleted("fta")}
      JOIN "Purchase" p
        ON p.id = fta."purchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("ft")}
        AND ft.status = ${postedStatus}
        AND ft."ledgerTransferId" IS NULL
        AND ft."amountMinor" > 0
        AND fta."amountMinor" > 0
        AND p."lifecycleDisposition" = ${activeDisposition}
        AND coalesce(ft."postedDate", ft."transactionDate")
            BETWEEN ${window.chargeFrom}::date AND ${window.chargeTo}::date
    ),
    posted_charges AS (
      SELECT
        p.id AS purchase_id,
        p.shortcode AS purchase_shortcode,
        v.name AS vendor_name,
        array_agg(
          DISTINCT coalesce(ft."postedDate", ft."transactionDate")::text
          ORDER BY coalesce(ft."postedDate", ft."transactionDate")::text
        ) FILTER (
          WHERE coalesce(ft."postedDate", ft."transactionDate") IS NOT NULL
        ) AS charge_dates,
        sum(fta."amountMinor")::text AS charge_amount_minor,
        array_agg(DISTINCT ft."accountId"::text) AS account_ids,
        jsonb_agg(
          jsonb_build_object(
            'merchant', ft.merchant,
            'rawDescription', ft."rawDescription"
          )
          ORDER BY coalesce(ft."postedDate", ft."transactionDate"), ft.id
        ) AS charge_descriptors
      FROM windowed_purchases wp
      JOIN "Purchase" p ON p.id = wp.purchase_id
      JOIN "FinancialTransactionAllocation" fta
        ON fta."purchaseId" = p.id AND ${notDeleted("fta")}
      JOIN "FinancialTransaction" ft
        ON ft.id = fta."transactionId" AND ${notDeleted("ft")}
      LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      WHERE ft.status = ${postedStatus}
        AND ft."ledgerTransferId" IS NULL
        AND ft."amountMinor" > 0
        AND fta."amountMinor" > 0
      GROUP BY p.id, p.shortcode, v.name
    )
    SELECT
      pc.purchase_id,
      pc.purchase_shortcode,
      pc.vendor_name,
      pc.charge_dates,
      pc.charge_amount_minor,
      pc.account_ids,
      pc.charge_descriptors,
      coalesce((
        SELECT sum(abs(ref_fta."amountMinor"))
        FROM "FinancialTransactionAllocation" ref_fta
        JOIN "FinancialTransaction" ref_ft ON ref_ft.id = ref_fta."transactionId"
        WHERE ref_fta."purchaseId" = pc.purchase_id
          AND ${notDeleted("ref_fta")}
          AND ${notDeleted("ref_ft")}
          AND ref_ft.status <> ${voidStatus}
          AND ref_ft."ledgerTransferId" IS NULL
          AND ref_fta."amountMinor" < 0
          AND ref_ft.kind IN (${refundCreditKinds})
      ), 0)::text AS existing_refund_minor
    FROM posted_charges pc
  `);

  return candidateRows.rows.map((row) => {
    const chargeAmount = BigInt(row.charge_amount_minor);
    const existingRefund = BigInt(row.existing_refund_minor);
    return {
      purchaseId: row.purchase_id,
      purchaseShortcode: row.purchase_shortcode,
      accountIds: row.account_ids ?? [],
      chargeDates: row.charge_dates ?? [],
      chargeAmountMinor: chargeAmount,
      remainingChargeMinor: chargeAmount - existingRefund,
      vendorName: row.vendor_name,
      chargeDescriptors: row.charge_descriptors ?? [],
    };
  });
}

/**
 * Bounded catch-up pass over unallocated posted `refund` rows. Each refund
 * candidate is re-verified inside `withMoneyLock` against live Purchase-level
 * posted charge capacity across all accounts and strict uniqueness before
 * booking, so concurrent sweeps and refused earlier bookings never over-allocate
 * or falsely eliminate a competing Purchase.
 */
export async function convergeRefundsPage(
  db: Database,
  options: {
    maxBookings?: number;
    after?: string | null;
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
) {
  const maxBookings = Math.max(
    1,
    Math.min(options.maxBookings ?? DEFAULT_MAX_REFUND_BOOKINGS, 50),
  );
  const stopAtMs = options.claim
    ? options.claim.deadline.getTime() - CONVERGE_PAGE_HEADROOM_MS
    : null;
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const refundKind = sqlEnumConstant(financialTransactionKind, "refund");
  const refunds = await q.execute<{
    id: string;
    shortcode: string;
    account_id: string;
    amount_minor: string;
    dt: string;
    merchant: string | null;
    raw_description: string | null;
  }>(sql`
    SELECT
      ft.id,
      ft.shortcode,
      ft."accountId" AS account_id,
      ft."amountMinor"::text AS amount_minor,
      coalesce(ft."postedDate", ft."transactionDate")::text AS dt,
      ft.merchant,
      ft."rawDescription" AS raw_description
    FROM "FinancialTransaction" ft
    JOIN "FinancialAccount" fa ON fa.id = ft."accountId"
    WHERE ${notDeleted("ft")}
      AND ${notDeleted("fa")}
      AND ft.status = ${postedStatus}
      AND ft.kind = ${refundKind}
      AND ft."amountMinor" < 0
      AND ft."ledgerTransferId" IS NULL
      AND coalesce(ft."postedDate", ft."transactionDate") IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fta
        WHERE fta."transactionId" = ft.id AND ${notDeleted("fta")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Expense" e
        WHERE e."bookingTransactionCode" = ft.shortcode AND ${notDeleted("e")}
      )
    ${creditAfter(options.after)}
    ORDER BY coalesce(ft."postedDate", ft."transactionDate") DESC, ft.id
    LIMIT ${CREDIT_PAGE_SIZE}
  `);
  if (refunds.rows.length === 0) {
    return { booked: 0, skipped: 0, remaining: 0, next: null };
  }

  let minDate = refunds.rows[0]!.dt;
  let maxDate = refunds.rows[0]!.dt;
  for (const row of refunds.rows) {
    if (row.dt < minDate) minDate = row.dt;
    if (row.dt > maxDate) maxDate = row.dt;
  }
  const initialCandidates = await loadRefundPurchaseCandidates(db, {
    chargeFrom: shiftPlainDate(minDate, -REFUND_MATCH_WINDOW.daysBefore),
    chargeTo: shiftPlainDate(maxDate, REFUND_MATCH_WINDOW.daysAfter),
  });

  // Pre-filter without mutating or reserving capacity; authoritative capacity
  // and uniqueness are re-checked per refund under `withMoneyLock` below.
  const candidateRefunds = refunds.rows.filter(
    (row) =>
      matchRefundToPurchase(
        {
          accountId: row.account_id,
          amountMinor: BigInt(row.amount_minor),
          date: row.dt,
          merchant: row.merchant,
          rawDescription: row.raw_description,
        },
        initialCandidates,
      ) !== null,
  );

  const page = financePage(maxBookings, stopAtMs);
  const actor = systemActor();
  for (const row of candidateRefunds) {
    await page.attempt("vendor", creditKey(row), () =>
      withMoneyLock(db, async (tx) => {
        const lockedRefund = await repositoryQueries(tx).execute<{
          id: string;
          shortcode: string;
          account_id: string;
          amount_minor: string;
          dt: string;
          merchant: string | null;
          raw_description: string | null;
        }>(sql`
          SELECT
            ft.id,
            ft.shortcode,
            ft."accountId" AS account_id,
            ft."amountMinor"::text AS amount_minor,
            coalesce(ft."postedDate", ft."transactionDate")::text AS dt,
            ft.merchant,
            ft."rawDescription" AS raw_description
          FROM "FinancialTransaction" ft
          JOIN "FinancialAccount" fa ON fa.id = ft."accountId"
          WHERE ft.id = ${row.id}::uuid
            AND ${notDeleted("ft")}
            AND ${notDeleted("fa")}
            AND ft.status = ${postedStatus}
            AND ft.kind = ${refundKind}
            AND ft."amountMinor" < 0
            AND ft."ledgerTransferId" IS NULL
            AND coalesce(ft."postedDate", ft."transactionDate") IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM "FinancialTransactionAllocation" fta
              WHERE fta."transactionId" = ft.id AND ${notDeleted("fta")}
            )
            AND NOT EXISTS (
              SELECT 1 FROM "Expense" e
              WHERE e."bookingTransactionCode" = ft.shortcode AND ${notDeleted("e")}
            )
        `);
        const liveRefund = lockedRefund.rows[0];
        if (!liveRefund) return false;

        const liveCandidates = await loadRefundPurchaseCandidates(tx, {
          chargeFrom: shiftPlainDate(
            liveRefund.dt,
            -REFUND_MATCH_WINDOW.daysBefore,
          ),
          chargeTo: shiftPlainDate(
            liveRefund.dt,
            REFUND_MATCH_WINDOW.daysAfter,
          ),
        });
        const liveMatch = matchRefundToPurchase(
          {
            accountId: liveRefund.account_id,
            amountMinor: BigInt(liveRefund.amount_minor),
            date: liveRefund.dt,
            merchant: liveRefund.merchant,
            rawDescription: liveRefund.raw_description,
          },
          liveCandidates,
        );
        if (!liveMatch) return false;

        await bookFinancialTransaction(
          tx,
          financialBookingInput.parse({
            transactionId: liveRefund.shortcode,
            purchaseId: liveMatch.purchaseShortcode,
            economicRole: "vendor",
            costType: "materials",
            trade: "other",
          }),
          actor,
        );
        return true;
      }),
    );
  }

  const { applied, skipped, remaining, next } = page.result();
  return {
    booked: applied,
    skipped,
    remaining,
    next:
      next ??
      (refunds.rows.length === CREDIT_PAGE_SIZE
        ? creditKey(refunds.rows[refunds.rows.length - 1]!)
        : null),
  };
}
