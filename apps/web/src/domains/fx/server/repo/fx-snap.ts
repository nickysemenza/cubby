import { AsyncLocalStorage } from "node:async_hooks";

import { type ActorContext, systemActor } from "@cubby/schemas/context";
import {
  parseEntityId,
  type ExpenseId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import * as Sentry from "@sentry/tanstackstart-react";
import { and, eq, exists, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  type FxSnapPlan,
  planForeignPurchaseFxSnap,
} from "~/domains/fx/server/policy/fx-snap-policy";
import {
  type CachedExchangeRate,
  getCachedExchangeRate,
  getOrFetchExchangeRate,
} from "~/domains/fx/server/repo/exchange-rate";
import {
  pricingProductIds,
  snapshotEffectivePrices,
  syncChangedEffectivePrices,
} from "~/domains/product/server/repo/price-sync";
import type { FetchFrankfurterOptions } from "~/server/clients/frankfurter";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  entityAttachment,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { currentWriteReceiptId } from "~/server/db/write-recorder";

const notCancelled = ne(
  purchase.lifecycleDisposition,
  purchaseLifecycleDisposition.enum.cancelled,
);

/** Foreign, non-manual live Purchases: the only ones a snap can move. */
const foreignPurchases = (ids: readonly PurchaseId[]) =>
  and(
    inArray(purchase.id, [...ids]),
    isNotNull(purchase.sourceCurrency),
    notCancelled,
    sql`${purchase.fxStatus} IS DISTINCT FROM ${sqlEnumConstant(fxStatusSchema, fxStatusSchema.enum.manual)}`,
    notDeleted(purchase),
  );

const rateKey = (currency: string, date: string | null) =>
  `${currency}:${date ?? "latest"}`;

type FxSnapCollector = {
  readonly purchaseIds: Set<PurchaseId>;
  readonly receiptId: string | null;
};

const deferredFxSnapCollector = new AsyncLocalStorage<FxSnapCollector>();

/**
 * Run `work` while collecting every `snapForeignPurchasesFxAfterCommit`
 * enrollment instead of scheduling a post-commit snap. Callers that guard
 * pre-existing Expenses inside one money-locked transaction (such as
 * statement-history drain) run {@link snapForeignPurchasesFxInTransaction}
 * on the collected Purchases before their drift snapshot so rollback and
 * ledger-delta accounting stay atomic.
 */
export async function collectForeignPurchaseFxSnaps<T>(
  work: () => Promise<T>,
  receiptId: string | null = null,
): Promise<{ value: T; purchaseIds: PurchaseId[] }> {
  const collector: FxSnapCollector = {
    purchaseIds: new Set<PurchaseId>(),
    receiptId,
  };
  const value = await deferredFxSnapCollector.run(collector, work);
  return { value, purchaseIds: [...collector.purchaseIds] };
}

/**
 * Run `work` inside an already-open money-locked transaction and execute every
 * collected foreign-Purchase FX snap inside that same transaction (before
 * commit and before the active write receipt stops recording).
 *
 * Collectors are bound to their active `receiptId` so an enclosing non-receipt
 * collector (such as a statement import drain) or outer receipt can never
 * capture a fold's FX writes and execute them outside the fold's receipt.
 */
export async function withInTransactionForeignPurchaseFx<T>(
  txDb: Database,
  actor: ActorContext,
  work: () => Promise<T>,
): Promise<T> {
  const activeReceiptId = currentWriteReceiptId(txDb);
  const existing = deferredFxSnapCollector.getStore();
  if (existing && existing.receiptId === activeReceiptId) {
    return work();
  }
  const { value, purchaseIds } = await collectForeignPurchaseFxSnaps(
    work,
    activeReceiptId,
  );
  if (purchaseIds.length > 0) {
    await snapForeignPurchasesFxInTransaction(txDb, purchaseIds, actor);
  }
  return value;
}

async function executeForeignPurchaseFxSnap(
  tx: DrizzleTransaction,
  ids: readonly PurchaseId[],
  rates: ReadonlyMap<string, CachedExchangeRate | null>,
  actor: ActorContext,
): Promise<number> {
  const purchases = await tx
    .select({
      id: purchase.id,
      date: purchase.date,
      statedTotal: purchase.statedTotal,
      sourceCurrency: purchase.sourceCurrency,
      sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
      fxStatus: purchase.fxStatus,
      fxRate: purchase.fxRate,
      fxRateDate: purchase.fxRateDate,
    })
    .from(purchase)
    .where(foreignPurchases(ids))
    .orderBy(purchase.id)
    .for("update");
  if (!purchases.length) return 0;
  const live = purchases.map((row) => row.id);
  const expenses = await tx
    .select({
      id: expense.id,
      purchaseId: expense.purchaseId,
      productId: expense.productId,
      sourceCurrency: expense.sourceCurrency,
      sourceCostMinor: expense.sourceCostMinor,
      cost: expense.cost,
      lineKind: expense.lineKind,
      lineBasis: expense.lineBasis,
      economicRole: expense.economicRole,
      date: expense.date,
      bookingTransactionCode: expense.bookingTransactionCode,
      bookingTransactionKind: financialTransaction.kind,
      claimDates: sql<string[]>`coalesce((
        SELECT array_agg(claim."normalizedEvidence"->>'occurredOn')
        FROM "LedgerSourceClaim" claim
        WHERE claim."expenseId" = ${expense.id}
          AND ${notDeleted("claim")}
          AND (claim."normalizedEvidence"->>'occurredOn') IS NOT NULL
      ), ARRAY[]::text[])`,
      hasSourceClaim: sql<boolean>`${exists(
        tx
          .select({ id: ledgerSourceClaim.id })
          .from(ledgerSourceClaim)
          .where(
            and(
              eq(ledgerSourceClaim.expenseId, expense.id),
              notDeleted(ledgerSourceClaim),
            ),
          ),
      )}`,
      hasAttachment: sql<boolean>`${exists(
        tx
          .select({ id: entityAttachment.id })
          .from(entityAttachment)
          .where(
            and(
              eq(entityAttachment.entityKind, "expense"),
              eq(entityAttachment.entityId, expense.id),
              notDeleted(entityAttachment),
            ),
          ),
      )}`,
    })
    .from(expense)
    .leftJoin(
      financialTransaction,
      and(
        eq(financialTransaction.shortcode, expense.bookingTransactionCode),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    )
    .where(and(inArray(expense.purchaseId, live), notDeleted(expense)))
    .orderBy(expense.id);
  const allocations = await tx
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      transactionCode: financialTransaction.shortcode,
      amountMinor: financialTransactionAllocation.amountMinor,
      transactionStatus: financialTransaction.status,
      transactionKind: financialTransaction.kind,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      sql`${financialTransaction.id} = ${financialTransactionAllocation.transactionId}`,
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, live),
        notDeleted(financialTransactionAllocation),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    );

  const plans = purchases.flatMap((row) => {
    const plan = planForeignPurchaseFxSnap({
      purchase: {
        date: row.date,
        sourceCurrency: row.sourceCurrency,
        sourceStatedTotalMinor: row.sourceStatedTotalMinor,
        statedTotalMinor: row.statedTotal,
        fxStatus: row.fxStatus,
        fxRate: row.fxRate,
        fxRateDate: row.fxRateDate,
      },
      expenses: expenses
        .filter((line) => line.purchaseId === row.id)
        .map((line) => ({
          id: line.id,
          sourceCurrency: line.sourceCurrency,
          sourceCostMinor: line.sourceCostMinor,
          costMinor: line.cost,
          lineKind: line.lineKind,
          lineBasis: line.lineBasis,
          economicRole: line.economicRole,
          date: line.date,
          bookingTransactionCode: line.bookingTransactionCode,
          bookingTransactionKind: line.bookingTransactionKind,
          claimDates: line.claimDates ?? [],
          productId: line.productId,
          canRetireLump: !line.hasSourceClaim && !line.hasAttachment,
        })),
      allocations: allocations.filter(
        (allocation) => allocation.purchaseId === row.id,
      ),
      ecbReference: rates.get(rateKey(row.sourceCurrency!, row.date)) ?? null,
    });
    return plan ? [{ id: row.id, plan }] : [];
  });
  if (!plans.length) return 0;

  const repriced = new Set(
    plans.flatMap(({ plan }) => plan.expenseUpdates.map((update) => update.id)),
  );
  const pricesBefore = await snapshotEffectivePrices(
    tx,
    pricingProductIds(
      expenses
        .filter((line) => repriced.has(line.id))
        .map((line) => line.productId),
    ),
  );
  const transaction = databaseForTransaction(tx);
  await updatePurchaseEventRecords(
    transaction,
    "purchase",
    plans.map(({ id, plan }) => ({
      id,
      values: purchaseValues(plan),
    })),
    actor,
  );
  await updatePurchaseEventRecords(
    transaction,
    "expense",
    plans.flatMap(({ plan }) =>
      plan.expenseUpdates.map((update) => ({
        // SAFETY: the update ids come from the Expense rows read above.
        id: update.id as ExpenseId,
        values: { cost: update.costMinor },
      })),
    ),
    actor,
  );
  const retired = plans.flatMap(({ plan }) => plan.retireExpenseIds);
  if (retired.length)
    await rejectPurchaseEventWhere(
      transaction,
      "expense",
      // SAFETY: the retired ids come from the Expense rows read above.
      inArray(expense.id, retired as ExpenseId[]),
      actor,
    );
  await syncChangedEffectivePrices(tx, pricesBefore);
  return plans.length;
}

/**
 * Execute FX snap inside an already-open money-locked transaction using only
 * cached DB exchange rates (zero network I/O, no nested money lock).
 */
export async function snapForeignPurchasesFxInTransaction(
  txDb: Database,
  purchaseIds: readonly PurchaseId[],
  actor: ActorContext = systemActor(),
): Promise<number> {
  const ids = uniq(purchaseIds);
  if (!ids.length) return 0;
  const candidates = await getDb(txDb)
    .select({
      sourceCurrency: purchase.sourceCurrency,
      date: purchase.date,
    })
    .from(purchase)
    .where(foreignPurchases(ids));
  if (!candidates.length) return 0;

  const rates = new Map<string, CachedExchangeRate | null>();
  for (const { sourceCurrency, date } of candidates) {
    const key = rateKey(sourceCurrency!, date);
    if (rates.has(key)) continue;
    rates.set(
      key,
      await getCachedExchangeRate(txDb, {
        baseCurrency: sourceCurrency!,
        date,
      }),
    );
  }

  const openTx = boundTransaction(txDb);
  if (openTx) {
    return executeForeignPurchaseFxSnap(openTx, ids, rates, actor);
  }
  return withTransaction(txDb, (tx) =>
    executeForeignPurchaseFxSnap(tx, ids, rates, actor),
  );
}

/**
 * Move foreign-currency Purchases' USD figures to follow their money: the
 * posted charge settles them, a pending one or the ECB reference rate
 * estimates them, and item costs pro-rate by their source amounts. Manual FX
 * is never touched. Rates resolve before the write opens; a rate or write
 * failure is reported, never thrown, since this follows an already-committed
 * write. Returns how many Purchases changed.
 */
export async function snapForeignPurchasesFx(
  db: Database,
  purchaseIds: readonly PurchaseId[],
  actor: ActorContext,
  options: Pick<FetchFrankfurterOptions, "fetchFn" | "today"> = {},
  retryOnFailure = false,
): Promise<number> {
  const ids = uniq(purchaseIds);
  if (!ids.length) return 0;
  try {
    const candidates = await getDb(db)
      .select({
        sourceCurrency: purchase.sourceCurrency,
        date: purchase.date,
      })
      .from(purchase)
      .where(foreignPurchases(ids));
    if (!candidates.length) return 0;

    const rates = new Map<string, CachedExchangeRate | null>();
    for (const { sourceCurrency, date } of candidates) {
      const key = rateKey(sourceCurrency!, date);
      if (rates.has(key)) continue;
      rates.set(
        key,
        await getOrFetchExchangeRate(
          db,
          { baseCurrency: sourceCurrency!, date },
          options,
        ).catch((error: unknown) => {
          if (retryOnFailure) throw error;
          Sentry.captureException(error);
          return null;
        }),
      );
    }

    return await withMoneyLock(db, (database) =>
      withTransaction(database, (tx) =>
        executeForeignPurchaseFxSnap(tx, ids, rates, actor),
      ),
    );
  } catch (error) {
    if (retryOnFailure) throw error;
    Sentry.captureException(error);
    return 0;
  }
}

const purchaseValues = (plan: FxSnapPlan) => ({
  statedTotal: plan.statedTotalMinor,
  fxStatus: plan.fxStatus,
  fxRate: plan.fxRate,
  fxRateDate: plan.fxRateDate,
});

/**
 * Snap these Purchases once the enclosing write commits: a charge's posting,
 * amount or allocation moved, so their FX figures may follow. Every write in
 * one transaction shares a single snap, and the rate fetch never holds a lock.
 */
export const snapForeignPurchasesFxAfterCommit = (
  tx: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<void> => {
  if (!purchaseIds.length) return Promise.resolve();
  const collector = deferredFxSnapCollector.getStore();
  if (collector) {
    for (const id of purchaseIds) collector.purchaseIds.add(id);
    return Promise.resolve();
  }
  return runAfterCommit(tx, {
    key: "fx:snap-foreign-purchases",
    items: [...purchaseIds],
    flush: async (committed, ids) => {
      await snapForeignPurchasesFx(committed, ids, systemActor());
    },
  });
};

const FX_SWEEP_PAGE_SIZE = 200;

/** Revisit the next page of estimated foreign Purchases in stable ID order. */
export function snapUnsettledForeignPurchasesFxPage(
  db: Database,
  after: string | null,
  actor: ActorContext = systemActor(),
  options: Pick<FetchFrankfurterOptions, "fetchFn" | "today"> = {},
): Promise<{ changed: number; next: string | null }> {
  return runFxSweepPage(db, after, actor, options, true);
}

async function runFxSweepPage(
  db: Database,
  after: string | null,
  actor: ActorContext,
  options: Pick<FetchFrankfurterOptions, "fetchFn" | "today">,
  retryOnFailure: boolean,
): Promise<{ changed: number; next: string | null }> {
  const rows = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        isNotNull(purchase.sourceCurrency),
        notCancelled,
        sql`(${purchase.fxStatus} IS NULL OR ${purchase.fxStatus} = ${sqlEnumConstant(fxStatusSchema, fxStatusSchema.enum.estimated)})`,
        notDeleted(purchase),
        after ? gt(purchase.id, parseEntityId("purchase", after)) : undefined,
      ),
    )
    .orderBy(purchase.id)
    .limit(FX_SWEEP_PAGE_SIZE + 1);
  const batch = rows.slice(0, FX_SWEEP_PAGE_SIZE);
  const changed = await snapForeignPurchasesFx(
    db,
    batch.map((row) => row.id),
    actor,
    options,
    retryOnFailure,
  );
  return {
    changed,
    next: rows.length > batch.length ? batch.at(-1)!.id : null,
  };
}

/** Revisit estimated foreign Purchases after a change such as a charge posting. */
export async function snapUnsettledForeignPurchasesFx(
  db: Database,
  actor: ActorContext = systemActor(),
  options: Pick<FetchFrankfurterOptions, "fetchFn" | "today"> = {},
): Promise<number> {
  const { changed } = await runFxSweepPage(db, null, actor, options, false);
  return changed;
}
