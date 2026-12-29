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
import { and, inArray, sql } from "drizzle-orm";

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
  PURCHASE_WINDOW_DAYS,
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
  dismissStaleGroupedDuplicateSettlementReviews,
  groupedDuplicateDedupeKey,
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
import { expense } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import type { NeedsYouQuestionAction } from "~/server/db/tables/needs-you";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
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

/** Re-run both directions of uniqueness before folding or asking about a conflict. */
async function autoMergeDuplicatePurchasePair(
  db: Database,
  action: PurchaseAutoMerge,
  actor: ActorContext,
  onConflict: (action: PurchaseAutoMerge) => void,
): Promise<boolean> {
  const settledDate = action.settled.date!;
  const unallocatedDate = action.unallocated.date!;
  const first = settledDate < unallocatedDate ? settledDate : unallocatedDate;
  const last = settledDate > unallocatedDate ? settledDate : unallocatedDate;
  let verified: PurchaseAutoMerge | undefined;
  try {
    return await withMoneyLock(db, async (tx) => {
      const [purchases, distinctPairs] = await Promise.all([
        loadDuplicatePurchaseCandidates(tx, {
          total: action.settled.statedTotalMinor,
          from: shiftPlainDate(first, -PURCHASE_WINDOW_DAYS),
          to: shiftPlainDate(last, PURCHASE_WINDOW_DAYS),
        }),
        loadDistinctFinancePairs(tx),
      ]);
      const live = findDuplicatePurchaseCandidates({
        purchases,
        distinctPairs,
      }).find(
        (match): match is PurchaseAutoMerge =>
          match.kind === "auto_merge" &&
          match.settled.id === action.settled.id &&
          match.unallocated.id === action.unallocated.id &&
          match.reason === action.reason,
      );
      if (!live) return false;
      // The bounded scan covers competitors within two days of the original
      // dates. A changed date can move its matching window outside the scan.
      if (
        live.settled.date !== settledDate ||
        live.unallocated.date !== unallocatedDate
      ) {
        return false;
      }
      verified = live;
      await foldPurchasePair(tx, {
        primary: {
          ...live.settled,
          id: parseEntityId("purchase", live.settled.id),
        },
        secondary: {
          ...live.unallocated,
          id: parseEntityId("purchase", live.unallocated.id),
        },
        actor,
      });
      return true;
    });
  } catch (error) {
    const appError = appErrorFromUnknown(error);
    // assertBookingFolds reports its reviewable conflicts with this prefix.
    if (
      verified &&
      verified.unallocated.statedTotalMinor >= DUPLICATE_PURCHASE_FLOOR_MINOR &&
      appError?.reason === "CONSTRAINT_VIOLATION" &&
      appError.message.startsWith(
        "Purchase bookings require review before merging:\n",
      )
    ) {
      onConflict(verified);
    }
    throw error;
  }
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
    try {
      if (await apply()) {
        applied++;
        return;
      }
    } catch (error) {
      const reason = appErrorFromUnknown(error)?.reason;
      const orderCardCheckViolation =
        kind === "order_card" && findPgError(error)?.code === "23514";
      if (
        reason !== "CONSTRAINT_VIOLATION" &&
        reason !== "REFERENCED_RECORD_MISSING" &&
        reason !== "PURCHASE_MERGE_ORDER_COLLISION" &&
        reason !== "PURCHASE_MERGE_VENDOR_MISMATCH" &&
        reason !== "RECORD_ABSORBED" &&
        !orderCardCheckViolation
      )
        throw error;
      skipped++;
      log.warn("finance_candidate_refused", {
        kind,
        candidate: digestValue({ key }),
        error,
      });
      return;
    }
    skipped++;
    log.warn("finance_candidate_refused", {
      kind,
      candidate: digestValue({ key }),
      reason: "stale",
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

const TWIN_STAGE = "2:";
const PURCHASE_STAGE = "3:";
const ORDER_CARD_STAGE = "4:";

const twinGroupKey = (accountId: string, amount: bigint) =>
  TWIN_STAGE + accountId + ":" + amount.toString().padStart(19, "0");

/** Rehearsed presses one page may run; each is a whole reconcile, rolled back. */
const ORDER_CARD_PAGE_PRESSES = 6;
const ORDER_CARD_RECHECK_MS = 7 * 86_400_000;

/**
 * Opens the grouped duplicate-settlement card of each unsettled order that has
 * none for its current digest, and rechecks an open one weekly: what an empty
 * order may take also depends on records outside its digest.
 */
async function openOrderCardsPage(
  db: Database,
  after: string,
  maxOrders: number,
  stopAtMs: number | null,
) {
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(db);
  const cardKey = (group: (typeof groups)[number]) =>
    groupedDuplicateDedupeKey(group.orderUuid, group.item.reviewDigest);
  const current = await existingNeedsYouDedupeKeys(
    db,
    groups.map(cardKey),
    new Date(Date.now() - ORDER_CARD_RECHECK_MS),
  );
  const pending = pendingPairs(
    groups.filter((group) => !current.has(cardKey(group))),
    (group) => ORDER_CARD_STAGE + group.orderUuid,
    after,
  );
  let presses = 0;
  const cut = pending.findIndex(({ item: group }, index) => {
    presses += group.isEmpty ? group.item.candidates.length : 1;
    return (
      index > 0 && (index >= maxOrders || presses > ORDER_CARD_PAGE_PRESSES)
    );
  });
  const batch = cut < 0 ? pending : pending.slice(0, cut);
  const page = financePage(batch.length, stopAtMs);
  let questionsOpened = 0;
  for (const { item: group, key } of batch) {
    await page.attempt("order_card", key, async () => {
      const opened = await openGroupedDuplicateSettlementReview(
        db,
        group.orderUuid,
        { group },
      );
      if (opened.kind === "review_opened" && opened.opened)
        questionsOpened += 1;
      return true;
    });
  }
  const { skipped, remaining, next } = page.result();
  const left = pending.length - batch.length;
  return {
    merged: 0,
    questionsOpened,
    questionsLeft: false,
    skipped,
    remaining: remaining + left,
    next: next ?? (left ? (batch.at(-1)?.key ?? null) : null),
  };
}

/**
 * Bounded catch-up pass over money duplicates. Pass A folds twin
 * FinancialTransactions: an unallocated cross-snapshot copy merges
 * automatically, any other pair asks. Pass B folds provable duplicate
 * Purchases (same normalized order id, or a unique un-edited bank lump paired
 * with an itemized order) through `sameOrder` booking-fold conservation, and
 * asks about every other pair (or any pair whose fold reports a conflict).
 * Each run opens only questions never asked before, so repeated sweeps are
 * idempotent and later sweeps reach the rest. The order cards come last, a few
 * orders per page. `remaining` counts merges and orders left for the next
 * page; `questionsLeft` says the question cap was reached, so a later sweep has
 * to look again even if nothing changes.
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
  if (options.after?.startsWith(ORDER_CARD_STAGE))
    return openOrderCardsPage(db, options.after, maxQuestions, stopAtMs);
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
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Split payment still has a live bank expense.",
          );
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
  const after = options.after;
  const [, accountId, amount, twinPosition] = after?.split(":") ?? [];
  const twinCursor =
    after?.startsWith(TWIN_STAGE) &&
    accountId &&
    amount &&
    /^\d{19}$/u.test(amount) &&
    twinPosition
      ? {
          accountId,
          amount,
          position:
            twinPosition === "~" ? ("after" as const) : ("from" as const),
        }
      : undefined;
  const purchaseStage = after?.startsWith(PURCHASE_STAGE);
  const [distinctPairs, twinPage] = await Promise.all([
    loadDistinctFinancePairs(db),
    purchaseStage ? null : loadTwinTransactionCandidates(db, twinCursor),
  ]);
  const transactions = twinPage?.candidates ?? [];
  const txById = new Map(transactions.map((row) => [row.id, row]));
  const twinActions = findTwinTransactionConvergenceActions({
    candidates: transactions,
    distinctPairs,
  });
  const questions = twinActions.flatMap((action) =>
    action.kind === "open_question" ? [twinQuestion(action)] : [],
  );
  const twinMerges = twinActions.flatMap((action) =>
    action.kind === "auto_merge" ? [action] : [],
  );
  for (const { item, key } of pendingPairs(
    twinMerges,
    ({ keeperId, loserId }) => {
      const row = txById.get(keeperId)!;
      return (
        twinGroupKey(row.accountId, row.amountMinor) +
        ":" +
        keeperId +
        ":" +
        loserId
      );
    },
    twinCursor ? after : undefined,
  )) {
    await page.attempt("twin", key, () =>
      withMoneyLock(db, async (tx) => {
        const row = txById.get(item.keeperId)!;
        const [live, liveDistinctPairs] = await Promise.all([
          loadTwinTransactionCandidates(tx, {
            accountId: row.accountId,
            amount: row.amountMinor.toString(),
            position: "exact",
          }),
          loadDistinctFinancePairs(tx),
        ]);
        const verified = findTwinTransactionConvergenceActions({
          candidates: live.candidates,
          distinctPairs: liveDistinctPairs,
        }).some(
          (action) =>
            action.kind === "auto_merge" &&
            action.keeperId === item.keeperId &&
            action.loserId === item.loserId,
        );
        if (!verified) return false;
        await mergeTwinFinancialTransactions(
          tx,
          item.keeperId,
          item.loserId,
          actor,
        );
        return true;
      }),
    );
  }
  const nextGroup = twinPage?.nextGroup;
  const purchaseActions =
    nextGroup || page.result().remaining > 0
      ? []
      : findDuplicatePurchaseCandidates({
          purchases: await loadDuplicatePurchaseCandidates(db),
          distinctPairs,
        });
  const purchaseMerges = purchaseActions.flatMap((action) =>
    action.kind === "auto_merge" ? [action] : [],
  );
  questions.push(
    ...purchaseActions.flatMap((action) =>
      action.kind === "open_question" ? [purchaseQuestion(action)] : [],
    ),
  );

  const purchaseMergeDedupeKey = (action: PurchaseAutoMerge) =>
    `duplicate:purchase:${identityPairKey("purchase", action.settled.id, action.unallocated.id)}`;
  const previouslyBlockedPurchases = await existingNeedsYouDedupeKeys(
    db,
    purchaseMerges.map(purchaseMergeDedupeKey),
  );
  const runnablePurchaseMerges = purchaseMerges.filter(
    (action) => !previouslyBlockedPurchases.has(purchaseMergeDedupeKey(action)),
  );

  for (const { item: action, key } of pendingPairs(
    runnablePurchaseMerges,
    (row) => PURCHASE_STAGE + purchaseMergeDedupeKey(row),
    options.after,
  )) {
    await page.attempt("purchase", key, () =>
      autoMergeDuplicatePurchasePair(db, action, actor, (verified) =>
        questions.push(purchaseQuestion(verified)),
      ),
    );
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

  const { applied, ...progress } = page.result();
  const converged = {
    merged: applied,
    questionsOpened,
    questionsLeft: questionsOpened >= maxQuestions,
    ...progress,
  };
  if (progress.next) return converged;
  if (nextGroup) {
    return {
      ...converged,
      next: twinGroupKey(nextGroup.accountId, nextGroup.amount) + ":~",
    };
  }
  if (maxQuestions === 0) return converged;
  // Cards share a page only with earlier stages that found nothing to do.
  if (applied || progress.skipped || questionsOpened)
    return { ...converged, next: ORDER_CARD_STAGE };
  return openOrderCardsPage(db, ORDER_CARD_STAGE, maxQuestions, stopAtMs);
}

type CreditRow = { id: string; dt: string };
const creditKey = (row: CreditRow) => row.dt + ":" + row.id;
const CREDIT_PAGE_SIZE = 200;

// Same order as both credit queries, including ties on the posting date.
function creditAfter(after?: string | null) {
  if (!after) return sql``;
  const [date, id] = after.split(":");
  return sql`AND (coalesce(ft."postedDate",ft."transactionDate") < ${date}::date
    OR (coalesce(ft."postedDate",ft."transactionDate") = ${date}::date AND ft.id > ${id}::uuid))`;
}

function creditPageResult(
  rows: readonly CreditRow[],
  page: ReturnType<typeof financePage>,
) {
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

async function loadP2pInflows(
  db: Database,
  scope: { id: string } | { after?: string | null },
) {
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const incomeKind = sqlEnumConstant(financialTransactionKind, "income");
  const storedValueKind = sqlEnumConstant(
    financialAccountIdentityKind,
    "stored_value",
  );
  const { rows } = await q.execute<{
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
      AND ft."ledgerTransferId" IS NULL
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
    ${"id" in scope ? sql`AND ft.id = ${scope.id}::uuid` : creditAfter(scope.after)}
    ORDER BY coalesce(ft."postedDate", ft."transactionDate") DESC, ft.id
    LIMIT ${"id" in scope ? 1 : CREDIT_PAGE_SIZE}
  `);
  return rows;
}

async function loadP2pPurchaseCandidates(
  db: Database,
  from: string,
  to: string,
): Promise<P2pReimbursementPurchaseCandidate[]> {
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const chargeKinds = sqlEnumList(financialTransactionKind, [
    "purchase",
    "adjustment",
  ]);
  const vendorRole = sqlEnumConstant(expenseEconomicRoleSchema, "vendor");
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
  const purchaseFrom = shiftPlainDate(
    from,
    -P2P_REIMBURSEMENT_MATCH_WINDOW.daysBefore,
  );
  const purchaseTo = shiftPlainDate(
    to,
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
        JOIN "FinancialTransaction" charge ON charge.id = fta."transactionId"
        WHERE fta."purchaseId" = p.id AND ${notDeleted("fta")}
          AND fta."amountMinor" > 0
          AND ${notDeleted("charge")}
          AND charge.status = ${postedStatus}
          AND charge.kind IN (${chargeKinds})
          AND charge."amountMinor" > 0
          AND charge."ledgerTransferId" IS NULL
      )
    GROUP BY p.id, v.name
    HAVING coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0) > 0
  `);
  return candidateRows.rows.map((row) => ({
    id: row.id,
    shortcode: row.shortcode,
    date: row.date,
    vendorName: row.vendor_name,
    displayLabel: row.display_label,
    vendorTotalMinor: BigInt(row.vendor_total_minor),
  }));
}

function matchP2pInflow(
  row: Awaited<ReturnType<typeof loadP2pInflows>>[number],
  candidates: readonly P2pReimbursementPurchaseCandidate[],
) {
  return matchP2pReimbursementToPurchase(
    {
      amountMinor: BigInt(row.amount_minor),
      date: row.dt,
      merchant: row.merchant,
      rawDescription: row.raw_description,
      notes: row.notes,
    },
    candidates,
  );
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
  const inflows = await loadP2pInflows(db, { after: options.after });
  const page = financePage(maxBookings, stopAtMs);
  if (inflows.length === 0) return creditPageResult(inflows, page);

  const candidates = await loadP2pPurchaseCandidates(
    db,
    inflows.at(-1)!.dt,
    inflows[0]!.dt,
  );
  const actor = systemActor();
  for (const row of inflows) {
    const match = matchP2pInflow(row, candidates);
    if (!match) continue;
    await page.attempt("reimbursement", creditKey(row), () =>
      withMoneyLock(db, async (tx) => {
        const [liveInflow] = await loadP2pInflows(tx, { id: row.id });
        if (!liveInflow) return false;
        const liveCandidates = await loadP2pPurchaseCandidates(
          tx,
          liveInflow.dt,
          liveInflow.dt,
        );
        const liveMatch = matchP2pInflow(liveInflow, liveCandidates);
        if (liveMatch?.purchaseShortcode !== match.purchaseShortcode)
          return false;

        await bookFinancialTransaction(
          tx,
          financialBookingInput.parse({
            transactionId: liveInflow.shortcode,
            purchaseId: liveMatch.purchaseShortcode,
            economicRole: "reimbursement",
            costType: "services",
            trade: "other",
          }),
          actor,
        );
        return true;
      }),
    );
  }
  return creditPageResult(inflows, page);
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

  return creditPageResult(refunds.rows, page);
}
