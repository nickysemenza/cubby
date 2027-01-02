import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type FinancialTransactionId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { and, inArray, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  findDuplicatePurchaseCandidates,
  findTwinTransactionConvergenceActions,
  identityPairKey,
  matchRefundToPurchase,
  REFUND_MATCH_WINDOW,
  type PurchaseConvergenceAction,
  PURCHASE_WINDOW_DAYS,
  type RefundPurchaseCandidate,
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
import { existingNeedsYouDedupeKeys } from "~/domains/needs-you/server/repo/needs-you";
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
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { withWriteReceipt } from "~/server/db/write-recorder";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
import { createLogger } from "~/server/observability/log";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

/** Leave headroom before the page deadline so the current merge finishes before placed-fetch timeout. */
const CONVERGE_PAGE_HEADROOM_MS = 5_000;
const DEFAULT_MAX_FINANCE_MERGES = 6;
const DEFAULT_MAX_P2P_BOOKINGS = 8;
const DEFAULT_MAX_REFUND_BOOKINGS = 8;

type PurchaseAutoMerge = PurchaseConvergenceAction;

/** Re-run both directions of uniqueness before folding a provable duplicate pair. */
async function autoMergeDuplicatePurchasePair(
  db: Database,
  action: PurchaseAutoMerge,
  actor: ActorContext,
): Promise<boolean> {
  const settledDate = action.settled.date!;
  const unallocatedDate = action.unallocated.date!;
  const first = settledDate < unallocatedDate ? settledDate : unallocatedDate;
  const last = settledDate > unallocatedDate ? settledDate : unallocatedDate;
  return withMoneyLock(db, async (tx) => {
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
 * Opens the grouped charge-matching card for each empty numbered order without
 * a total that has none for its current digest, and rechecks an open one
 * weekly: what an empty order may take also depends on records outside its
 * digest. Priced-order duplicate pairs belong to the shared Likely duplicates
 * list instead.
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
    next: next ?? (left ? batch.at(-1)!.key : null),
  };
}

/**
 * Bounded catch-up pass over money duplicates. Pass A folds twin
 * FinancialTransactions when an unallocated cross-snapshot copy can merge
 * automatically. Pass B folds provable duplicate Purchases (same normalized
 * order id, or a unique un-edited bank lump paired with an itemized order)
 * through `sameOrder` booking-fold conservation while skipping pairs
 * previously blocked by legacy `duplicate:purchase:` rows or marked distinct.
 * Non-provable Purchase duplicate pairs belong to the shared Likely duplicates
 * list. Empty-order charge cards come last, a few orders per page.
 * `remaining` counts merges and empty orders left for the next page.
 */
async function applySplitOrderPaymentGroup(
  db: Database,
  proposedId: PurchaseId,
  actor: ReturnType<typeof systemActor>,
): Promise<boolean> {
  return withMoneyLock(db, async (tx) => {
    const group = (await splitOrderPayments(tx, proposedId)).find(
      (row) => row.id === proposedId,
    );
    if (!group) return false;
    await withWriteReceipt(
      tx,
      {
        section: "split-order-payments",
        entityKind: "purchase",
        survivorId: group.id,
        donorIds: group.donors.map((row) => row.id),
        actor,
      },
      async () => {
        for (const donor of group.donors) {
          await retireMatchingBankLumpBeforeFold(
            tx,
            group.id,
            donor.id,
            actor,
            { matchTotalMinor: donor.amount },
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
      },
    );
    return true;
  });
}

async function applyTwinTransactionAutoMerge(
  db: Database,
  group: { accountId: string; amount: string },
  keeperId: string,
  loserId: string,
  actor: ReturnType<typeof systemActor>,
): Promise<boolean> {
  return withMoneyLock(db, async (tx) => {
    const [live, liveDistinctPairs] = await Promise.all([
      loadTwinTransactionCandidates(tx, {
        accountId: group.accountId,
        amount: group.amount,
        position: "exact",
      }),
      loadDistinctFinancePairs(tx),
    ]);
    const verified = findTwinTransactionConvergenceActions({
      candidates: live.candidates,
      distinctPairs: liveDistinctPairs,
    }).some(
      (candidate) =>
        candidate.kind === "auto_merge" &&
        candidate.keeperId === keeperId &&
        candidate.loserId === loserId,
    );
    if (!verified) return false;
    await mergeTwinFinancialTransactions(
      tx,
      parseEntityId("financialTransaction", keeperId),
      parseEntityId("financialTransaction", loserId),
      actor,
    );
    return true;
  });
}

function scopedCreditFilterSql(options: {
  transactionIds?: readonly string[];
  dateWindow?: { from: string; to: string };
}) {
  const parts: ReturnType<typeof sql>[] = [];
  if (options.transactionIds?.length) {
    parts.push(sql`ft.id = ANY(${uuidArrayParam(options.transactionIds)})`);
  }
  if (options.dateWindow) {
    parts.push(
      sql`coalesce(ft."postedDate", ft."transactionDate") BETWEEN ${options.dateWindow.from}::date AND ${options.dateWindow.to}::date`,
    );
  }
  return parts.length ? sql`AND (${sql.join(parts, sql` OR `)})` : sql``;
}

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
      applySplitOrderPaymentGroup(db, proposed.id, actor),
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
    await page.attempt("twin", key, () => {
      const row = txById.get(item.keeperId)!;
      return applyTwinTransactionAutoMerge(
        db,
        { accountId: row.accountId, amount: row.amountMinor.toString() },
        item.keeperId,
        item.loserId,
        actor,
      );
    });
  }
  const nextGroup = twinPage?.nextGroup;
  const purchaseMerges =
    nextGroup || page.result().remaining > 0
      ? []
      : findDuplicatePurchaseCandidates({
          purchases: await loadDuplicatePurchaseCandidates(db),
          distinctPairs,
        });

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
      autoMergeDuplicatePurchasePair(db, action, actor),
    );
  }

  const { applied, ...progress } = page.result();
  const converged = {
    merged: applied,
    questionsOpened: 0,
    questionsLeft: false,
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
  if (applied || progress.skipped)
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
  scope:
    | { id: string }
    | {
        after?: string | null;
        transactionIds?: readonly string[];
        dateWindow?: { from: string; to: string };
      },
) {
  const q = repositoryQueries(db);
  const postedStatus = sqlEnumConstant(financialTransactionStatus, "posted");
  const incomeKind = sqlEnumConstant(financialTransactionKind, "income");
  const storedValueKind = sqlEnumConstant(
    financialAccountIdentityKind,
    "stored_value",
  );
  const scopeFilter =
    "id" in scope
      ? sql`AND ft.id = ${scope.id}::uuid`
      : sql`${scopedCreditFilterSql(scope)} ${creditAfter(scope.after)}`;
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
    ${scopeFilter}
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
    transactionIds?: readonly string[];
    dateWindow?: { from: string; to: string };
  } = {},
) {
  const maxBookings = Math.max(
    1,
    Math.min(options.maxBookings ?? DEFAULT_MAX_P2P_BOOKINGS, 50),
  );
  const stopAtMs = options.claim
    ? options.claim.deadline.getTime() - CONVERGE_PAGE_HEADROOM_MS
    : null;
  const inflows = await loadP2pInflows(db, {
    after: options.after,
    transactionIds: options.transactionIds,
    dateWindow: options.dateWindow,
  });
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
    charge_dates: string[];
    charge_amount_minor: string;
    existing_refund_minor: string;
    charge_descriptors: {
      merchant: string | null;
      rawDescription: string | null;
    }[];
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
      chargeDates: row.charge_dates,
      remainingChargeMinor: chargeAmount - existingRefund,
      vendorName: row.vendor_name,
      chargeDescriptors: row.charge_descriptors,
    };
  });
}

type RefundRow = {
  id: string;
  shortcode: string;
  amount_minor: string;
  dt: string;
  merchant: string | null;
  raw_description: string | null;
};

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
    transactionIds?: readonly string[];
    dateWindow?: { from: string; to: string };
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
  const refundScopeSql = scopedCreditFilterSql(options);
  const eligibleRefunds = sql`
    SELECT
      ft.id,
      ft.shortcode,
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
  `;
  const refunds = await q.execute<RefundRow>(sql`
    ${eligibleRefunds}
    ${refundScopeSql}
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
        const lockedRefund = await repositoryQueries(tx).execute<RefundRow>(sql`
          ${eligibleRefunds}
          AND ft.id = ${row.id}::uuid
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

type TargetedFinanceHints = {
  purchaseIds?: readonly PurchaseId[];
  transactionIds?: readonly FinancialTransactionId[];
  vendorIds?: readonly VendorId[];
};

async function convergeTargetedSplitOrderPayments(
  db: Database,
  purchaseIds: readonly string[],
  vendorIds: readonly string[],
  page: ReturnType<typeof financePage>,
  actor: ReturnType<typeof systemActor>,
): Promise<boolean> {
  const q = repositoryQueries(db);
  let incomplete = false;
  const splitTargetIds = new Set<string>();
  const vendorHintSet = new Set<string>(vendorIds);

  if (purchaseIds.length) {
    const { rows: relatedOrders } = await q.execute<{
      id: string;
      vendor_id: string | null;
      date: string | null;
    }>(sql`
      SELECT
        p.id::text AS id,
        p."vendorId"::text AS vendor_id,
        p.date::text AS date
      FROM "Purchase" p
      WHERE ${notDeleted("p")}
        AND p.id = ANY(${uuidArrayParam(purchaseIds)})
    `);
    const purchaseOnlyVendors = new Set<string>();
    const dates: string[] = [];
    for (const row of relatedOrders) {
      splitTargetIds.add(row.id);
      if (row.vendor_id && !vendorHintSet.has(row.vendor_id)) {
        purchaseOnlyVendors.add(row.vendor_id);
      }
      if (row.date) dates.push(row.date);
    }
    if (purchaseOnlyVendors.size && dates.length) {
      dates.sort();
      const minDate = shiftPlainDate(dates[0]!, -14);
      const maxDate = shiftPlainDate(dates.at(-1)!, 14);
      const { rows: sameVendorUnpaid } = await q.execute<{ id: string }>(sql`
        SELECT p.id::text AS id
        FROM "Purchase" p
        WHERE ${notDeleted("p")}
          AND p."vendorId" = ANY(${uuidArrayParam([...purchaseOnlyVendors])})
          AND p.date BETWEEN ${minDate}::date AND ${maxDate}::date
          AND NOT EXISTS (
            SELECT 1 FROM "FinancialTransactionAllocation" fa
            WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
          )
        LIMIT 101
      `);
      if (sameVendorUnpaid.length > 100) incomplete = true;
      for (const row of sameVendorUnpaid.slice(0, 100))
        splitTargetIds.add(row.id);
    }
  }

  if (vendorHintSet.size) {
    const { rows: vendorUnpaid } = await q.execute<{ id: string }>(sql`
      SELECT p.id::text AS id
      FROM "Purchase" p
      WHERE ${notDeleted("p")}
        AND p."vendorId" = ANY(${uuidArrayParam([...vendorHintSet])})
        AND NOT EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
        )
      ORDER BY p.date DESC NULLS LAST, p.id
      LIMIT 101
    `);
    if (vendorUnpaid.length > 100) incomplete = true;
    for (const row of vendorUnpaid.slice(0, 100)) splitTargetIds.add(row.id);
  }

  for (const targetId of splitTargetIds) {
    const proposedList = await splitOrderPayments(
      db,
      parseEntityId("purchase", targetId),
    );
    for (const proposed of proposedList) {
      await page.attempt("split", "1:" + proposed.id, () =>
        applySplitOrderPaymentGroup(db, proposed.id, actor),
      );
    }
  }
  return incomplete;
}

async function convergeTargetedTwinTransactions(
  db: Database,
  transactionIds: readonly string[],
  purchaseIds: readonly string[],
  distinctPairs: Awaited<ReturnType<typeof loadDistinctFinancePairs>>,
  page: ReturnType<typeof financePage>,
  actor: ReturnType<typeof systemActor>,
): Promise<void> {
  if (!transactionIds.length && !purchaseIds.length) return;
  const q = repositoryQueries(db);
  const txGroups = new Map<string, { accountId: string; amount: string }>();
  const { rows: groupRows } = await q.execute<{
    account_id: string;
    amount_minor: string;
  }>(sql`
    SELECT DISTINCT ft."accountId"::text AS account_id, ft."amountMinor"::text AS amount_minor
    FROM "FinancialTransaction" ft
    WHERE ${notDeleted("ft")}
      AND (
        ${transactionIds.length ? sql`ft.id = ANY(${uuidArrayParam(transactionIds)})` : sql`false`}
        OR ${
          purchaseIds.length
            ? sql`EXISTS (
                SELECT 1 FROM "FinancialTransactionAllocation" fa
                WHERE fa."transactionId" = ft.id
                  AND fa."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
                  AND ${notDeleted("fa")}
              )`
            : sql`false`
        }
      )
  `);
  for (const row of groupRows) {
    txGroups.set(`${row.account_id}:${row.amount_minor}`, {
      accountId: row.account_id,
      amount: row.amount_minor,
    });
  }

  for (const group of txGroups.values()) {
    const twinPage = await loadTwinTransactionCandidates(db, {
      accountId: group.accountId,
      amount: group.amount,
      position: "exact",
    });
    const twinActions = findTwinTransactionConvergenceActions({
      candidates: twinPage.candidates,
      distinctPairs,
    });
    for (const action of twinActions) {
      if (action.kind !== "auto_merge") continue;
      await page.attempt(
        "twin",
        `2:${group.accountId}:${group.amount}:${action.keeperId}:${action.loserId}`,
        () =>
          applyTwinTransactionAutoMerge(
            db,
            group,
            action.keeperId,
            action.loserId,
            actor,
          ),
      );
    }
  }
}

async function convergeTargetedDuplicatePurchases(
  db: Database,
  purchaseWindowIds: ReadonlySet<string>,
  distinctPairs: Awaited<ReturnType<typeof loadDistinctFinancePairs>>,
  page: ReturnType<typeof financePage>,
  actor: ReturnType<typeof systemActor>,
): Promise<void> {
  if (!purchaseWindowIds.size) return;
  const q = repositoryQueries(db);
  const vendorRole = sqlEnumConstant(expenseEconomicRoleSchema, "vendor");
  const { rows: pWindows } = await q.execute<{
    date: string | null;
    total_minor: string | null;
  }>(sql`
    SELECT
      p.date::text AS date,
      coalesce(
        p."statedTotalMinor",
        (
          SELECT sum(e."costMinor")
          FROM "Expense" e
          WHERE e."purchaseId" = p.id
            AND ${notDeleted("e")}
            AND ${sql.raw(actualExpenseSql("e"))}
            AND e."economicRole" = ${vendorRole}
        )
      )::text AS total_minor
    FROM "Purchase" p
    WHERE p.id = ANY(${uuidArrayParam([...purchaseWindowIds])})
      AND ${notDeleted("p")}
      AND p.date IS NOT NULL
  `);
  const seenWindows = new Set<string>();
  const purchaseMerges: PurchaseAutoMerge[] = [];
  const seenMergeKeys = new Set<string>();
  for (const win of pWindows) {
    if (!win.date || !win.total_minor) continue;
    const total = BigInt(win.total_minor);
    if (total <= 0n) continue;
    const from = shiftPlainDate(win.date, -PURCHASE_WINDOW_DAYS);
    const to = shiftPlainDate(win.date, PURCHASE_WINDOW_DAYS);
    const windowKey = `${total}:${from}:${to}`;
    if (seenWindows.has(windowKey)) continue;
    seenWindows.add(windowKey);
    const candidates = await loadDuplicatePurchaseCandidates(db, {
      total,
      from,
      to,
    });
    for (const action of findDuplicatePurchaseCandidates({
      purchases: candidates,
      distinctPairs,
    })) {
      if (action.kind !== "auto_merge") continue;
      const key = `duplicate:purchase:${identityPairKey("purchase", action.settled.id, action.unallocated.id)}`;
      if (!seenMergeKeys.has(key)) {
        seenMergeKeys.add(key);
        purchaseMerges.push(action);
      }
    }
  }
  const previouslyBlocked = await existingNeedsYouDedupeKeys(
    db,
    purchaseMerges.map(
      (action) =>
        `duplicate:purchase:${identityPairKey("purchase", action.settled.id, action.unallocated.id)}`,
    ),
  );
  for (const action of purchaseMerges) {
    const dedupeKey = `duplicate:purchase:${identityPairKey("purchase", action.settled.id, action.unallocated.id)}`;
    if (previouslyBlocked.has(dedupeKey)) continue;
    await page.attempt("purchase", PURCHASE_STAGE + dedupeKey, () =>
      autoMergeDuplicatePurchasePair(db, action, actor),
    );
  }
}

async function drainTargetedCreditPages(
  runPage: (after: string | undefined) => Promise<{
    booked: number;
    next: string | null;
  }>,
  stopAtMs: number | null,
): Promise<{ booked: number; incomplete: boolean }> {
  let booked = 0;
  let after: string | undefined;
  for (let i = 0; i < 10; i += 1) {
    if (stopAtMs !== null && Date.now() >= stopAtMs) {
      return { booked, incomplete: true };
    }
    const pageResult = await runPage(after);
    booked += pageResult.booked;
    if (!pageResult.next) return { booked, incomplete: false };
    after = pageResult.next;
  }
  return { booked, incomplete: Boolean(after) };
}

async function convergeTargetedCredits(
  db: Database,
  purchaseWindowIds: ReadonlySet<string>,
  transactionIds: readonly string[],
  claim: Pick<DirectPageClaim, "deadline"> | undefined,
  stopAtMs: number | null,
): Promise<{ booked: number; incomplete: boolean }> {
  if (!purchaseWindowIds.size && !transactionIds.length) {
    return { booked: 0, incomplete: false };
  }
  const q = repositoryQueries(db);
  const purchaseDates: string[] = [];
  if (purchaseWindowIds.size) {
    const { rows: dateRows } = await q.execute<{
      purchase_date: string | null;
      tx_date: string | null;
    }>(sql`
      SELECT DISTINCT
        p.date::text AS purchase_date,
        coalesce(ft."postedDate", ft."transactionDate")::text AS tx_date
      FROM "Purchase" p
      LEFT JOIN "FinancialTransactionAllocation" fa
        ON fa."purchaseId" = p.id AND ${notDeleted("fa")}
      LEFT JOIN "FinancialTransaction" ft
        ON ft.id = fa."transactionId" AND ${notDeleted("ft")}
      WHERE p.id = ANY(${uuidArrayParam([...purchaseWindowIds])})
    `);
    for (const row of dateRows) {
      if (row.purchase_date) purchaseDates.push(row.purchase_date);
      if (row.tx_date) purchaseDates.push(row.tx_date);
    }
    purchaseDates.sort();
  }
  const p2pDateWindow = purchaseDates.length
    ? {
        from: shiftPlainDate(
          purchaseDates[0]!,
          -P2P_REIMBURSEMENT_MATCH_WINDOW.daysAfter,
        ),
        to: shiftPlainDate(
          purchaseDates.at(-1)!,
          P2P_REIMBURSEMENT_MATCH_WINDOW.daysBefore,
        ),
      }
    : undefined;
  const refundDateWindow = purchaseDates.length
    ? {
        from: shiftPlainDate(purchaseDates[0]!, -REFUND_MATCH_WINDOW.daysAfter),
        to: shiftPlainDate(
          purchaseDates.at(-1)!,
          REFUND_MATCH_WINDOW.daysBefore,
        ),
      }
    : undefined;

  let booked = 0;
  let incomplete = false;
  const creditRunners = [
    { window: p2pDateWindow, run: convergeP2pReimbursementsPage },
    { window: refundDateWindow, run: convergeRefundsPage },
  ];
  for (const { window, run } of creditRunners) {
    if (!transactionIds.length && !window) continue;
    const result = await drainTargetedCreditPages(
      (after) => run(db, { claim, after, transactionIds, dateWindow: window }),
      stopAtMs,
    );
    booked += result.booked;
    if (result.incomplete) incomplete = true;
  }
  return { booked, incomplete };
}

/**
 * Targeted equivalent of `convergeFinanceDuplicatesPage`,
 * `convergeP2pReimbursementsPage`, and `convergeRefundsPage` for changed
 * Purchases, FinancialTransactions, or Vendors.
 */
export async function convergeTargetedFinance(
  db: Database,
  hints: TargetedFinanceHints,
  claim?: Pick<DirectPageClaim, "deadline">,
): Promise<{
  merged: number;
  booked: number;
  questionsOpened: number;
  incomplete: boolean;
}> {
  const purchaseIds = [...new Set(hints.purchaseIds ?? [])];
  const transactionIds = [...new Set(hints.transactionIds ?? [])];
  const vendorIds = [...new Set(hints.vendorIds ?? [])];
  if (!purchaseIds.length && !transactionIds.length && !vendorIds.length) {
    return { merged: 0, booked: 0, questionsOpened: 0, incomplete: false };
  }

  const stopAtMs = claim
    ? claim.deadline.getTime() - CONVERGE_PAGE_HEADROOM_MS
    : null;
  const actor = systemActor();
  const q = repositoryQueries(db);

  // Always dismiss stale finance questions when finance records change or delete.
  await dismissStaleDuplicatePurchaseQuestions(db);
  await dismissStaleGroupedDuplicateSettlementReviews(db);

  const page = financePage(DEFAULT_MAX_FINANCE_MERGES, stopAtMs);
  let incomplete = await convergeTargetedSplitOrderPayments(
    db,
    purchaseIds,
    vendorIds,
    page,
    actor,
  );

  const distinctPairs = await loadDistinctFinancePairs(db);
  await convergeTargetedTwinTransactions(
    db,
    transactionIds,
    purchaseIds,
    distinctPairs,
    page,
    actor,
  );

  const purchaseWindowIds = new Set<string>(purchaseIds);
  if (transactionIds.length) {
    const { rows: allocRows } = await q.execute<{ purchase_id: string }>(sql`
      SELECT DISTINCT fa."purchaseId"::text AS purchase_id
      FROM "FinancialTransactionAllocation" fa
      WHERE fa."transactionId" = ANY(${uuidArrayParam(transactionIds)})
        AND ${notDeleted("fa")}
    `);
    for (const row of allocRows) purchaseWindowIds.add(row.purchase_id);
  }
  await convergeTargetedDuplicatePurchases(
    db,
    purchaseWindowIds,
    distinctPairs,
    page,
    actor,
  );

  // 3b. Grouped duplicate-settlement review cards for changed Purchases.
  let questionsOpened = 0;
  for (const orderId of purchaseWindowIds) {
    if (stopAtMs !== null && Date.now() >= stopAtMs) {
      incomplete = true;
      break;
    }
    const opened = await openGroupedDuplicateSettlementReview(
      db,
      parseEntityId("purchase", orderId),
    );
    if (opened.kind === "review_opened" && opened.opened) questionsOpened += 1;
  }

  const credits = await convergeTargetedCredits(
    db,
    purchaseWindowIds,
    transactionIds,
    claim,
    stopAtMs,
  );
  if (credits.incomplete) incomplete = true;

  const pageResult = page.result();
  if (pageResult.remaining > 0) incomplete = true;

  return {
    merged: pageResult.applied,
    booked: credits.booked,
    questionsOpened,
    incomplete,
  };
}
