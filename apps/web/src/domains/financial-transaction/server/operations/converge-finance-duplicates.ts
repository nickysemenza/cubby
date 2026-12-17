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
import { bookFinancialTransaction } from "~/domains/purchase-money/server/repo/financial-booking";
import {
  isReplaceableBankLumpPurchase,
  loadMemberEditedExpenseIds,
  preparePurchasePairMerge,
  retireMatchingBankLumpBeforeFold,
  reconcilePurchaseOrder,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { shiftPlainDate } from "~/lib/household-date";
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
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { financialTransactionAllocation } from "~/server/db/tables/finance";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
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
  options: {
    maxMerges?: number;
    maxQuestions?: number;
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
): Promise<{
  merged: number;
  questionsOpened: number;
  skipped: number;
  remaining: number;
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
  // Recheck under the same money lock as retirement and allocation moves.
  // Run before twin detection so each ticket is covered by its reservation.
  const actor = systemActor();
  let merged = 0;
  let skipped = 0;
  let attempted = 0;
  const splits = await splitOrderPayments(db);
  for (const proposed of splits) {
    if (attempted >= maxMerges || (stopAtMs !== null && Date.now() >= stopAtMs))
      break;
    attempted += 1;
    try {
      const applied = await withMoneyLock(db, async (tx) => {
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
      });
      if (applied) merged += 1;
      else skipped += 1;
    } catch {
      // SILENT: a conflicting fold rolls back the entire group. Continue with unrelated bookings.
      skipped += 1;
    }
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

  for (const { keeperId, loserId } of twinMerges) {
    if (attempted >= maxMerges) break;
    if (attempted > 0 && stopAtMs !== null && Date.now() >= stopAtMs) break;
    attempted += 1;
    try {
      await mergeTwinFinancialTransactions(db, keeperId, loserId, actor);
      merged += 1;
    } catch {
      // SILENT: the twin merge re-validates under the money lock (a new allocation or transfer since the read); skip the pair and continue catch-up.
      skipped += 1;
    }
  }

  for (const action of runnablePurchaseMerges) {
    if (attempted >= maxMerges) break;
    if (attempted > 0 && stopAtMs !== null && Date.now() >= stopAtMs) break;
    attempted += 1;
    try {
      await autoMergeDuplicatePurchasePair(db, action, actor);
      merged += 1;
    } catch {
      // SILENT: re-validation or planBookingFolds found a real conflict; leave the data untouched and surface >=$50 pairs to NeedsYou for member review.
      skipped += 1;
      if (
        action.unallocated.statedTotalMinor >= DUPLICATE_PURCHASE_FLOOR_MINOR
      ) {
        questions.push(purchaseQuestion(action));
      }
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

  const totalMerges =
    splits.length + twinMerges.length + runnablePurchaseMerges.length;
  return {
    merged,
    questionsOpened,
    skipped,
    remaining: Math.max(0, totalMerges - attempted),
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
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
): Promise<{ booked: number; skipped: number; remaining: number }> {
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
    ORDER BY coalesce(ft."postedDate", ft."transactionDate") DESC, ft.id
    LIMIT 200
  `);
  if (inflows.rows.length === 0) {
    return { booked: 0, skipped: 0, remaining: 0 };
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

  const matches: {
    txShortcode: string;
    purchaseShortcode: string;
    expenseName: string;
  }[] = [];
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
        txShortcode: row.shortcode,
        purchaseShortcode: match.purchaseShortcode,
        expenseName: match.expenseName,
      });
    }
  }

  let booked = 0;
  let skipped = 0;
  let attempted = 0;
  const actor = systemActor();
  for (const item of matches) {
    if (attempted >= maxBookings) break;
    if (attempted > 0 && stopAtMs !== null && Date.now() >= stopAtMs) break;
    attempted += 1;
    try {
      const result = await bookFinancialTransaction(
        db,
        financialBookingInput.parse({
          transactionId: item.txShortcode,
          purchaseId: item.purchaseShortcode,
          economicRole: "reimbursement",
          costType: "services",
          trade: "other",
        }),
        actor,
      );
      if (result.expenseId) {
        await q
          .update(expense)
          .set({ name: item.expenseName, updatedAt: new Date() })
          .where(
            and(
              eq(
                expense.shortcode,
                parseShortcodeFor("expense", result.expenseId),
              ),
              notDeleted(expense),
            ),
          );
      }
      booked += 1;
    } catch {
      // SILENT: concurrent booking or validation conflict leaves the inflow untouched for a later pass.
      skipped += 1;
    }
  }

  return {
    booked,
    skipped,
    remaining: Math.max(0, matches.length - attempted),
  };
}

/**
 * Bounded catch-up pass over unallocated posted `refund` rows. When a refund
 * uniquely matches one paid Purchase on the same account (either exact-amount
 * full return or a single same-merchant order in the refund window), books it
 * as a negative vendor refund allocation onto that Purchase. Leaves ambiguous
 * or unmatched refunds untouched.
 */
export async function convergeRefundsPage(
  db: Database,
  options: {
    maxBookings?: number;
    claim?: Pick<DirectPageClaim, "deadline">;
  } = {},
): Promise<{ booked: number; skipped: number; remaining: number }> {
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
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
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
    ORDER BY coalesce(ft."postedDate", ft."transactionDate") DESC, ft.id
    LIMIT 200
  `);
  if (refunds.rows.length === 0) {
    return { booked: 0, skipped: 0, remaining: 0 };
  }

  let minDate = refunds.rows[0]!.dt;
  let maxDate = refunds.rows[0]!.dt;
  for (const row of refunds.rows) {
    if (row.dt < minDate) minDate = row.dt;
    if (row.dt > maxDate) maxDate = row.dt;
  }
  const chargeFrom = shiftPlainDate(minDate, -REFUND_MATCH_WINDOW.daysBefore);
  const chargeTo = shiftPlainDate(maxDate, REFUND_MATCH_WINDOW.daysAfter);
  const accountIds = [...new Set(refunds.rows.map((row) => row.account_id))];

  const accountIdList = sql.join(
    accountIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const candidateRows = await q.execute<{
    purchase_id: string;
    purchase_shortcode: string;
    account_id: string;
    charge_date: string;
    charge_amount_minor: string;
    existing_refund_minor: string;
    vendor_name: string | null;
    charge_merchant: string | null;
    charge_raw_description: string | null;
  }>(sql`
    SELECT
      p.id AS purchase_id,
      p.shortcode AS purchase_shortcode,
      ft."accountId" AS account_id,
      coalesce(ft."postedDate", ft."transactionDate")::text AS charge_date,
      fta."amountMinor"::text AS charge_amount_minor,
      coalesce((
        SELECT sum(-ref_fta."amountMinor")
        FROM "FinancialTransactionAllocation" ref_fta
        JOIN "FinancialTransaction" ref_ft ON ref_ft.id = ref_fta."transactionId"
        WHERE ref_fta."purchaseId" = p.id
          AND ${notDeleted("ref_fta")}
          AND ${notDeleted("ref_ft")}
          AND ref_fta."amountMinor" < 0
          AND ref_ft.kind = ${refundKind}
      ), 0)::text AS existing_refund_minor,
      v.name AS vendor_name,
      ft.merchant AS charge_merchant,
      ft."rawDescription" AS charge_raw_description
    FROM "FinancialTransaction" ft
    JOIN "FinancialTransactionAllocation" fta
      ON fta."transactionId" = ft.id AND ${notDeleted("fta")}
    JOIN "Purchase" p
      ON p.id = fta."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    WHERE ${notDeleted("ft")}
      AND ft."accountId" IN (${accountIdList})
      AND ft."amountMinor" > 0
      AND fta."amountMinor" > 0
      AND p."lifecycleDisposition" = ${activeDisposition}
      AND coalesce(ft."postedDate", ft."transactionDate")
          BETWEEN ${chargeFrom}::date AND ${chargeTo}::date
  `);

  const candidates: RefundPurchaseCandidate[] = candidateRows.rows.map(
    (row) => {
      const chargeAmount = BigInt(row.charge_amount_minor);
      const existingRefund = BigInt(row.existing_refund_minor);
      return {
        purchaseId: row.purchase_id,
        purchaseShortcode: row.purchase_shortcode,
        accountId: row.account_id,
        chargeDate: row.charge_date,
        chargeAmountMinor: chargeAmount,
        remainingChargeMinor: chargeAmount - existingRefund,
        vendorName: row.vendor_name,
        chargeMerchant: row.charge_merchant,
        chargeRawDescription: row.charge_raw_description,
      };
    },
  );

  // Track remaining capacity per Purchase as we match within this sweep so
  // multiple partial refunds never exceed a Purchase's paid charge.
  const remainingByPurchase = new Map<string, bigint>();
  for (const candidate of candidates) {
    const existing = remainingByPurchase.get(candidate.purchaseId);
    if (existing === undefined || candidate.remainingChargeMinor > existing) {
      remainingByPurchase.set(
        candidate.purchaseId,
        candidate.remainingChargeMinor,
      );
    }
  }

  const matches: { txShortcode: string; purchaseShortcode: string }[] = [];
  for (const row of refunds.rows) {
    const amountMinor = BigInt(row.amount_minor);
    const liveCandidates = candidates.map((candidate) => ({
      ...candidate,
      remainingChargeMinor:
        remainingByPurchase.get(candidate.purchaseId) ??
        candidate.remainingChargeMinor,
    }));
    const match = matchRefundToPurchase(
      {
        accountId: row.account_id,
        amountMinor,
        date: row.dt,
        merchant: row.merchant,
        rawDescription: row.raw_description,
      },
      liveCandidates,
    );
    if (match) {
      const prev = remainingByPurchase.get(match.purchaseId) ?? 0n;
      remainingByPurchase.set(match.purchaseId, prev + amountMinor);
      matches.push({
        txShortcode: row.shortcode,
        purchaseShortcode: match.purchaseShortcode,
      });
    }
  }

  let booked = 0;
  let skipped = 0;
  let attempted = 0;
  const actor = systemActor();
  for (const item of matches) {
    if (attempted >= maxBookings) break;
    if (attempted > 0 && stopAtMs !== null && Date.now() >= stopAtMs) break;
    attempted += 1;
    try {
      await bookFinancialTransaction(
        db,
        financialBookingInput.parse({
          transactionId: item.txShortcode,
          purchaseId: item.purchaseShortcode,
          economicRole: "vendor",
          costType: "materials",
          trade: "other",
        }),
        actor,
      );
      booked += 1;
    } catch {
      // SILENT: concurrent booking or validation conflict leaves the refund untouched for a later pass.
      skipped += 1;
    }
  }

  return {
    booked,
    skipped,
    remaining: Math.max(0, matches.length - attempted),
  };
}
