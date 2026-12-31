import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import type { FinancialAccountId } from "@cubby/schemas/identifiers";
import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import { cents, minorToMoney } from "@cubby/schemas/values/money";

import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import {
  foreignFxToleranceMinor,
  isForeignCurrency,
  isWithinForeignFxTolerance,
} from "~/domains/purchase-money/server/policy/order-match";
import {
  carryPoints,
  pointsConflict,
} from "~/domains/purchase/server/policy/purchase-points";
import { formatCurrency } from "~/lib/number-format";

/** Decision slot on `purchase:<id>` owning the single signed settlement adjustment Expense. */
export const SETTLEMENT_ADJUSTMENT_FIELD = "settlement-adjustment";

/** Maximum unexplained USD adjustment: reuses `RECONCILIATION_TOLERANCE` ($0.01). */
export const PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR = BigInt(
  cents(RECONCILIATION_TOLERANCE),
);

const BANK_ONLY_ACCOUNT_KINDS: ReadonlySet<string> = new Set([
  financialAccountIdentityKind.enum.credit_card,
  financialAccountIdentityKind.enum.bank_account,
]);

const absMinor = (v: bigint) => (v < 0n ? -v : v);
const ok = { ok: true } as const;
const fail = (reason: string) => ({ ok: false as const, reason });

export type PolicyCheckResult = typeof ok | { ok: false; reason: string };

export type VerifyBankOnlyDonorInput = {
  shortcode: string;
  keeperShortcode: string;
  lifecycleDisposition: string;
  orderId: string | null;
  hasAcceptedOrderSource: boolean;
  isMarkedDistinctFromKeeper: boolean;
  hasUnsupportedDependencies: boolean;
  allocations: readonly {
    amountMinor: bigint;
    transaction: {
      id: string;
      shortcode: string;
      kind: string;
      status: string;
      amount: bigint;
      postedDate: string | null;
      transactionDate: string | null;
      ledgerTransferId: string | null;
      deletedAt: Date | null;
    };
    account: { kind: string; deletedAt: Date | null };
    txAllocationCount: number;
    txAllocationTotalMinor: bigint;
    isTxMarkedDistinctFromKeeper: boolean;
    isTxAlreadyOnKeeper: boolean;
  }[];
  expenses: readonly {
    id: string;
    lineBasis: string;
    lineKind: string;
    productId: string | null;
    projectId: string | null;
    economicRole: string;
    future: boolean;
    offsetsExpenseId: string | null;
    cost: bigint | null;
    bookingTransactionCode: string | null;
    hasProtectionOrBlockers: boolean;
  }[];
  protectedExpenseIds: ReadonlySet<string>;
};

/** Verifies a cross-store donor is a pure posted bank/card placeholder with no order identity or dependencies. */
export function verifyBankOnlyDonor(
  input: VerifyBankOnlyDonorInput,
): PolicyCheckResult {
  const { shortcode: code, keeperShortcode: keepCode } = input;
  if (input.lifecycleDisposition !== "active")
    return fail(`${code} is cancelled and is not a bank-only charge.`);
  if (input.orderId !== null)
    return fail(
      `${code} has an order number (${input.orderId}) and is not a bank-only charge.`,
    );
  if (input.hasAcceptedOrderSource)
    return fail(
      `${code} has an accepted order source and is not a bank-only charge.`,
    );
  if (input.isMarkedDistinctFromKeeper)
    return fail(`${code} is marked distinct from ${keepCode}.`);
  if (input.allocations.length === 0)
    return fail(`${code} has no live bank charge.`);
  if (input.allocations.length !== 1)
    return fail(`${code} must hold exactly one live bank charge.`);

  const soleAlloc = input.allocations[0]!;
  const { transaction: tx, account } = soleAlloc;
  if (account.deletedAt !== null)
    return fail(`${code} is linked to a deleted financial account.`);
  if (!BANK_ONLY_ACCOUNT_KINDS.has(account.kind))
    return fail(
      `${code} is charged to a ${account.kind.replaceAll("_", " ")} account, not a bank or card account.`,
    );
  if (
    tx.deletedAt !== null ||
    !countsAsPosted(tx) ||
    tx.kind !== "purchase" ||
    tx.ledgerTransferId !== null ||
    tx.amount <= 0n ||
    soleAlloc.amountMinor <= 0n ||
    tx.amount !== soleAlloc.amountMinor
  )
    return fail(
      `${code} is not backed by a single live posted purchase charge.`,
    );
  if (
    soleAlloc.txAllocationCount !== 1 ||
    soleAlloc.txAllocationTotalMinor !== tx.amount
  )
    return fail(
      `Transaction ${tx.shortcode} on ${code} is split across another Purchase.`,
    );
  if (soleAlloc.isTxMarkedDistinctFromKeeper)
    return fail(
      `Transaction ${tx.shortcode} on ${code} is marked distinct from ${keepCode}.`,
    );
  if (soleAlloc.isTxAlreadyOnKeeper)
    return fail(
      `Transaction ${tx.shortcode} on ${code} is already allocated to ${keepCode}.`,
    );

  if (input.expenses.length === 0)
    return fail(`${code} has no placeholder bank spending.`);
  if (input.expenses.length > 1)
    return fail(
      `${code} has multiple expense lines instead of a single bank placeholder.`,
    );
  const sole = input.expenses[0]!;
  if (
    !isReplaceableBankLumpPurchase(input.expenses, input.protectedExpenseIds) ||
    sole.economicRole !== "vendor" ||
    sole.future ||
    sole.offsetsExpenseId !== null ||
    sole.cost === null ||
    sole.cost <= 0n ||
    sole.hasProtectionOrBlockers
  )
    return fail(
      `${code} has edited or non-placeholder spending and cannot be retired automatically.`,
    );
  if (sole.bookingTransactionCode !== tx.shortcode)
    return fail(
      `${code}'s placeholder spending does not match its bank charge provenance.`,
    );
  if (sole.cost !== soleAlloc.amountMinor)
    return fail(
      `${code}'s placeholder spending does not match its bank charge amount.`,
    );
  if (input.hasUnsupportedDependencies)
    return fail(
      `${code} carries linked records (such as shipments, inventory, or offsets) and cannot be folded as a bank-only charge.`,
    );
  return ok;
}

/** Positive proof that the cross-store keeper is an active, priced order. */
export function verifyCrossStoreKeeper(input: {
  shortcode: string;
  lifecycleDisposition: string;
  orderId: string | null;
  hasAcceptedOrderSource: boolean;
  retainedVendorExpenses: readonly { cost: bigint | null }[];
}): PolicyCheckResult {
  if (input.lifecycleDisposition !== "active")
    return fail(
      `${input.shortcode} is cancelled and cannot absorb a charge from another store.`,
    );
  if (input.orderId === null && !input.hasAcceptedOrderSource)
    return fail(
      `${input.shortcode} has no order number or accepted order source to prove it is an order.`,
    );
  if (input.retainedVendorExpenses.length === 0)
    return fail(
      `${input.shortcode} has no recorded order spending yet; add or import order items before merging a charge from another store.`,
    );
  if (input.retainedVendorExpenses.some((line) => line.cost === null))
    return fail(
      `${input.shortcode} has an unpriced expense line; price it before merging a charge from another store.`,
    );
  return ok;
}

export type MergeMetadataRow = {
  id: string;
  vendorId: string;
  vendorAccountId: string | null;
  accountPartyId: string | null;
  purchaserOverrideId: string | null;
  itemizationExpectation: string | null;
  spendingCategoryId: string | null;
  sourceCurrency: string | null;
  pointsAccountId: FinancialAccountId | null;
  pointsUsed: number | null;
  lifecycleDisposition: "active" | "cancelled" | "refunded";
};

/** Whole-set metadata preflight mirroring `carryChargeMetadata` before the first write. */
export function checkCrossStoreMetadataPreflight(
  keeper: MergeMetadataRow,
  donors: readonly MergeMetadataRow[],
  shopOrderParties: readonly (string | null)[],
): PolicyCheckResult {
  const projected = { ...keeper };
  const parties = new Set<string>();
  const addParty = (id: string | null) => {
    if (id) parties.add(id);
  };
  addParty(keeper.purchaserOverrideId ?? keeper.accountPartyId);
  for (const party of shopOrderParties) addParty(party);

  for (const donor of donors) {
    if (
      projected.itemizationExpectation &&
      donor.itemizationExpectation &&
      projected.itemizationExpectation !== donor.itemizationExpectation
    )
      return fail(
        "These Purchases have conflicting itemization expectations. Review their expectations before merging.",
      );
    if (
      projected.spendingCategoryId &&
      donor.spendingCategoryId &&
      projected.spendingCategoryId !== donor.spendingCategoryId
    )
      return fail(
        "These Purchases have conflicting spending categories. Preserve item overrides and review their defaults before merging.",
      );
    if (
      projected.purchaserOverrideId &&
      donor.purchaserOverrideId &&
      projected.purchaserOverrideId !== donor.purchaserOverrideId
    )
      return fail(
        "These Purchases have conflicting purchaser overrides. Reconcile them before merging.",
      );
    if (
      donor.vendorId === projected.vendorId &&
      projected.vendorAccountId &&
      donor.vendorAccountId &&
      projected.vendorAccountId !== donor.vendorAccountId
    )
      return fail("These Purchases belong to different vendor accounts.");
    addParty(donor.purchaserOverrideId ?? donor.accountPartyId);
    if (parties.size > 1)
      return fail(
        "The Shop owner or purchase account conflicts with the buyer on the other Purchase.",
      );
    if (
      projected.sourceCurrency &&
      donor.sourceCurrency &&
      projected.sourceCurrency !== donor.sourceCurrency
    )
      return fail(
        `These Purchases were stated in different currencies (${projected.sourceCurrency} and ${donor.sourceCurrency}). Reconcile them before merging.`,
      );
    const pointsReason = pointsConflict(projected, donor);
    if (pointsReason) return fail(pointsReason);

    const carriedPoints = carryPoints(projected, donor);
    Object.assign(projected, {
      vendorAccountId:
        donor.vendorId === projected.vendorId
          ? (projected.vendorAccountId ?? donor.vendorAccountId)
          : projected.vendorAccountId,
      purchaserOverrideId:
        projected.purchaserOverrideId ?? donor.purchaserOverrideId,
      spendingCategoryId:
        projected.spendingCategoryId ?? donor.spendingCategoryId,
      itemizationExpectation:
        projected.itemizationExpectation ?? donor.itemizationExpectation,
      sourceCurrency: projected.sourceCurrency ?? donor.sourceCurrency,
      pointsAccountId:
        carriedPoints.pointsAccountId ?? projected.pointsAccountId,
      pointsUsed: carriedPoints.pointsUsed ?? projected.pointsUsed,
    });
  }
  return ok;
}

export type SettlementAdjustmentPlan = {
  action: "none" | "create" | "update" | "retire";
  existingExpenseId?: string;
  deltaMinor: bigint;
  date: string | null;
};

/** Pure settlement calculation for cross-store merges (USD, manual FX, or non-manual FX snap). */
export function planCrossStoreSettlement(input: {
  sourceCurrency: string | null;
  fxStatus: string | null;
  retainedSpendMinor: bigint;
  totalBankAllocatedMinor: bigint;
  alreadyAllocatedStoredValueMinor: bigint;
  recordedStoredValueMinor: bigint;
  storedValueConflicting: boolean;
  hasPendingBankAllocation: boolean;
  effectiveDate: string | null;
  existingAdjustment: {
    id: string;
    shortcode: string;
    cost: bigint | null;
    protected: boolean;
  } | null;
}):
  | {
      ok: true;
      mode: "usd" | "foreign_manual" | "fx_snap";
      adjustment: SettlementAdjustmentPlan;
      unbackedStoredValueMinor: bigint;
    }
  | { ok: false; reason: string } {
  if (input.storedValueConflicting)
    return fail(
      "Accepted order sources disagree on the gift card or store credit amount; review the order before merging.",
    );
  const unbackedStoredValueMinor =
    input.recordedStoredValueMinor > input.alreadyAllocatedStoredValueMinor
      ? input.recordedStoredValueMinor - input.alreadyAllocatedStoredValueMinor
      : 0n;
  const effectivePaidMinor =
    input.totalBankAllocatedMinor + unbackedStoredValueMinor;
  const existing = input.existingAdjustment;

  if (isForeignCurrency(input.sourceCurrency) && input.fxStatus !== "manual") {
    if (existing?.protected)
      return fail(
        `Cannot retire settlement adjustment ${existing.shortcode} because it is edited or has linked attachments or attributions.`,
      );
    return {
      ok: true,
      mode: "fx_snap",
      adjustment: {
        action: existing ? "retire" : "none",
        ...(existing ? { existingExpenseId: existing.id } : {}),
        deltaMinor: 0n,
        date: input.effectiveDate,
      },
      unbackedStoredValueMinor,
    };
  }

  const deltaMinor = effectivePaidMinor - input.retainedSpendMinor;
  const isManualForeign =
    isForeignCurrency(input.sourceCurrency) && input.fxStatus === "manual";

  if (isManualForeign) {
    if (
      deltaMinor !== 0n &&
      !isWithinForeignFxTolerance(effectivePaidMinor, input.retainedSpendMinor)
    ) {
      const limit = foreignFxToleranceMinor(
        input.retainedSpendMinor > 0n
          ? input.retainedSpendMinor
          : effectivePaidMinor,
      );
      return fail(
        `Cannot merge: paid total (${formatCurrency(minorToMoney(effectivePaidMinor))}) differs from manual foreign-currency expenses (${formatCurrency(minorToMoney(input.retainedSpendMinor))}) by more than the ${formatCurrency(minorToMoney(limit))} FX tolerance.`,
      );
    }
  } else if (absMinor(deltaMinor) > PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR) {
    return fail(
      `Cannot merge: paid total (${formatCurrency(minorToMoney(effectivePaidMinor))}) differs from the order's expenses (${formatCurrency(minorToMoney(input.retainedSpendMinor))}) by ${formatCurrency(minorToMoney(absMinor(deltaMinor)))}, which exceeds the ${formatCurrency(RECONCILIATION_TOLERANCE)} settlement tolerance.`,
    );
  }

  if (deltaMinor !== 0n && input.hasPendingBankAllocation)
    return fail(
      "Cannot book a settlement adjustment while a linked bank charge is still pending. Wait for the charge to post and try again.",
    );

  let action: SettlementAdjustmentPlan["action"] = "none";
  if (existing) {
    if (existing.cost === deltaMinor) action = "none";
    else if (existing.protected)
      return fail(
        `Cannot update settlement adjustment ${existing.shortcode} because it is edited or has linked attachments or attributions.`,
      );
    else action = deltaMinor === 0n ? "retire" : "update";
  } else if (deltaMinor !== 0n) {
    action = "create";
  }

  return {
    ok: true,
    mode: isManualForeign ? "foreign_manual" : "usd",
    adjustment: {
      action,
      ...(existing ? { existingExpenseId: existing.id } : {}),
      deltaMinor,
      date: input.effectiveDate,
    },
    unbackedStoredValueMinor,
  };
}
