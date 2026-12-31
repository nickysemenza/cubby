import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import type {
  ExpenseId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { restoreSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { refuseSettlementConflictsFor } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  planCrossStoreSettlement,
  verifyBankOnlyDonor,
  verifyCrossStoreKeeper,
} from "~/domains/purchase-money/server/policy/cross-store-merge";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  loadMerchantConfirmationContext,
  resolveAllocationConfirmsMerchant,
} from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import { appendOrderPayments } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  internalStep,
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
  importSourceOrder,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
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
type Queries = ReturnType<typeof repositoryQueries>;
type AcceptedObs = typeof sourceOrderObservation.$inferSelect;

async function readSettlementAllocations(
  q: Queries,
  purchaseIds: readonly PurchaseId[],
) {
  if (!purchaseIds.length) return [];
  const rows = await q
    .select({
      allocation: financialTransactionAllocation,
      transaction: {
        id: financialTransaction.id,
        shortcode: financialTransaction.shortcode,
        kind: financialTransaction.kind,
        status: financialTransaction.status,
        amount: financialTransaction.amount,
        merchant: financialTransaction.merchant,
        rawDescription: financialTransaction.rawDescription,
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
  return rows.filter((r) => SETTLEMENT_KIND_SET.has(r.transaction.kind));
}

type AllocationRead = Awaited<
  ReturnType<typeof readSettlementAllocations>
>[number];

export type VerifiedCrossStoreMerge = {
  keeperVendorId: VendorId;
  donorStatus: Map<
    PurchaseId,
    { verifiedBankOnly: boolean; refusalReason?: string }
  >;
  keeperOrderRefusalReason?: string;
  retireExpenseIds: ExpenseId[];
  donorAllocations: AllocationRead[];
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
  const direct = own.filter(
    (r) =>
      r.orderObservationId === null &&
      r.tender === "stored_value" &&
      r.amountMinor > 0n,
  );
  if (direct.length > 0)
    bySource.set("direct", sumMinor(direct.map((r) => r.amountMinor)));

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
  crossStoreDonorIds: readonly PurchaseId[],
): Promise<VerifiedCrossStoreMerge> {
  const scopeIds = [keeper.id, ...crossStoreDonorIds];
  const q = repositoryQueries(db);
  const acceptedSub = acceptedOrdersBoundTo((id) => inArray(id, scopeIds));

  const [purchaseRows, scopeExpenses, scopeAllocs, acceptedObs, legacyOrders] =
    await Promise.all([
      q
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          orderId: purchase.orderId,
          lifecycleDisposition: purchase.lifecycleDisposition,
        })
        .from(purchase)
        .where(and(inArray(purchase.id, scopeIds), notDeleted(purchase))),
      q
        .select()
        .from(expense)
        .where(and(inArray(expense.purchaseId, scopeIds), notDeleted(expense))),
      readSettlementAllocations(q, scopeIds),
      q.select({ purchaseId: acceptedSub.purchaseId }).from(acceptedSub),
      q
        .select({ purchaseId: importSourceOrder.purchaseId })
        .from(importSourceOrder)
        .where(inArray(importSourceOrder.purchaseId, scopeIds)),
    ]);

  const donorExpenses = scopeExpenses.filter((e) => e.purchaseId !== keeper.id);
  const donorExpenseIds = donorExpenses.map((e) => e.id);
  const donorAllocations = scopeAllocs.filter(
    (a) => a.allocation.purchaseId !== keeper.id,
  );
  const donorTxIds = uniq(donorAllocations.map((a) => a.transaction.id));
  const distinctSubjects = uniq([
    `purchase:${keeper.id}`,
    ...crossStoreDonorIds.map((id) => `purchase:${id}`),
    ...donorTxIds.map((id) => `financialTransaction:${id}`),
  ]);

  const [protectedIds, donorLineFacts, txAllAllocs, distinctRows, depPairs] =
    await Promise.all([
      loadProtectedExpenseIds(db, donorExpenseIds),
      readBookingLineFacts(q, donorExpenseIds, [...crossStoreDonorIds]),
      donorTxIds.length > 0
        ? q
            .select({
              transactionId: financialTransactionAllocation.transactionId,
              amountMinor: financialTransactionAllocation.amountMinor,
            })
            .from(financialTransactionAllocation)
            .where(
              and(
                inArray(
                  financialTransactionAllocation.transactionId,
                  donorTxIds,
                ),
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
      Promise.all(
        crossStoreDonorIds.map(
          async (id) =>
            [
              id,
              await hasUnsupportedDonorDependencies(
                db,
                [id],
                donorExpenses
                  .filter((e) => e.purchaseId === id)
                  .map((e) => e.id),
              ),
            ] as const,
        ),
      ),
    ]);

  const txStats = new Map<string, { count: number; totalMinor: bigint }>();
  for (const r of txAllAllocs) {
    const s = txStats.get(r.transactionId) ?? { count: 0, totalMinor: 0n };
    s.count += 1;
    s.totalMinor += r.amountMinor;
    txStats.set(r.transactionId, s);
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
  const acceptedSourceIds = new Set<string>([
    ...acceptedObs.flatMap((r) => (r.purchaseId ? [r.purchaseId] : [])),
    ...legacyOrders.flatMap((r) => (r.purchaseId ? [r.purchaseId] : [])),
  ]);
  const depFlags = new Map<PurchaseId, boolean>(depPairs);
  const keeperTxIds = new Set(
    scopeAllocs
      .filter((a) => a.allocation.purchaseId === keeper.id)
      .map((a) => a.transaction.id),
  );

  const keeperRow = purchaseRows.find((r) => r.id === keeper.id)!;
  const keeperCheck = verifyCrossStoreKeeper({
    ...keeperRow,
    hasAcceptedOrderSource: acceptedSourceIds.has(keeper.id),
    retainedVendorExpenses: scopeExpenses.filter(
      (e) =>
        e.purchaseId === keeper.id && !e.future && e.economicRole === "vendor",
    ),
  });

  const donorStatus: VerifiedCrossStoreMerge["donorStatus"] = new Map();
  const retireExpenseIds: ExpenseId[] = [];
  for (const donorId of crossStoreDonorIds) {
    const row = purchaseRows.find((r) => r.id === donorId)!;
    const ownExpenses = donorExpenses.filter((e) => e.purchaseId === donorId);
    const ownAllocs = donorAllocations.filter(
      (a) => a.allocation.purchaseId === donorId,
    );
    const check = verifyBankOnlyDonor({
      ...row,
      keeperShortcode: keeper.shortcode,
      hasAcceptedOrderSource: acceptedSourceIds.has(donorId),
      isMarkedDistinctFromKeeper: distinctPairs.has(
        purchasePairKey(keeper.id, donorId),
      ),
      hasUnsupportedDependencies: depFlags.get(donorId) ?? false,
      allocations: ownAllocs.map((a) => {
        const stats = txStats.get(a.transaction.id) ?? {
          count: 0,
          totalMinor: 0n,
        };
        return {
          amountMinor: a.allocation.amountMinor,
          transaction: a.transaction,
          account: a.account,
          txAllocationCount: stats.count,
          txAllocationTotalMinor: stats.totalMinor,
          isTxMarkedDistinctFromKeeper: distinctPairs.has(
            txPurchasePairKey(a.transaction.id, keeper.id),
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
      ...(!check.ok ? { refusalReason: check.reason } : {}),
    });
    if (check.ok && ownExpenses[0]) retireExpenseIds.push(ownExpenses[0].id);
  }

  return {
    keeperVendorId: keeper.vendorId,
    donorStatus,
    ...(!keeperCheck.ok
      ? { keeperOrderRefusalReason: keeperCheck.reason }
      : {}),
    retireExpenseIds,
    donorAllocations,
  };
}

/** Steps 1b + 2: check payment-account conflicts, retire donor lumps, and set confirmsMerchant. */
export async function prepareCrossStoreMergePreFold(
  tx: DrizzleTransaction,
  db: Database,
  keeperId: PurchaseId,
  verified: VerifiedCrossStoreMerge,
  actor: ActorContext,
): Promise<void> {
  if (verified.donorAllocations.length > 0) {
    await refuseSettlementConflictsFor(
      tx,
      verified.donorAllocations.map((a) => ({
        transactionId: a.transaction.id,
        purchaseIds: [keeperId],
        shortcode: a.transaction.shortcode,
      })),
    );
  }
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
  if (verified.donorAllocations.length > 0) {
    const merchantCtx = await loadMerchantConfirmationContext(db);
    const updates: { allocationId: string; confirmsMerchant: boolean }[] = [];
    for (const a of verified.donorAllocations) {
      const next = await resolveAllocationConfirmsMerchant(db, {
        merchant: a.transaction.merchant,
        rawDescription: a.transaction.rawDescription,
        targetVendorId: verified.keeperVendorId,
        requested: false,
        context: merchantCtx,
      });
      if (next !== a.allocation.confirmsMerchant)
        updates.push({ allocationId: a.allocation.id, confirmsMerchant: next });
    }
    if (updates.length > 0)
      await restoreSettlementAllocations(db, { updates }, actor);
  }
}

/** Step 5: read the surviving Purchase once after folds + FX snap and settle or refuse. */
export async function settleMergedPurchase(
  db: Database,
  keeperId: PurchaseId,
  actor: ActorContext,
): Promise<void> {
  const q = repositoryQueries(db);
  const [[keeper], liveExpenses, settlementAllocs, acceptedObs, existingAdjId] =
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
      readSettlementAllocations(q, [keeperId]),
      q.select().from(acceptedOrdersBoundTo((id) => eq(id, keeperId))),
      readSettlementAdjustmentExpenseId(db, keeperId),
    ]);
  if (!keeper)
    throw new Error("The surviving Purchase disappeared during settlement.");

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
      settlementAllocs.map((a) => a.allocation),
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

  const grossAllocs = settlementAllocs.filter(
    (a) => !refundGraph.allocationIds.has(a.allocation.id),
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

  await applySettlementAdjustment(db, {
    keeperId,
    defaultTrade: keeper.defaultTrade,
    adjustment: settlement.adjustment,
    actor,
  });
  if (storedValue.observationsToPublish.length > 0)
    await appendOrderPayments(db, storedValue.observationsToPublish);
}
