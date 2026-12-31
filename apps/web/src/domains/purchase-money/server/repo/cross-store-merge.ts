import { type ActorContext, systemActor } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import {
  type ExpenseId,
  type FinancialTransactionId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { restoreSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { refuseSettlementConflictsFor } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  checkCrossStoreMetadataPreflight,
  planCrossStoreSettlement,
  verifyBankOnlyDonor,
  verifyCrossStoreKeeper,
  type MergeMetadataRow,
  type SettlementAdjustmentPlan,
} from "~/domains/purchase-money/server/policy/cross-store-merge";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  loadMerchantConfirmationContext,
  resolveAllocationConfirmsMerchant,
} from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import { appendOrderPayments } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  hasUnsupportedDonorDependencies,
  loadProtectedExpenseIds,
  refundPairedGraphIds,
  softDeleteEntityRows,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  applySettlementAdjustment,
  readSettlementAdjustmentExpenseId,
} from "~/domains/purchase-money/server/repo/settlement-adjustment";
import type { BookingFold } from "~/domains/purchase/server/repo/booking-fold";
import { readBookingLineFacts } from "~/domains/purchase/server/repo/booking-fold-lines";
import { formatCurrency } from "~/lib/number-format";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceOrder,
  purchase,
  purchasePaymentEvidence,
  shopOrder,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/retained-tables";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import {
  purchasePairKey,
  txPurchasePairKey,
} from "~/server/generic/problems/repo/unsettled-order-duplicates";

const SETTLEMENT_KIND_SET: ReadonlySet<string> = new Set(
  purchaseSettlementKinds,
);

const internalStep = ({ runId, receiptRunId }: ActorContext): ActorContext => ({
  ...systemActor(),
  ...(runId ? { runId } : {}),
  ...(receiptRunId ? { receiptRunId } : {}),
});

type Queries = ReturnType<typeof repositoryQueries>;
type AcceptedObs = typeof sourceOrderObservation.$inferSelect;

type AllocationRead = {
  allocation: typeof financialTransactionAllocation.$inferSelect;
  transaction: {
    id: FinancialTransactionId;
    shortcode: string;
    kind: string;
    status: string;
    amount: bigint;
    merchant: string | null;
    rawDescription: string | null;
    postedDate: string | null;
    transactionDate: string | null;
    ledgerTransferId: string | null;
    deletedAt: Date | null;
  };
  account: { kind: string; deletedAt: Date | null };
};

type StoredValueSummary = {
  recordedMinor: bigint;
  conflicting: boolean;
  observationsToPublish: AcceptedObs[];
};

type InspectedPurchase = {
  purchase: MergeMetadataRow & {
    id: PurchaseId;
    shortcode: string;
    vendorId: VendorId;
    orderId: string | null;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    fxStatus: (typeof purchase.$inferSelect)["fxStatus"];
  };
  expenses: (typeof expense.$inferSelect)[];
  allocations: AllocationRead[];
  hasAcceptedOrderSource: boolean;
  existingAdjustmentExpenseId: ExpenseId | null;
  storedValueEvidence: StoredValueSummary;
  verifiedBankOnly: boolean;
  bankOnlyRefusalReason?: string;
  keeperOrderRefusalReason?: string;
};

export type CrossStoreMergeInspection = {
  keeperId: PurchaseId;
  loserIds: readonly PurchaseId[];
  byId: Map<PurchaseId, InspectedPurchase>;
  keeperRefundExpenseIds: ReadonlySet<string>;
  keeperRefundAllocationIds: ReadonlySet<string>;
  protectedExpenseIds: ReadonlySet<string>;
  lineFacts: Awaited<ReturnType<typeof readBookingLineFacts>>;
  shopOrderParties: (string | null)[];
};

export type CrossStoreMergePlan = {
  retireExpenseIds: ExpenseId[];
  confirmsMerchantUpdates: {
    allocationId: string;
    confirmsMerchant: boolean;
  }[];
  adjustment: SettlementAdjustmentPlan;
  observationsToPublish: AcceptedObs[];
};

async function readSettlementAllocations(
  q: Queries,
  purchaseIds: readonly PurchaseId[],
): Promise<AllocationRead[]> {
  const rows = await q
    .select({
      allocation: financialTransactionAllocation,
      txId: financialTransaction.id,
      txShortcode: financialTransaction.shortcode,
      txKind: financialTransaction.kind,
      txStatus: financialTransaction.status,
      txAmount: financialTransaction.amount,
      txMerchant: financialTransaction.merchant,
      txRawDescription: financialTransaction.rawDescription,
      txPostedDate: financialTransaction.postedDate,
      txTransactionDate: financialTransaction.transactionDate,
      txLedgerTransferId: financialTransaction.ledgerTransferId,
      txDeletedAt: financialTransaction.deletedAt,
      accountKind: sql<string>`${financialAccount.identity}->>'kind'`,
      accountDeletedAt: financialAccount.deletedAt,
    })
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
  return rows
    .filter((r) => SETTLEMENT_KIND_SET.has(r.txKind))
    .map((r) => ({
      allocation: r.allocation,
      transaction: {
        id: r.txId,
        shortcode: r.txShortcode,
        kind: r.txKind,
        status: r.txStatus,
        amount: r.txAmount,
        merchant: r.txMerchant,
        rawDescription: r.txRawDescription,
        postedDate: r.txPostedDate,
        transactionDate: r.txTransactionDate,
        ledgerTransferId: r.txLedgerTransferId,
        deletedAt: r.txDeletedAt,
      },
      account: { kind: r.accountKind, deletedAt: r.accountDeletedAt },
    }));
}

function readPaymentEvidenceRows(
  q: Queries,
  purchaseIds: readonly PurchaseId[],
  obsIds: readonly string[],
) {
  return q
    .select()
    .from(purchasePaymentEvidence)
    .where(
      and(
        notDeleted(purchasePaymentEvidence),
        obsIds.length > 0
          ? or(
              inArray(purchasePaymentEvidence.purchaseId, [...purchaseIds]),
              inArray(purchasePaymentEvidence.orderObservationId, [...obsIds]),
            )
          : inArray(purchasePaymentEvidence.purchaseId, [...purchaseIds]),
      ),
    );
}

function summarizeStoredValueEvidence(
  purchaseId: PurchaseId,
  acceptedObservations: readonly AcceptedObs[],
  paymentEvidenceRows: readonly (typeof purchasePaymentEvidence.$inferSelect)[],
): StoredValueSummary {
  const obsIds = new Set(acceptedObservations.map((o) => o.id));
  const own = paymentEvidenceRows.filter(
    (r) =>
      r.purchaseId === purchaseId ||
      (r.orderObservationId !== null && obsIds.has(r.orderObservationId)),
  );
  const bySource = new Map<string, bigint>();
  const direct = own.filter(
    (r) =>
      r.orderObservationId === null &&
      r.tender === "stored_value" &&
      r.amountMinor > 0n,
  );
  if (direct.length > 0)
    bySource.set("direct", sumMinor(direct.map((r) => r.amountMinor)));

  const observationsToPublish: AcceptedObs[] = [];
  for (const obs of acceptedObservations) {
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

/** Single batched inspection for cross-store Purchase merges (skipped on same-store merges). */
export async function inspectCrossStoreMerge(
  tx: Database,
  keeperId: PurchaseId,
  loserIds: readonly PurchaseId[],
): Promise<CrossStoreMergeInspection> {
  const uniqueIds = uniq([keeperId, ...loserIds]);
  const q = repositoryQueries(tx);

  const [
    purchaseRows,
    allExpenses,
    allAllocations,
    acceptedObsRows,
    legacyOrders,
    keeperAdjustmentExpenseId,
    shopOrderRows,
  ] = await Promise.all([
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        vendorAccountId: purchase.vendorAccountId,
        accountPartyId: vendorAccount.ledgerPartyId,
        orderId: purchase.orderId,
        lifecycleDisposition: purchase.lifecycleDisposition,
        date: purchase.date,
        defaultTrade: purchase.defaultTrade,
        purchaserOverrideId: purchase.purchaserOverrideId,
        itemizationExpectation: purchase.itemizationExpectation,
        spendingCategoryId: purchase.spendingCategoryId,
        sourceCurrency: purchase.sourceCurrency,
        fxStatus: purchase.fxStatus,
        pointsAccountId: purchase.pointsAccountId,
        pointsUsed: purchase.pointsUsed,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(purchase.vendorAccountId, vendorAccount.id),
          notDeleted(vendorAccount),
        ),
      )
      .where(and(inArray(purchase.id, uniqueIds), notDeleted(purchase))),
    q
      .select()
      .from(expense)
      .where(and(inArray(expense.purchaseId, uniqueIds), notDeleted(expense))),
    readSettlementAllocations(q, uniqueIds),
    q.select().from(acceptedOrdersBoundTo((id) => inArray(id, uniqueIds))),
    q
      .select({ purchaseId: importSourceOrder.purchaseId })
      .from(importSourceOrder)
      .where(inArray(importSourceOrder.purchaseId, uniqueIds)),
    readSettlementAdjustmentExpenseId(tx, keeperId),
    q
      .select({ party: shopOrder.ledgerPartyId })
      .from(shopOrder)
      .where(
        and(
          inArray(shopOrder.linkedPurchaseId, uniqueIds),
          notDeleted(shopOrder),
        ),
      ),
  ]);

  const keeperRow = purchaseRows.find((r) => r.id === keeperId);
  if (!keeperRow)
    throw new Error(
      "The locked keeper Purchase disappeared during inspection.",
    );

  const allExpenseIds = allExpenses.map((e) => e.id);
  const allTxIds = uniq(allAllocations.map((a) => a.transaction.id));
  const distinctSubjects = uniq([
    ...uniqueIds.map((id) => `purchase:${id}`),
    ...allTxIds.map((id) => `financialTransaction:${id}`),
  ]);

  const [
    protectedExpenseIds,
    lineFacts,
    txAllAllocRows,
    distinctRows,
    paymentEvidenceRows,
    dependencyPairs,
  ] = await Promise.all([
    loadProtectedExpenseIds(tx, allExpenseIds),
    readBookingLineFacts(q, allExpenseIds, uniqueIds),
    allTxIds.length > 0
      ? q
          .select({
            transactionId: financialTransactionAllocation.transactionId,
            amountMinor: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(financialTransactionAllocation.transactionId, allTxIds),
              notDeleted(financialTransactionAllocation),
            ),
          )
      : Promise.resolve([]),
    q
      .select({
        subject: decisionCurrentState.subject,
        other: decisionCurrentState.other,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          eq(decisionCurrentState.kind, "distinct"),
          or(
            inArray(decisionCurrentState.subject, distinctSubjects),
            inArray(decisionCurrentState.other, distinctSubjects),
          ),
        ),
      ),
    readPaymentEvidenceRows(
      q,
      uniqueIds,
      acceptedObsRows.map((o) => o.id),
    ),
    Promise.all(
      purchaseRows
        .filter((r) => r.id === keeperId || r.vendorId !== keeperRow.vendorId)
        .map(async (r) => {
          const ownExpIds = allExpenses
            .filter((e) => e.purchaseId === r.id)
            .map((e) => e.id);
          return [
            r.id,
            await hasUnsupportedDonorDependencies(tx, [r.id], ownExpIds),
          ] as const;
        }),
    ),
  ]);

  const txAllocStats = new Map<string, { count: number; totalMinor: bigint }>();
  for (const r of txAllAllocRows) {
    const prev = txAllocStats.get(r.transactionId) ?? {
      count: 0,
      totalMinor: 0n,
    };
    prev.count += 1;
    prev.totalMinor += r.amountMinor;
    txAllocStats.set(r.transactionId, prev);
  }
  const distinctPairs = new Set(
    distinctRows
      .filter((r) => r.other !== null)
      .map((r) =>
        r.subject < r.other!
          ? `${r.subject}|${r.other}`
          : `${r.other}|${r.subject}`,
      ),
  );
  const legacyOrderIds = new Set(
    legacyOrders.flatMap((r) => (r.purchaseId ? [r.purchaseId] : [])),
  );
  const dependencyFlags = new Map<PurchaseId, boolean>(dependencyPairs);
  const keeperTxIds = new Set(
    allAllocations
      .filter((a) => a.allocation.purchaseId === keeperId)
      .map((a) => a.transaction.id),
  );
  const keeperRefund = await refundPairedGraphIds(
    tx,
    allExpenses.filter((e) => e.purchaseId === keeperId),
    allAllocations
      .filter((a) => a.allocation.purchaseId === keeperId)
      .map((a) => a.allocation),
  );

  const byId = new Map<PurchaseId, InspectedPurchase>();
  for (const row of purchaseRows) {
    const ownExpenses = allExpenses.filter((e) => e.purchaseId === row.id);
    const ownAllocs = allAllocations.filter(
      (a) => a.allocation.purchaseId === row.id,
    );
    const ownObs = acceptedObsRows.filter((o) => o.purchaseId === row.id);
    const hasAcceptedOrderSource =
      ownObs.length > 0 || legacyOrderIds.has(row.id);

    const bankCheck = verifyBankOnlyDonor({
      shortcode: row.shortcode,
      keeperShortcode: keeperRow.shortcode,
      lifecycleDisposition: row.lifecycleDisposition,
      orderId: row.orderId,
      hasAcceptedOrderSource,
      isMarkedDistinctFromKeeper:
        row.id !== keeperId &&
        distinctPairs.has(purchasePairKey(keeperId, row.id)),
      hasUnsupportedDependencies: dependencyFlags.get(row.id) ?? false,
      allocations: ownAllocs.map((a) => {
        const stats = txAllocStats.get(a.transaction.id) ?? {
          count: 0,
          totalMinor: 0n,
        };
        return {
          amountMinor: a.allocation.amountMinor,
          transaction: a.transaction,
          account: a.account,
          txAllocationCount: stats.count,
          txAllocationTotalMinor: stats.totalMinor,
          isTxMarkedDistinctFromKeeper:
            row.id !== keeperId &&
            distinctPairs.has(txPurchasePairKey(a.transaction.id, keeperId)),
          isTxAlreadyOnKeeper:
            row.id !== keeperId && keeperTxIds.has(a.transaction.id),
        };
      }),
      expenses: ownExpenses.map((e) => ({
        ...e,
        hasProtectionOrBlockers:
          (lineFacts.shares[e.id]?.length ?? 0) > 0 ||
          (lineFacts.blockers[e.id]?.length ?? 0) > 0,
      })),
      protectedExpenseIds,
    });

    let keeperOrderRefusalReason: string | undefined;
    if (row.id === keeperId) {
      const keeperCheck = verifyCrossStoreKeeper({
        shortcode: row.shortcode,
        lifecycleDisposition: row.lifecycleDisposition,
        orderId: row.orderId,
        hasAcceptedOrderSource,
        retainedVendorExpenses: ownExpenses.filter(
          (e) =>
            !e.future &&
            e.economicRole === "vendor" &&
            !keeperRefund.expenseIds.has(e.id) &&
            e.id !== keeperAdjustmentExpenseId,
        ),
      });
      if (!keeperCheck.ok) keeperOrderRefusalReason = keeperCheck.reason;
    }

    byId.set(row.id, {
      purchase: row,
      expenses: ownExpenses,
      allocations: ownAllocs,
      hasAcceptedOrderSource,
      existingAdjustmentExpenseId:
        row.id === keeperId ? keeperAdjustmentExpenseId : null,
      storedValueEvidence: summarizeStoredValueEvidence(
        row.id,
        ownObs,
        paymentEvidenceRows,
      ),
      verifiedBankOnly: bankCheck.ok,
      ...(!bankCheck.ok ? { bankOnlyRefusalReason: bankCheck.reason } : {}),
      ...(keeperOrderRefusalReason ? { keeperOrderRefusalReason } : {}),
    });
  }

  return {
    keeperId,
    loserIds,
    byId,
    keeperRefundExpenseIds: keeperRefund.expenseIds,
    keeperRefundAllocationIds: keeperRefund.allocationIds,
    protectedExpenseIds,
    lineFacts,
    shopOrderParties: shopOrderRows.map((r) => r.party),
  };
}

/**
 * Plans cross-store bank-lump retirements, merchant-confirmation updates, and
 * settlement adjustments AFTER `planBookingFolds` runs on same-store targets,
 * enforcing whole-set metadata and settlement-conflict preflight before any write.
 */
export async function planCrossStoreMerge(
  tx: DrizzleTransaction,
  db: Database,
  input: {
    inspection: CrossStoreMergeInspection;
    folds: readonly Exclude<BookingFold, { rule: "c" }>[];
  },
): Promise<CrossStoreMergePlan> {
  const { inspection, folds } = input;
  const keeperInfo = inspection.byId.get(inspection.keeperId)!;
  const loserInfos = inspection.loserIds.map((id) => inspection.byId.get(id)!);
  const keeper = keeperInfo.purchase;
  const crossStoreDonors = loserInfos.filter(
    (d) => d.purchase.vendorId !== keeper.vendorId,
  );
  const sameStoreDonors = loserInfos.filter(
    (d) => d.purchase.vendorId === keeper.vendorId,
  );

  const metaCheck = checkCrossStoreMetadataPreflight(
    keeper,
    loserInfos.map((d) => d.purchase),
    inspection.shopOrderParties,
  );
  if (!metaCheck.ok)
    throw createAppError("CONSTRAINT_VIOLATION", metaCheck.reason);

  const retireExpenseIds: ExpenseId[] = [];
  const conflictChecks: {
    transactionId: FinancialTransactionId;
    purchaseIds: readonly PurchaseId[];
    shortcode: string;
  }[] = [];
  for (const donor of crossStoreDonors) {
    if (!donor.verifiedBankOnly || donor.expenses.length !== 1)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        donor.bankOnlyRefusalReason ??
          `Cannot retire duplicate bank line on ${donor.purchase.shortcode}.`,
      );
    retireExpenseIds.push(donor.expenses[0]!.id);
    for (const a of donor.allocations)
      conflictChecks.push({
        transactionId: a.transaction.id,
        purchaseIds: [keeper.id],
        shortcode: a.transaction.shortcode,
      });
  }
  if (conflictChecks.length > 0)
    await refuseSettlementConflictsFor(tx, conflictChecks);

  const foldRetiredIds = new Set<string>(
    folds.flatMap((f) => f.carries.map(({ from }) => from.id)),
  );
  const foldedDonorIds = new Set<string>(folds.map((f) => f.absorbed.id));
  const existingAdj = keeperInfo.existingAdjustmentExpenseId
    ? (keeperInfo.expenses.find(
        (e) => e.id === keeperInfo.existingAdjustmentExpenseId,
      ) ?? null)
    : null;
  const refundExpIds = inspection.keeperRefundExpenseIds;
  const refundAllocIds = inspection.keeperRefundAllocationIds;

  // Predict any same-store matching lump retired by `retireMatchingBankLumpBeforeFold`.
  const keeperPostFold = keeperInfo.expenses.filter(
    (e) => !foldRetiredIds.has(e.id),
  );
  const keeperItemized = keeperPostFold.some(
    (e) => e.lineBasis === "item_line",
  );
  const keeperPostFoldTotal = sumMinor(
    keeperPostFold
      .filter(
        (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  for (const donor of sameStoreDonors) {
    if (
      !foldedDonorIds.has(donor.purchase.id) &&
      keeperItemized &&
      isReplaceableBankLumpPurchase(
        donor.expenses,
        inspection.protectedExpenseIds,
      ) &&
      donor.expenses[0]?.economicRole === "vendor" &&
      donor.expenses[0].cost === keeperPostFoldTotal
    )
      foldRetiredIds.add(donor.expenses[0].id);
  }

  const predictedRetained = [
    ...keeperInfo.expenses.filter(
      (e) =>
        !foldRetiredIds.has(e.id) &&
        !refundExpIds.has(e.id) &&
        e.id !== existingAdj?.id,
    ),
    ...sameStoreDonors.flatMap((d) =>
      d.expenses.filter((e) => !foldRetiredIds.has(e.id)),
    ),
  ].filter((e) => !e.future && e.economicRole === "vendor");

  const keeperCheck = verifyCrossStoreKeeper({
    shortcode: keeper.shortcode,
    lifecycleDisposition: keeper.lifecycleDisposition,
    orderId:
      keeper.orderId ??
      sameStoreDonors.find((d) => d.purchase.orderId !== null)?.purchase
        .orderId ??
      null,
    hasAcceptedOrderSource:
      keeperInfo.hasAcceptedOrderSource ||
      sameStoreDonors.some((d) => d.hasAcceptedOrderSource),
    retainedVendorExpenses: predictedRetained,
  });
  if (!keeperCheck.ok)
    throw createAppError("CONSTRAINT_VIOLATION", keeperCheck.reason);

  const merchantCtx = await loadMerchantConfirmationContext(db);
  const confirmsMerchantUpdates: CrossStoreMergePlan["confirmsMerchantUpdates"] =
    [];
  for (const donor of crossStoreDonors) {
    for (const a of donor.allocations) {
      const next = await resolveAllocationConfirmsMerchant(db, {
        merchant: a.transaction.merchant,
        rawDescription: a.transaction.rawDescription,
        targetVendorId: keeper.vendorId,
        requested: false,
        context: merchantCtx,
      });
      if (next !== a.allocation.confirmsMerchant)
        confirmsMerchantUpdates.push({
          allocationId: a.allocation.id,
          confirmsMerchant: next,
        });
    }
  }

  const grossAllocs = [
    ...keeperInfo.allocations.filter(
      (a) => !refundAllocIds.has(a.allocation.id),
    ),
    ...loserInfos.flatMap((d) => d.allocations),
  ];
  const chargeDates = grossAllocs
    .map((a) => a.transaction.transactionDate ?? a.transaction.postedDate)
    .filter((d): d is string => d !== null)
    .sort();

  const settlement = planCrossStoreSettlement({
    sourceCurrency: keeper.sourceCurrency,
    fxStatus: keeper.fxStatus,
    retainedSpendMinor: sumMinor(predictedRetained.map((e) => e.cost!)),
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
    recordedStoredValueMinor: keeperInfo.storedValueEvidence.recordedMinor,
    storedValueConflicting: keeperInfo.storedValueEvidence.conflicting,
    hasPendingBankAllocation: grossAllocs.some(
      (a) => !countsAsPosted(a.transaction),
    ),
    effectiveDate: keeper.date ?? chargeDates.at(-1) ?? null,
    existingAdjustment: existingAdj
      ? {
          id: existingAdj.id,
          shortcode: existingAdj.shortcode,
          cost: existingAdj.cost,
          protected:
            inspection.protectedExpenseIds.has(existingAdj.id) ||
            (inspection.lineFacts.shares[existingAdj.id]?.length ?? 0) > 0 ||
            (inspection.lineFacts.blockers[existingAdj.id]?.length ?? 0) > 0,
        }
      : null,
  });
  if (!settlement.ok)
    throw createAppError("CONSTRAINT_VIOLATION", settlement.reason);

  return {
    retireExpenseIds,
    confirmsMerchantUpdates,
    adjustment: settlement.adjustment,
    observationsToPublish: keeperInfo.storedValueEvidence.observationsToPublish,
  };
}

/** Retires cross-store bank lumps and updates `confirmsMerchant` before folding. */
export async function applyCrossStorePreFold(
  tx: Database,
  plan: CrossStoreMergePlan,
  actor: ActorContext,
): Promise<void> {
  if (plan.retireExpenseIds.length > 0) {
    const now = new Date();
    await repositoryQueries(tx)
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, plan.retireExpenseIds));
    await softDeleteEntityRows(tx, "expense", plan.retireExpenseIds, now);
    await Promise.all(
      plan.retireExpenseIds.map((entityId) =>
        logAuditEntry(tx, internalStep(actor), {
          entityKind: "expense",
          entityId,
          action: "update",
          changes: { deletedAt: { from: null, to: now.toISOString() } },
        }),
      ),
    );
  }
  if (plan.confirmsMerchantUpdates.length > 0)
    await restoreSettlementAllocations(
      tx,
      { updates: plan.confirmsMerchantUpdates },
      actor,
    );
}

/** Persists the single adjustment line (if any) and records order payment evidence. */
export async function applyCrossStorePostFold(
  tx: Database,
  input: {
    keeperId: PurchaseId;
    keeperDefaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    plan: CrossStoreMergePlan;
    actor: ActorContext;
  },
): Promise<void> {
  await applySettlementAdjustment(tx, {
    keeperId: input.keeperId,
    defaultTrade: input.keeperDefaultTrade,
    adjustment: input.plan.adjustment,
    actor: input.actor,
    softDeleteExpenses: (ids, now) =>
      softDeleteEntityRows(tx, "expense", ids, now),
  });
  if (input.plan.observationsToPublish.length > 0)
    await appendOrderPayments(tx, input.plan.observationsToPublish);
}

/** Re-reads the surviving Purchase after folds + FX snap and asserts spend === payments. */
export async function assertCrossStoreFinalBalance(
  tx: Database,
  keeperId: PurchaseId,
): Promise<void> {
  const q = repositoryQueries(tx);
  const [liveExpenses, settlementAllocs, acceptedObs] = await Promise.all([
    q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, keeperId), notDeleted(expense))),
    readSettlementAllocations(q, [keeperId]),
    q.select().from(acceptedOrdersBoundTo((id) => eq(id, keeperId))),
  ]);
  const paymentEvidenceRows = await readPaymentEvidenceRows(
    q,
    [keeperId],
    acceptedObs.map((o) => o.id),
  );
  const { expenseIds: refundExpIds, allocationIds: refundAllocIds } =
    await refundPairedGraphIds(
      tx,
      liveExpenses,
      settlementAllocs.map((a) => a.allocation),
    );

  const finalExpenses = liveExpenses.filter(
    (e) => !e.future && e.economicRole === "vendor" && !refundExpIds.has(e.id),
  );
  if (finalExpenses.length === 0 || finalExpenses.some((e) => e.cost === null))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot complete cross-store merge: surviving order has no priced spending.",
    );
  const finalSpend = sumMinor(finalExpenses.map((e) => e.cost!));

  const grossAllocs = settlementAllocs.filter(
    (a) => !refundAllocIds.has(a.allocation.id),
  );
  const totalBank = sumMinor(grossAllocs.map((a) => a.allocation.amountMinor));
  const allocatedSv = sumMinor(
    grossAllocs
      .filter(
        (a) =>
          a.account.kind === financialAccountIdentityKind.enum.stored_value &&
          a.allocation.amountMinor > 0n,
      )
      .map((a) => a.allocation.amountMinor),
  );
  const storedValue = summarizeStoredValueEvidence(
    keeperId,
    acceptedObs,
    paymentEvidenceRows,
  );
  if (storedValue.conflicting)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Accepted order sources disagree on the gift card or store credit amount; review the order before merging.",
    );
  const unbackedSv =
    storedValue.recordedMinor > allocatedSv
      ? storedValue.recordedMinor - allocatedSv
      : 0n;
  const finalPaid = totalBank + unbackedSv;

  if (finalSpend !== finalPaid)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot complete cross-store merge: final spending (${formatCurrency(minorToMoney(finalSpend))}) does not match payments (${formatCurrency(minorToMoney(finalPaid))}).`,
    );
}
