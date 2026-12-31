import type { ActorContext } from "@cubby/schemas/context";
import { type PurchaseId, parseEntityId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  effectiveExpenseProjectSql,
  effectiveExpenseTradeSql,
  validateExpenseInheritance,
} from "~/domains/expense/server/repo/expense-inheritance";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  refreshPaidPurchases,
  refreshPriorExpenseMatches,
  enqueueSpendingPredictions,
} from "~/domains/financial-transaction/server/repo/spending-predictions";
import {
  carryPoints,
  pointsConflict,
} from "~/domains/purchase/server/policy/purchase-points";
import {
  fxFoldSettledSide,
  type BookingFoldCarriedDefaults,
} from "~/domains/purchase/server/repo/booking-fold";
import type { BookingLineCarry } from "~/domains/purchase/server/repo/booking-fold-lines";
import type { DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { lockAndValidateForDelete } from "~/server/db/helpers/query";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  shopOrder,
  vendorAccount,
  emailPurchaseLink,
  expense,
  financialTransactionAllocation,
  importSourceOrder,
  product,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { DECLARED_EDGE_MERGE_HOOKS } from "~/server/generated/declared-edges.gen";
import { finalizeMerge, mergeNotes } from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

/** Moving a purchase source must not silently reattribute principal items. */
const preservePurchaseItemAttribution = async (
  tx: DrizzleTransaction,
  from: PurchaseId[],
  to: PurchaseId,
) => {
  const rows = await tx
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      lineKind: expense.lineKind,
      cost: expense.cost,
      future: expense.future,
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      projectId: expense.projectId,
      trade: expense.trade,
      effectiveProjectId: effectiveExpenseProjectSql(),
      effectiveTrade: effectiveExpenseTradeSql(),
    })
    .from(expense)
    .where(and(inArray(expense.purchaseId, from), notDeleted(expense)));
  for (const row of rows) {
    if (row.lineKind !== "principal") {
      await validateExpenseInheritance(tx, { ...row, purchaseId: to });
      continue;
    }

    // A legacy principal recorded before trades were required has no trade
    // to preserve: it takes the destination's, and validation still refuses
    // a destination that supplies none. Its project is preserved as usual.
    const untraded = row.effectiveTrade === null;
    const projectProbe = await validateExpenseInheritance(tx, {
      ...row,
      purchaseId: to,
      trade: row.effectiveTrade ?? row.trade,
    });
    let projectId = row.projectId;
    if (projectProbe.effectiveProjectId !== row.effectiveProjectId) {
      if (row.effectiveProjectId === null) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Cannot preserve the unassigned project of ${row.shortcode} under the destination purchase default.`,
        );
      }
      projectId = row.effectiveProjectId;
    }

    let trade = row.trade;
    if (!untraded)
      try {
        const tradeProbe = await validateExpenseInheritance(tx, {
          ...row,
          projectId,
          purchaseId: to,
        });
        if (tradeProbe.effectiveTrade !== row.effectiveTrade) {
          trade = row.effectiveTrade;
        }
      } catch {
        // SILENT: this probe is exploratory — it only decides whether to pin
        // `trade` explicit. The authoritative check runs right below on
        // whatever `trade` ends up being and throws CONSTRAINT_VIOLATION if
        // the final effective values still don't match the original, so a
        // probe failure can't let a real mismatch through silently.
        trade = row.effectiveTrade;
      }

    const next = await validateExpenseInheritance(tx, {
      ...row,
      projectId,
      purchaseId: to,
      trade,
    });
    if (next.effectiveProjectId !== row.effectiveProjectId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot preserve the unassigned project of ${row.shortcode} under the destination purchase default.`,
      );
    }
    if (!untraded && next.effectiveTrade !== row.effectiveTrade) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot preserve the effective trade of ${row.shortcode} under the destination purchase defaults.`,
      );
    }
    if (projectId !== row.projectId || trade !== row.trade) {
      await updatePurchaseEventWhere(
        tx,
        "expense",
        { projectId, trade },
        eq(expense.id, row.id),
      );
    }
  }
};

const carryMissing = <T>(
  current: T | null | undefined,
  incoming: T | null | undefined,
) => (current == null && incoming != null ? incoming : undefined);

const discardedStatedTotalOf = (
  survivor: number | null | undefined,
  dead: number | null | undefined,
) => (survivor != null && dead != null && survivor !== dead ? dead : undefined);

type SourceCurrencyGroup = {
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
  fxStatus: "estimated" | "settled" | "manual" | null;
  fxRate: number | null;
  fxRateDate: string | null;
};

/**
 * The foreign-currency fields move as one group so every Purchase CHECK that
 * ties them to `sourceCurrency` holds: a USD survivor takes the whole group
 * from a foreign loser; a survivor in the same currency fills only its gaps.
 */
const carrySourceCurrency = (
  survivor: SourceCurrencyGroup,
  dead: SourceCurrencyGroup,
): Partial<SourceCurrencyGroup> => {
  if (dead.sourceCurrency == null) return {};
  if (survivor.sourceCurrency == null)
    return {
      sourceCurrency: dead.sourceCurrency,
      sourceStatedTotalMinor: dead.sourceStatedTotalMinor ?? undefined,
      fxStatus: dead.fxStatus ?? undefined,
      fxRate: dead.fxRate ?? undefined,
      fxRateDate: dead.fxRateDate ?? undefined,
    };
  return {
    sourceStatedTotalMinor: carryMissing(
      survivor.sourceStatedTotalMinor,
      dead.sourceStatedTotalMinor,
    ),
    fxStatus: carryMissing(survivor.fxStatus, dead.fxStatus),
    fxRate: carryMissing(survivor.fxRate, dead.fxRate),
    fxRateDate: carryMissing(survivor.fxRateDate, dead.fxRateDate),
  };
};

const carryChargeMetadata = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  options: {
    notes?: string | null;
    carriedDefaults?: BookingFoldCarriedDefaults;
  },
) => {
  const selection = {
    vendorId: purchase.vendorId,
    vendorAccountId: purchase.vendorAccountId,
    orderId: purchase.orderId,
    accountPartyId: vendorAccount.ledgerPartyId,
    purchaserOverrideId: purchase.purchaserOverrideId,
    defaultProjectId: purchase.defaultProjectId,
    defaultOutingId: purchase.defaultOutingId,
    defaultTrade: purchase.defaultTrade,
    spendingCategoryId: purchase.spendingCategoryId,
    spendingCategoryOrigin: purchase.spendingCategoryOrigin,
    itemizationExpectation: purchase.itemizationExpectation,
    shortcode: purchase.shortcode,
    statedTotal: sql<
      number | null
    >`${minorToDollarsSql(purchase.statedTotal, "numeric")}`.mapWith(Number),
    displayLabel: purchase.displayLabel,
    notes: purchase.notes,
    date: purchase.date,
    sourceCurrency: purchase.sourceCurrency,
    sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
    fxStatus: purchase.fxStatus,
    fxRate: purchase.fxRate,
    fxRateDate: purchase.fxRateDate,
    pointsAccountId: purchase.pointsAccountId,
    pointsUsed: purchase.pointsUsed,
    lifecycleDisposition: purchase.lifecycleDisposition,
  };
  const rows = await tx
    .select({ ...selection, id: purchase.id })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(purchase.vendorAccountId, vendorAccount.id),
        notDeleted(vendorAccount),
      ),
    )
    .where(inArray(purchase.id, [deadId, survivorId]));
  const dead = rows.find(({ id }) => id === deadId);
  const survivor = rows.find(({ id }) => id === survivorId);
  if (!dead || !survivor)
    throw new Error("Both Purchases must exist before merging their metadata.");
  if (
    survivor.itemizationExpectation != null &&
    dead.itemizationExpectation != null &&
    survivor.itemizationExpectation !== dead.itemizationExpectation
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting itemization expectations. Review their expectations before merging.",
    );
  if (
    survivor.spendingCategoryId != null &&
    dead.spendingCategoryId != null &&
    survivor.spendingCategoryId !== dead.spendingCategoryId
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting spending categories. Preserve item overrides and review their defaults before merging.",
    );
  if (
    survivor.purchaserOverrideId !== null &&
    dead.purchaserOverrideId !== null &&
    survivor.purchaserOverrideId !== dead.purchaserOverrideId
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting purchaser overrides. Reconcile them before merging.",
    );
  const sameVendor = dead.vendorId === survivor.vendorId;
  if (
    sameVendor &&
    survivor.vendorAccountId &&
    dead.vendorAccountId &&
    survivor.vendorAccountId !== dead.vendorAccountId
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases belong to different vendor accounts.",
    );
  const mirrors = await tx
    .select({
      party: shopOrder.ledgerPartyId,
      linkedPurchaseId: shopOrder.linkedPurchaseId,
    })
    .from(shopOrder)
    .where(
      and(
        inArray(shopOrder.linkedPurchaseId, [deadId, survivorId]),
        notDeleted(shopOrder),
      ),
    )
    .orderBy(shopOrder.id)
    .for("update");
  const parties = new Set(
    [
      survivor.purchaserOverrideId ?? survivor.accountPartyId,
      dead.purchaserOverrideId ?? dead.accountPartyId,
      ...mirrors.map((row) => row.party),
    ].filter(Boolean),
  );
  if (parties.size > 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The Shop owner or purchase account conflicts with the buyer on the other Purchase.",
    );
  if (
    survivor.sourceCurrency != null &&
    dead.sourceCurrency != null &&
    survivor.sourceCurrency !== dead.sourceCurrency
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `These Purchases were stated in different currencies (${survivor.sourceCurrency} and ${dead.sourceCurrency}). Reconcile them before merging.`,
    );
  const pointsReason = pointsConflict(survivor, dead);
  if (pointsReason) throw createAppError("CONSTRAINT_VIOLATION", pointsReason);
  const notes =
    options.notes === undefined
      ? mergeNotes(survivor.notes, dead.notes)
      : options.notes;
  const deadIsPaymentOnly =
    dead.orderId === null &&
    dead.statedTotal != null &&
    !mirrors.some((row) => row.linkedPurchaseId === deadId)
      ? await Promise.all([
          tx
            .select({ id: financialTransactionAllocation.id })
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.purchaseId, deadId),
                notDeleted(financialTransactionAllocation),
              ),
            )
            .limit(1),
          tx
            .select({ id: expense.id })
            .from(expense)
            .where(
              and(
                eq(expense.purchaseId, deadId),
                notDeleted(expense),
                ne(expense.lineBasis, "allocation"),
              ),
            )
            .limit(1),
          tx
            .select({ id: sourceOrderObservation.id })
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.purchaseId, deadId))
            .limit(1),
          tx
            .select({ id: importSourceOrder.id })
            .from(importSourceOrder)
            .where(eq(importSourceOrder.purchaseId, deadId))
            .limit(1),
        ]).then(
          ([allocs, nonAllocExpenses, obsRows, legacyOrderRows]) =>
            allocs.length > 0 &&
            nonAllocExpenses.length === 0 &&
            obsRows.length === 0 &&
            legacyOrderRows.length === 0,
        )
      : false;
  // An FX fold keeps the settled charge's USD total over a foreign estimate.
  const fxHeader = (row: typeof survivor) => ({
    ...row,
    statedTotal: row.statedTotal == null ? null : moneyToMinor(row.statedTotal),
  });
  const settledFromDead =
    !deadIsPaymentOnly &&
    fxFoldSettledSide(fxHeader(survivor), fxHeader(dead))?.shortcode ===
      dead.shortcode &&
    dead.statedTotal != null &&
    dead.statedTotal !== survivor.statedTotal;
  const carried = buildPartialUpdateValues({
    ...carrySourceCurrency(survivor, dead),
    ...carryPoints(survivor, dead),
    vendorAccountId: sameVendor
      ? carryMissing(survivor.vendorAccountId, dead.vendorAccountId)
      : undefined,
    purchaserOverrideId: carryMissing(
      survivor.purchaserOverrideId,
      dead.purchaserOverrideId,
    ),
    defaultProjectId: carryMissing(
      survivor.defaultProjectId,
      options.carriedDefaults?.defaultProjectId ?? null,
    ),
    defaultOutingId: carryMissing(
      survivor.defaultOutingId,
      options.carriedDefaults?.defaultOutingId ?? null,
    ),
    defaultTrade: carryMissing(
      survivor.defaultTrade,
      options.carriedDefaults?.defaultTrade ?? null,
    ),
    spendingCategoryId: carryMissing(
      survivor.spendingCategoryId,
      dead.spendingCategoryId,
    ),
    spendingCategoryOrigin:
      survivor.spendingCategoryId == null && dead.spendingCategoryId != null
        ? dead.spendingCategoryOrigin
        : undefined,
    itemizationExpectation: carryMissing(
      survivor.itemizationExpectation,
      dead.itemizationExpectation,
    ),

    statedTotal: deadIsPaymentOnly
      ? undefined
      : settledFromDead
        ? dead.statedTotal
        : carryMissing(survivor.statedTotal, dead.statedTotal),
    displayLabel: carryMissing(survivor.displayLabel, dead.displayLabel),
    notes: notes !== survivor.notes ? notes : undefined,
    date: carryMissing(survivor.date, dead.date),
  });
  if (Object.keys(carried).length > 0) {
    await updatePurchaseEventWhere(
      tx,
      "purchase",
      {
        ...carried,
        statedTotal:
          carried.statedTotal == null
            ? carried.statedTotal
            : moneyToMinor(carried.statedTotal),
      },
      eq(purchase.id, survivorId),
    );
  }
  return {
    carried,
    deadVendorId: dead.vendorId,
    survivorVendorId: survivor.vendorId,
    discardedStatedTotal: deadIsPaymentOnly
      ? undefined
      : settledFromDead
        ? discardedStatedTotalOf(dead.statedTotal, survivor.statedTotal)
        : discardedStatedTotalOf(survivor.statedTotal, dead.statedTotal),
    survivorStatedTotal: settledFromDead
      ? dead.statedTotal
      : survivor.statedTotal,
  };
};

type PurchaseFoldOptions = {
  notes?: string | null;
  lineCarries?: BookingLineCarry[];
  carriedDefaults?: BookingFoldCarriedDefaults;
};

/**
 * Fold charge contents with audited expense re-pointing; callers own index
 * ordering and validate the Product policy once the whole write lands (a
 * Vendor merge folds before repointing to the keeper, whose context decides).
 */
export const foldChargeInto = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
  options: PurchaseFoldOptions = {},
): Promise<void> => {
  const live = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(inArray(purchase.id, [deadId, survivorId]), notDeleted(purchase)),
    );
  if (live.length !== 2)
    throw new Error("Purchase fold requires two live records");
  await foldChargeContents(tx, deadId, survivorId, actor, options);
};

const foldChargeContents = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
  options: PurchaseFoldOptions = {},
): Promise<void> => {
  await acquireMoneyLock(tx);
  // Implicit folds from Expense corrections must read notes after concurrent edits commit.
  await lockAndValidateForDelete(
    tx,
    purchase,
    [deadId, survivorId],
    "Purchase",
  );
  // Purchase-level vendor truth has to come along, not just the lines and documents.
  // `statedTotal` especially: it is the reconciliation cue the whole `Purchase`
  // table exists to hold, and dropping it here meant a vendor typo-fix on a
  // single-line charge silently destroyed it (the fold is reached from
  // `resolveCharge`, not only from an explicit merge).
  //
  // Notes preserve both original texts; other metadata fills gaps. When both
  // carry a `statedTotal` and they disagree, the survivor's stands and the
  // discarded one is named in the audit row rather than vanishing: two different
  // stated totals is a real conflict and picking silently would be the worse
  // failure.
  if (options.lineCarries?.length) {
    const database = databaseForTransaction(tx);
    await updatePurchaseEventRecords(
      database,
      "expense",
      options.lineCarries
        .filter(({ values }) => Object.keys(values).length > 0)
        .map(({ to, values }) => ({ id: to.id, values })),
      actor,
    );
    const vetoRows = await Promise.all(
      options.lineCarries.flatMap(({ to, vetoes }) =>
        vetoes.map(async ({ field, value }) => ({
          channel: "veto" as const,
          kind: "veto" as const,
          subject: `expense:${to.id}`,
          slot: `${field}\u001f${await sha256CanonicalJson(value ?? null)}`,
          field,
          value: value ?? null,
          other: null,
          actorKind:
            actor.channel === "system"
              ? ("system" as const)
              : actor.agentId
                ? ("agent" as const)
                : ("member" as const),
          actorId: actor.agentId ?? actor.userId,
        })),
      ),
    );
    if (vetoRows.length) {
      await repositoryQueries(database).insert(decision).values(vetoRows);
    }
    await createPurchaseEventRecords(
      tx,
      "ExpenseAttribution",
      options.lineCarries.flatMap(({ to, shares }) =>
        shares.map((share) => ({ ...share, expenseId: to.id })),
      ),
      actor,
    );
    await rejectPurchaseEventWhere(
      tx,
      "expense",
      inArray(expense.id, uniq(options.lineCarries.map(({ from }) => from.id))),
      actor,
    );
  }
  const {
    carried,
    deadVendorId,
    survivorVendorId,
    discardedStatedTotal,
    survivorStatedTotal,
  } = await carryChargeMetadata(tx, deadId, survivorId, options);

  await preservePurchaseItemAttribution(tx, [deadId], survivorId);

  if (deadVendorId && deadVendorId !== survivorVendorId) {
    // Capture the departing seller and any unlinked override repeat peers while
    // the absorbed lines still sit on the old vendor; post-fold publish sees
    // only the survivor's seller and soft-deletes `deadId`.
    await enqueueSpendingPredictions(tx, "purchase", {
      id: deadId,
      vendorId: deadVendorId,
    });
    const priorUnlinkedOverrides = await tx
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, deadId),
          isNull(expense.productId),
          isNotNull(expense.spendingCategoryId),
          notDeleted(expense),
        ),
      );
    await refreshPriorExpenseMatches(
      tx,
      priorUnlinkedOverrides.map((row) => row.id),
    );
  }

  // Settlement allocations move onto the survivor, and where BOTH purchases held
  // a slice of the SAME transaction the two slices are SUMMED into one row.
  //
  // Settlement allocations carry money. Coalesce duplicates to preserve the
  // transaction total. The mirror column is re-derived from the surviving
  // allocations rather than repointed: a transaction holding a slice of both
  // purchases collapses to a single slice and becomes singly linked again.
  //
  // Everything else follows the declared `DECLARED_EDGE_MERGE_POLICIES.purchase`; these
  // overrides are the edges whose move is not a plain column write.
  let moved: string[] = [];
  await applyMergePolicy(tx, {
    entity: "purchase",
    keepId: survivorId,
    loserIds: [deadId],
    liveOnly: true,
    overrides: (
      await DECLARED_EDGE_MERGE_HOOKS.purchase({
        tx,
        deadId,
        survivorId,
        actor,
        onMoved: (values) => {
          moved = values;
        },
      })
    ).overrides,
  });

  // Moved Expenses and documents change current quality inputs. The source
  // registration below enrolls the broad family; retained waivers stay durable.
  // Touch affected records for cache freshness, not quality invalidation.
  const movedExpenseProducts =
    moved.length > 0
      ? await tx
          .select({
            id: expense.id,
            productId: expense.productId,
            spendingCategoryId: expense.spendingCategoryId,
          })
          .from(expense)
          .where(
            inArray(
              expense.id,
              moved.map((id) => parseEntityId("expense", id)),
            ),
          )
      : [];
  // Both vendor and purchase merges move lines here. Only surviving
  // unlinked overrides can introduce a new seller-description match.
  await refreshPaidPurchases(tx, [survivorId]);
  for (const line of movedExpenseProducts) {
    if (!line.productId && line.spendingCategoryId)
      await enqueueSpendingPredictions(
        tx,
        "expense",
        { id: line.id, purchaseId: survivorId },
        true,
      );
  }
  await touchUpdatedAt(tx, purchase, [survivorId]);
  await touchUpdatedAt(
    tx,
    product,
    movedExpenseProducts.flatMap((row) =>
      row.productId ? [row.productId] : [],
    ),
  );

  type PurchaseMergeSurvivorChanges = {
    foldedIn: { from: null; to: PurchaseId };
    carriedOver?: { from: null; to: typeof carried };
    discardedStatedTotal?: {
      from: number;
      to: number | null;
    };
  };
  const survivorChanges: PurchaseMergeSurvivorChanges = {
    foldedIn: { from: null, to: deadId },
  };
  if (Object.keys(carried).length > 0) {
    survivorChanges.carriedOver = { from: null, to: carried };
  }
  if (discardedStatedTotal !== undefined) {
    survivorChanges.discardedStatedTotal = {
      from: discardedStatedTotal,
      to: survivorStatedTotal ?? null,
    };
  }

  await tx
    .update(emailPurchaseLink)
    .set({ purchaseId: survivorId, updatedAt: new Date() })
    .where(eq(emailPurchaseLink.purchaseId, deadId));

  await finalizeMerge(tx, {
    entity: "purchase",
    table: purchase,
    keepId: survivorId,
    loserIds: [deadId],
    removal: "soft",
    actor,
    survivorChanges,
  });
};
