import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import { cents, minorToMoney } from "@cubby/schemas/values/money";

import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import {
  foreignFxToleranceMinor,
  isForeignCurrency,
  isWithinForeignFxTolerance,
} from "~/domains/purchase-money/server/policy/order-match";
import { formatCurrency } from "~/lib/number-format";

export const SETTLEMENT_ADJUSTMENT_FIELD = "settlement-adjustment";
export const PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR = BigInt(
  cents(RECONCILIATION_TOLERANCE),
);

const BANK_ONLY_ACCOUNTS: ReadonlySet<string> = new Set([
  financialAccountIdentityKind.enum.credit_card,
  financialAccountIdentityKind.enum.bank_account,
]);

const absMinor = (v: bigint) => (v < 0n ? -v : v);
const ok = { ok: true } as const;
const fail = (reason: string) => ({ ok: false as const, reason });
const usd = (minor: bigint) => formatCurrency(minorToMoney(minor));

export type PolicyCheckResult = typeof ok | { ok: false; reason: string };

export type VerifyBankOnlyDonorInput = {
  shortcode: string;
  keeperShortcode: string;
  lifecycleDisposition: string;
  orderId: string | null;
  hasAcceptedOrderSource: boolean;
  isMarkedDistinctFromKeeper: boolean;
  isMarkedDistinctFromOtherDonor?: boolean;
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
    isTxMarkedDistinctFromOtherDonor?: boolean;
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
  const { shortcode: code, keeperShortcode: keep } = input;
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
    return fail(`${code} is marked distinct from ${keep}.`);
  if (input.isMarkedDistinctFromOtherDonor)
    return fail(
      `${code} is marked distinct from another Purchase in this merge.`,
    );
  if (input.allocations.length === 0)
    return fail(`${code} has no live bank charge.`);
  if (input.allocations.length !== 1)
    return fail(`${code} must hold exactly one live bank charge.`);

  const alloc = input.allocations[0]!;
  const { transaction: tx, account } = alloc;
  if (account.deletedAt !== null)
    return fail(`${code} is linked to a deleted financial account.`);
  if (!BANK_ONLY_ACCOUNTS.has(account.kind))
    return fail(
      `${code} is charged to a ${account.kind.replaceAll("_", " ")} account, not a bank or card account.`,
    );
  if (
    tx.deletedAt !== null ||
    !countsAsPosted(tx) ||
    tx.kind !== "purchase" ||
    tx.ledgerTransferId !== null ||
    tx.amount <= 0n ||
    alloc.amountMinor <= 0n ||
    tx.amount !== alloc.amountMinor
  )
    return fail(
      `${code} is not backed by a single live posted purchase charge.`,
    );
  if (
    alloc.txAllocationCount !== 1 ||
    alloc.txAllocationTotalMinor !== tx.amount
  )
    return fail(
      `Transaction ${tx.shortcode} on ${code} is split across another Purchase.`,
    );
  if (alloc.isTxMarkedDistinctFromKeeper)
    return fail(
      `Transaction ${tx.shortcode} on ${code} is marked distinct from ${keep}.`,
    );
  if (alloc.isTxMarkedDistinctFromOtherDonor)
    return fail(
      `Transaction ${tx.shortcode} on ${code} is marked distinct from another Purchase or charge in this merge.`,
    );
  if (alloc.isTxAlreadyOnKeeper)
    return fail(
      `Transaction ${tx.shortcode} on ${code} is already allocated to ${keep}.`,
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
  if (sole.cost !== alloc.amountMinor)
    return fail(
      `${code}'s placeholder spending does not match its bank charge amount.`,
    );
  if (input.hasUnsupportedDependencies)
    return fail(
      `${code} carries linked records (such as shipments, inventory, or offsets) and cannot be folded as a bank-only charge.`,
    );
  return ok;
}

/** Positive proof that the keeper is an active, priced order. */
export function verifyCrossStoreKeeper(input: {
  shortcode: string;
  lifecycleDisposition: string;
  orderId: string | null;
  hasAcceptedOrderSource: boolean;
  sameStoreOnly?: boolean;
  hasItemizedLines?: boolean;
  retainedVendorExpenses: readonly { cost: bigint | null }[];
}): PolicyCheckResult {
  const { shortcode: code } = input;
  if (input.lifecycleDisposition !== "active")
    return fail(`${code} is cancelled and cannot absorb a bank charge.`);
  if (
    input.orderId === null &&
    !input.hasAcceptedOrderSource &&
    !(input.sameStoreOnly && input.hasItemizedLines)
  )
    return fail(
      `${code} has no order number or accepted order source to prove it is an order.`,
    );
  if (input.retainedVendorExpenses.length === 0)
    return fail(
      `${code} has no recorded order spending yet; add or import order items before merging a bank charge.`,
    );
  if (input.retainedVendorExpenses.some((line) => line.cost === null))
    return fail(
      `${code} has an unpriced expense line; price it before merging a bank charge.`,
    );
  return ok;
}

export type SettlementAdjustmentPlan = {
  action: "none" | "create" | "update" | "retire";
  existingExpenseId?: string;
  deltaMinor: bigint;
  date: string | null;
};

/** Post-fold settlement decision for a merged Purchase (USD, manual FX, or post-snap non-manual FX). */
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
    }
  | { ok: false; reason: string } {
  if (input.storedValueConflicting)
    return fail(
      "Accepted order sources disagree on the gift card or store credit amount; review the order before merging.",
    );
  const unbackedSv =
    input.recordedStoredValueMinor > input.alreadyAllocatedStoredValueMinor
      ? input.recordedStoredValueMinor - input.alreadyAllocatedStoredValueMinor
      : 0n;
  const paid = input.totalBankAllocatedMinor + unbackedSv;
  const existing = input.existingAdjustment;

  if (isForeignCurrency(input.sourceCurrency) && input.fxStatus !== "manual") {
    if (input.retainedSpendMinor !== paid)
      return fail(
        `Cannot complete merge: final spending (${usd(input.retainedSpendMinor)}) does not match payments (${usd(paid)}).`,
      );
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
    };
  }

  const delta = paid - input.retainedSpendMinor;
  const manualFx =
    isForeignCurrency(input.sourceCurrency) && input.fxStatus === "manual";

  if (manualFx) {
    if (
      delta !== 0n &&
      !isWithinForeignFxTolerance(paid, input.retainedSpendMinor)
    ) {
      const limit = foreignFxToleranceMinor(
        input.retainedSpendMinor > 0n ? input.retainedSpendMinor : paid,
      );
      return fail(
        `Cannot merge: paid total (${usd(paid)}) differs from manual foreign-currency expenses (${usd(input.retainedSpendMinor)}) by more than the ${usd(limit)} FX tolerance.`,
      );
    }
  } else if (absMinor(delta) > PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR) {
    return fail(
      `Cannot merge: paid total (${usd(paid)}) differs from the order's expenses (${usd(input.retainedSpendMinor)}) by ${usd(absMinor(delta))}, which exceeds the ${formatCurrency(RECONCILIATION_TOLERANCE)} settlement tolerance.`,
    );
  }

  if (delta !== 0n && input.hasPendingBankAllocation)
    return fail(
      "Cannot book a settlement adjustment while a linked bank charge is still pending. Wait for the charge to post and try again.",
    );

  let action: SettlementAdjustmentPlan["action"] = "none";
  if (existing) {
    if (existing.cost === delta) action = "none";
    else if (existing.protected)
      return fail(
        `Cannot update settlement adjustment ${existing.shortcode} because it is edited or has linked attachments or attributions.`,
      );
    else action = delta === 0n ? "retire" : "update";
  } else if (delta !== 0n) {
    action = "create";
  }

  return {
    ok: true,
    mode: manualFx ? "foreign_manual" : "usd",
    adjustment: {
      action,
      ...(existing ? { existingExpenseId: existing.id } : {}),
      deltaMinor: delta,
      date: input.effectiveDate,
    },
  };
}
