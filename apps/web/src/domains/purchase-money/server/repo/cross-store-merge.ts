import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import type {
  ExpenseId,
  FinancialTransactionId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { identitySubjectPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { isInvalidLinkedSettlement } from "~/domains/financial-transaction/server/policy/recorded-spending";
import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { loadDistinctFinancePairs } from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import { restoreSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { refuseSettlementConflictsFor } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  planCrossStoreSettlement,
  verifyBankOnlyDonor,
  verifyCrossStoreKeeper,
} from "~/domains/purchase-money/server/policy/cross-store-merge";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { appendOrderPayments } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  internalStep,
  purchaseIdsWithAcceptedOrderSource,
  softDeleteEntityRows,
} from "~/domains/purchase-money/server/repo/purchase-event-helpers";
import {
  hasUnsupportedDonorDependencies,
  loadProtectedExpenseIds,
  refundPairedGraphIds,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  applySettlementAdjustment,
  readSettlementAdjustmentExpenseId,
} from "~/domains/purchase-money/server/repo/settlement-adjustment";
import { readBookingLineFacts } from "~/domains/purchase/server/repo/booking-fold-lines";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

type Queries = ReturnType<typeof repositoryQueries>;
type AcceptedObs = typeof sourceOrderObservation.$inferSelect;

async function readLinkedAllocations(
  q: Queries,
  purchaseIds: readonly PurchaseId[],
) {
  if (!purchaseIds.length) return [];
  return q
    .select({
      allocation: financialTransactionAllocation,
      transaction: {
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        kind: financialTransaction.kind,
        status: financialTransaction.status,
        amount: financialTransaction.amount,
        postedDate: financialTransaction.postedDate,
        transactionDate: financialTransaction.transactionDate,
        ledgerTransferId: financialTransaction.ledgerTransferId,
        deletedAt: financialTransaction.deletedAt,
      },
      account: {
        kind: sql<string>`${financialAccount.identity}->>'kind'`,
        deletedAt: financialAccount.deletedAt,
      },
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
        notDeleted(financialTransactionAllocation),
      ),
    );
}

async function readTxAllocStats(
  q: Queries,
  txIds: readonly FinancialTransactionId[],
) {
  const stats = new Map<string, { count: number; totalMinor: bigint }>();
  if (!txIds.length) return stats;
  const rows = await q
    .select({
      transactionId: financialTransactionAllocation.transactionId,
      amountMinor: financialTransactionAllocation.amountMinor,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [...txIds]),
        notDeleted(financialTransactionAllocation),
      ),
    );
  for (const r of rows) {
    const s = stats.get(r.transactionId) ?? { count: 0, totalMinor: 0n };
    s.count += 1;
    s.totalMinor += r.amountMinor;
    stats.set(r.transactionId, s);
  }
  return stats;
}

type VerifiedCrossStoreMerge = {
  donorStatus: Map<
    PurchaseId,
    {
      verifiedBankOnly: boolean;
      /** Holds only bank charges, whether or not they passed verification. */
      holdsOnlyCharges: boolean;
      refusalReason?: string;
    }
  >;
  keeperIsBankOnly: boolean;
  keeperOrderRefusalReason?: string;
  retireExpenseIds: ExpenseId[];
  clearMerchantConfirmationIds: string[];
};

function summarizeStoredValueEvidence(
  purchaseId: PurchaseId,
  acceptedObs: readonly AcceptedObs[],
  evidenceRows: readonly (typeof purchasePaymentEvidence.$inferSelect)[],
) {
  const obsIds = new Set(acceptedObs.map((o) => o.id));
  const own = evidenceRows.filter(
    (r) =>
      r.purchaseId === purchaseId ||
      (r.orderObservationId !== null && obsIds.has(r.orderObservationId)),
  );
  const bySource = new Map<string, bigint>();
  // Legacy rows without an observation group by sourceClaimId so two legacy
  // sources reporting the same gift card never sum into double payment.
  for (const r of own) {
    if (
      r.orderObservationId === null &&
      r.tender === "stored_value" &&
      r.amountMinor > 0n
    ) {
      const key = r.sourceClaimId ? `claim:${r.sourceClaimId}` : "direct";
      bySource.set(key, (bySource.get(key) ?? 0n) + r.amountMinor);
    }
  }

  const observationsToPublish: AcceptedObs[] = [];
  for (const obs of acceptedObs) {
    const persisted = own.filter(
      (r) =>
        r.orderObservationId === obs.id &&
        r.tender === "stored_value" &&
        r.amountMinor > 0n,
    );
    if (persisted.length > 0) {
      bySource.set(
        `obs:${obs.id}`,
        sumMinor(persisted.map((r) => r.amountMinor)),
      );
      continue;
    }
    const candidate = obs.extraction.candidate;
    if (candidate?.currency === "USD") {
      const stored = (candidate.payments ?? []).filter(
        (p) => p.tender === "stored_value" && p.amount > 0,
      );
      if (stored.length > 0) {
        bySource.set(
          `obs:${obs.id}`,
          sumMinor(stored.map((p) => moneyToMinor(p.amount))),
        );
        observationsToPublish.push(obs);
      }
    }
  }
  const distinct = [...new Set(bySource.values())];
  return distinct.length > 1
    ? { recordedMinor: 0n, conflicting: true, observationsToPublish: [] }
    : {
        recordedMinor: distinct[0] ?? 0n,
        conflicting: false,
        observationsToPublish,
      };
}

/** Step 1: verify keeper is a proven active order and each cross-store donor is bank-only. */
export async function inspectCrossStoreMerge(
  db: Database,
  keeper: { id: PurchaseId; shortcode: string; vendorId: VendorId },
  allLoserIds: readonly PurchaseId[],
  crossStoreDonorIds: readonly PurchaseId[],
): Promise<VerifiedCrossStoreMerge> {
  const scopeIds = [keeper.id, ...crossStoreDonorIds];
  const q = repositoryQueries(db);

  const [
    purchaseRows,
    scopeExpenses,
    scopeAllocs,
    acceptedSourceIds,
    distinctPairs,
  ] = await Promise.all([
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        lifecycleDisposition: purchase.lifecycleDisposition,
      })
      .from(purchase)
      .where(and(inArray(purchase.id, scopeIds), notDeleted(purchase))),
    q
      .select()
      .from(expense)
      .where(and(inArray(expense.purchaseId, scopeIds), notDeleted(expense))),
    readLinkedAllocations(q, scopeIds),
    purchaseIdsWithAcceptedOrderSource(db, scopeIds),
    loadDistinctFinancePairs(db),
  ]);

  const donorExpenses = scopeExpenses.filter((e) => e.purchaseId !== keeper.id);
  const donorExpenseIds = donorExpenses.map((e) => e.id);
  const donorAllocs = scopeAllocs.filter(
    (a) => a.allocation.purchaseId !== keeper.id,
  );
  const donorTxIds = uniq(donorAllocs.map((a) => a.transaction.id));

  const [protectedIds, donorLineFacts, txStats, depPairs] = await Promise.all([
    loadProtectedExpenseIds(db, donorExpenseIds),
    readBookingLineFacts(q, donorExpenseIds, [...crossStoreDonorIds]),
    readTxAllocStats(q, donorTxIds),
    Promise.all(
      crossStoreDonorIds.map(
        async (id) =>
          [
            id,
            await hasUnsupportedDonorDependencies(
              db,
              [id],
              donorExpenses.filter((e) => e.purchaseId === id).map((e) => e.id),
            ),
          ] as const,
      ),
    ),
  ]);

  const depFlags = new Map<PurchaseId, boolean>(depPairs);
  const keeperTxIds = new Set(
    scopeAllocs
      .filter((a) => a.allocation.purchaseId === keeper.id)
      .map((a) => a.transaction.id),
  );
  const keeperSubj = `purchase:${keeper.id}`;

  const keeperRow = purchaseRows.find((r) => r.id === keeper.id);
  if (!keeperRow) {
    throw new Error(
      `The surviving Purchase ${keeper.id} is deleted or unavailable.`,
    );
  }
  const keeperExpenses = scopeExpenses.filter(
    (e) => e.purchaseId === keeper.id,
  );
  const keeperHasItemizedLines = keeperExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  const keeperIsBankOnly =
    keeperRow.orderId === null &&
    !acceptedSourceIds.has(keeper.id) &&
    !keeperHasItemizedLines &&
    keeperTxIds.size > 0;
  const sameStoreOnly = purchaseRows.every(
    (r) => r.vendorId === keeper.vendorId,
  );
  const keeperCheck = verifyCrossStoreKeeper({
    ...keeperRow,
    hasAcceptedOrderSource: acceptedSourceIds.has(keeper.id),
    sameStoreOnly,
    hasItemizedLines: keeperHasItemizedLines,
    retainedVendorExpenses: keeperExpenses.filter(
      (e) => !e.future && e.economicRole === "vendor",
    ),
  });

  const donorStatus: VerifiedCrossStoreMerge["donorStatus"] = new Map();
  const retireExpenseIds: ExpenseId[] = [];
  for (const donorId of crossStoreDonorIds) {
    const row = purchaseRows.find((r) => r.id === donorId);
    if (!row) {
      throw new Error(`Donor Purchase ${donorId} is deleted or unavailable.`);
    }
    const ownExpenses = donorExpenses.filter((e) => e.purchaseId === donorId);
    const ownAllocs = donorAllocs.filter(
      (a) => a.allocation.purchaseId === donorId,
    );
    const donorSubj = `purchase:${donorId}`;
    const otherLoserIds = allLoserIds.filter((id) => id !== donorId);
    const otherDonorTxIds = donorAllocs
      .filter((a) => a.allocation.purchaseId !== donorId)
      .map((a) => a.transaction.id);

    const check = verifyBankOnlyDonor({
      ...row,
      keeperShortcode: keeper.shortcode,
      hasAcceptedOrderSource: acceptedSourceIds.has(donorId),
      isMarkedDistinctFromKeeper: distinctPairs.has(
        identitySubjectPairKey(keeperSubj, donorSubj),
      ),
      isMarkedDistinctFromOtherDonor: otherLoserIds.some((otherId) =>
        distinctPairs.has(
          identitySubjectPairKey(donorSubj, `purchase:${otherId}`),
        ),
      ),
      hasUnsupportedDependencies: depFlags.get(donorId) ?? false,
      allocations: ownAllocs.map((a) => {
        const stats = txStats.get(a.transaction.id) ?? {
          count: 0,
          totalMinor: 0n,
        };
        const txSubj = `financialTransaction:${a.transaction.id}`;
        return {
          amountMinor: a.allocation.amountMinor,
          transaction: a.transaction,
          account: a.account,
          txAllocationCount: stats.count,
          txAllocationTotalMinor: stats.totalMinor,
          isTxMarkedDistinctFromKeeper:
            distinctPairs.has(identitySubjectPairKey(txSubj, keeperSubj)) ||
            [...keeperTxIds].some((kTxId) =>
              distinctPairs.has(
                identitySubjectPairKey(txSubj, `financialTransaction:${kTxId}`),
              ),
            ),
          isTxMarkedDistinctFromOtherDonor:
            otherLoserIds.some((otherId) =>
              distinctPairs.has(
                identitySubjectPairKey(txSubj, `purchase:${otherId}`),
              ),
            ) ||
            otherDonorTxIds.some((otherTxId) =>
              distinctPairs.has(
                identitySubjectPairKey(
                  txSubj,
                  `financialTransaction:${otherTxId}`,
                ),
              ),
            ),
          isTxAlreadyOnKeeper: keeperTxIds.has(a.transaction.id),
        };
      }),
      expenses: ownExpenses.map((e) => ({
        ...e,
        hasProtectionOrBlockers:
          (donorLineFacts.shares[e.id]?.length ?? 0) > 0 ||
          (donorLineFacts.blockers[e.id]?.length ?? 0) > 0,
      })),
      protectedExpenseIds: protectedIds,
    });
    donorStatus.set(donorId, {
      verifiedBankOnly: check.ok,
      holdsOnlyCharges:
        ownAllocs.length > 0 &&
        row.orderId === null &&
        !acceptedSourceIds.has(donorId) &&
        !ownExpenses.some((e) => e.lineBasis === "item_line"),
      ...(!check.ok ? { refusalReason: check.reason } : {}),
    });
    if (check.ok && ownExpenses[0]) retireExpenseIds.push(ownExpenses[0].id);
  }

  const vendorByPurchaseId = new Map(
    purchaseRows.map((row) => [row.id, row.vendorId]),
  );
  return {
    donorStatus,
    keeperIsBankOnly,
    ...(!keeperCheck.ok
      ? { keeperOrderRefusalReason: keeperCheck.reason }
      : {}),
    retireExpenseIds,
    clearMerchantConfirmationIds: donorAllocs
      .filter(
        (a) =>
          a.allocation.confirmsMerchant &&
          vendorByPurchaseId.get(a.allocation.purchaseId) !== keeper.vendorId &&
          donorStatus.get(a.allocation.purchaseId)?.verifiedBankOnly === true,
      )
      .map((a) => a.allocation.id),
  };
}

/** Step 2: retire cross-store donors' placeholder lumps and clear `confirmsMerchant`. */
export async function prepareCrossStoreMergePreFold(
  db: Database,
  verified: VerifiedCrossStoreMerge,
  actor: ActorContext,
): Promise<void> {
  if (verified.retireExpenseIds.length > 0) {
    const now = new Date();
    await repositoryQueries(db)
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, verified.retireExpenseIds));
    await softDeleteEntityRows(db, "expense", verified.retireExpenseIds, now);
    await Promise.all(
      verified.retireExpenseIds.map((entityId) =>
        logAuditEntry(db, internalStep(actor), {
          entityKind: "expense",
          entityId,
          action: "update",
          changes: { deletedAt: { from: null, to: now.toISOString() } },
        }),
      ),
    );
  }
  if (verified.clearMerchantConfirmationIds.length > 0)
    await restoreSettlementAllocations(
      db,
      {
        updates: verified.clearMerchantConfirmationIds.map((allocationId) => ({
          allocationId,
          confirmsMerchant: false,
        })),
      },
      actor,
    );
}

/**
 * Step 5: single post-fold pass on the surviving Purchase. Validates every
 * linked settlement using `isInvalidLinkedSettlement`, publishes stored-value
 * payment evidence, checks settlement conflicts against the final keeper, and
 * books/updates/retires at most one signed adjustment line (or refuses).
 */
export async function settleMergedPurchase(
  tx: DrizzleTransaction,
  db: Database,
  keeperId: PurchaseId,
  actor: ActorContext,
): Promise<void> {
  const q = repositoryQueries(db);
  const [[keeper], liveExpenses, linkedAllocs, acceptedObs, existingAdjId] =
    await Promise.all([
      q
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          date: purchase.date,
          defaultTrade: purchase.defaultTrade,
          sourceCurrency: purchase.sourceCurrency,
          fxStatus: purchase.fxStatus,
        })
        .from(purchase)
        .where(and(eq(purchase.id, keeperId), notDeleted(purchase)))
        .limit(1),
      q
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, keeperId), notDeleted(expense))),
      readLinkedAllocations(q, [keeperId]),
      q.select().from(acceptedOrdersBoundTo((id) => eq(id, keeperId))),
      readSettlementAdjustmentExpenseId(db, keeperId),
    ]);
  if (!keeper)
    throw new Error("The surviving Purchase disappeared during settlement.");

  const txStats = await readTxAllocStats(
    q,
    uniq(linkedAllocs.map((a) => a.transaction.id)),
  );
  for (const a of linkedAllocs) {
    if (
      isInvalidLinkedSettlement({
        transactionId: a.transaction.id,
        transactionCode: a.transaction.shortcode,
        amountMinor: a.allocation.amountMinor,
        transactionAmountMinor: a.transaction.amount,
        allocatedMinor: txStats.get(a.transaction.id)?.totalMinor ?? 0n,
        deleted: a.transaction.deletedAt !== null,
        accountDeleted: a.account.deletedAt !== null,
        status: a.transaction.status,
        ledgerTransferId: a.transaction.ledgerTransferId,
        kind: a.transaction.kind,
      })
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot complete merge: ${keeper.shortcode} has a void, expected, deleted-account, or broken charge allocation (${a.transaction.shortcode}). Resolve it before merging.`,
      );
    }
  }

  const obsIds = acceptedObs.map((o) => o.id);
  const existingAdj = existingAdjId
    ? (liveExpenses.find((e) => e.id === existingAdjId) ?? null)
    : null;
  const [evidenceRows, refundGraph, adjProtected] = await Promise.all([
    q
      .select()
      .from(purchasePaymentEvidence)
      .where(
        and(
          notDeleted(purchasePaymentEvidence),
          obsIds.length > 0
            ? or(
                eq(purchasePaymentEvidence.purchaseId, keeperId),
                inArray(purchasePaymentEvidence.orderObservationId, obsIds),
              )
            : eq(purchasePaymentEvidence.purchaseId, keeperId),
        ),
      ),
    refundPairedGraphIds(
      db,
      liveExpenses,
      linkedAllocs.map((a) => a.allocation),
    ),
    existingAdj
      ? Promise.all([
          loadProtectedExpenseIds(db, [existingAdj.id]),
          readBookingLineFacts(q, [existingAdj.id], [keeperId]),
        ]).then(
          ([protectedIds, facts]) =>
            protectedIds.has(existingAdj.id) ||
            (facts.shares[existingAdj.id]?.length ?? 0) > 0 ||
            (facts.blockers[existingAdj.id]?.length ?? 0) > 0,
        )
      : Promise.resolve(false),
  ]);

  if (refundGraph.unmatchedRefundCodes.size > 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${keeper.shortcode} has credit expenses whose total does not match the linked refund allocation (${[...refundGraph.unmatchedRefundCodes].sort().join(", ")}); review the refund lines before merging.`,
    );

  const retained = liveExpenses.filter(
    (e) =>
      !e.future &&
      e.economicRole === "vendor" &&
      !refundGraph.expenseIds.has(e.id) &&
      e.id !== existingAdj?.id,
  );
  if (retained.length === 0 || retained.some((e) => e.cost === null))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${keeper.shortcode} has no priced order spending to reconcile against its bank charges.`,
    );

  // Money that came back (sale income, reimbursements) is not payment to the
  // store, so it must not hide a charge that overpays the order.
  const reimbursementCodes = new Set(
    liveExpenses
      .filter((e) => e.economicRole === "reimbursement")
      .map((e) => e.bookingTransactionCode),
  );
  const grossAllocs = linkedAllocs.filter(
    (a) =>
      a.transaction.kind !== "income" &&
      !reimbursementCodes.has(a.transaction.shortcode) &&
      !refundGraph.allocationIds.has(a.allocation.id),
  );
  const storedValue = summarizeStoredValueEvidence(
    keeperId,
    acceptedObs,
    evidenceRows,
  );
  const chargeDates = grossAllocs
    .map((a) => a.transaction.transactionDate ?? a.transaction.postedDate)
    .filter((d): d is string => d !== null)
    .sort();

  const settlement = planCrossStoreSettlement({
    sourceCurrency: keeper.sourceCurrency,
    fxStatus: keeper.fxStatus,
    retainedSpendMinor: sumMinor(retained.map((e) => e.cost!)),
    totalBankAllocatedMinor: sumMinor(
      grossAllocs.map((a) => a.allocation.amountMinor),
    ),
    alreadyAllocatedStoredValueMinor: sumMinor(
      grossAllocs
        .filter(
          (a) =>
            a.account.kind === financialAccountIdentityKind.enum.stored_value &&
            a.allocation.amountMinor > 0n,
        )
        .map((a) => a.allocation.amountMinor),
    ),
    recordedStoredValueMinor: storedValue.recordedMinor,
    storedValueConflicting: storedValue.conflicting,
    hasPendingBankAllocation: grossAllocs.some(
      (a) => !countsAsPosted(a.transaction),
    ),
    effectiveDate: keeper.date ?? chargeDates.at(-1) ?? null,
    existingAdjustment: existingAdj
      ? {
          id: existingAdj.id,
          shortcode: existingAdj.shortcode,
          cost: existingAdj.cost,
          protected: adjProtected,
        }
      : null,
  });
  if (!settlement.ok)
    throw createAppError("CONSTRAINT_VIOLATION", settlement.reason);

  // Publish order payment evidence BEFORE checking settlement conflicts against
  // the final keeper so tender and carried-purchaser conflicts see the final row.
  if (storedValue.observationsToPublish.length > 0)
    await appendOrderPayments(db, storedValue.observationsToPublish);
  const conflictChecks = [
    ...new Map(
      linkedAllocs.map((a) => [
        a.transaction.id,
        {
          transactionId: a.transaction.id,
          purchaseIds: [keeperId],
          shortcode: a.transaction.shortcode,
        },
      ]),
    ).values(),
  ];
  if (conflictChecks.length > 0)
    await refuseSettlementConflictsFor(tx, conflictChecks);
  await applySettlementAdjustment(db, {
    keeperId,
    defaultTrade: keeper.defaultTrade,
    adjustment: settlement.adjustment,
    actor,
  });
}
