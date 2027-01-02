import {
  financialTransactionSettlementViolation,
  purchaseSettlementAllowsMixedAllocations,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  type PurchaseShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import type { SettlementAllocationDraft } from "@cubby/schemas/purchase";
import { cents, dollars, moneyToMinor } from "@cubby/schemas/values/money";

import { formatCurrency } from "~/lib/number-format";

/**
 * The allocation form's rules, kept on the server so web and native share one
 * answer. All arithmetic is in integer cents: `0.1 + 0.2` is not `0.3`, and a
 * settlement that is off by a cent must never read as complete.
 */
/** `4250` -> `"42.50"`, the form the amount input takes; no float formatting involved. */
const centsToInput = (value: number) => {
  const magnitude = Math.abs(value);
  return `${value < 0 ? "-" : ""}${Math.trunc(magnitude / 100)}.${String(magnitude % 100).padStart(2, "0")}`;
};

/**
 * The first rows to show once a statement entry is chosen: a charge is
 * allocated to this Purchase up to its stated total and the rest is left for
 * another Purchase (a charge can settle several orders). A refund is never
 * capped by the stated total. An estimated foreign-currency total is only a
 * reference-rate guess, so a first charge up to 15% over it settles the whole
 * order rather than splitting the FX spread onto a blank row.
 */
export function proposeSettlementAllocations(
  purchaseId: string,
  transaction: {
    amount: number;
    kind: string;
    allocations?: readonly { purchaseId: string; amount: number }[];
  },
  purchase: {
    statedTotal: number | null;
    sourceCurrency?: string | null;
    fxStatus?: string | null;
  },
): SettlementAllocationDraft[] {
  const existing = transaction.allocations ?? [];
  const rows: SettlementAllocationDraft[] = existing.map((allocation) => ({
    purchaseId: allocation.purchaseId,
    amount: centsToInput(cents(allocation.amount)),
  }));
  const totalCents =
    cents(transaction.amount) -
    existing.reduce((sum, allocation) => sum + cents(allocation.amount), 0);
  // An accepted graph is never redistributed merely because it appeared as a
  // candidate for another order. Conflicting legacy over-allocation stays visible.
  if (
    totalCents === 0 ||
    Math.sign(totalCents) !== Math.sign(transaction.amount)
  )
    return rows;
  const statedCents = cents(purchase.statedTotal ?? 0);
  const target = rows.find((row) => row.purchaseId === purchaseId);
  const acceptedTargetCents = existing.reduce(
    (sum, allocation) =>
      allocation.purchaseId === purchaseId
        ? sum + cents(allocation.amount)
        : sum,
    0,
  );
  const fxEstimate =
    purchase.sourceCurrency != null &&
    purchase.fxStatus === "estimated" &&
    acceptedTargetCents === 0 &&
    totalCents <= Math.round(statedCents * 1.15);
  const firstCents =
    transaction.kind === "purchase" && statedCents > 0 && !fxEstimate
      ? Math.min(totalCents, Math.max(0, statedCents - acceptedTargetCents))
      : totalCents;
  if (firstCents !== 0) {
    if (target) target.amount = centsToInput(acceptedTargetCents + firstCents);
    else rows.push({ purchaseId, amount: centsToInput(firstCents) });
  }
  if (firstCents !== totalCents)
    rows.push({
      purchaseId: "",
      amount: centsToInput(totalCents - firstCents),
    });
  return rows;
}

interface SettlementAllocationCheck {
  /** The typed rows to save, or null while the draft cannot be saved. */
  allocations: { purchaseId: PurchaseShortcode; amount: number }[] | null;
  /** Dollars the valid rows add up to. */
  allocatedTotal: number;
  /** Dollars still to allocate (negative when over-allocated). */
  remaining: number;
  /** Why the draft cannot be saved; null when it can. */
  reason: string | null;
}

const rowLabel = (index: number) => `Row ${index + 1}`;

export function checkSettlementAllocationDraft(
  rows: readonly SettlementAllocationDraft[],
  transactionAmount: number,
  kind: FinancialTransactionKind,
): SettlementAllocationCheck {
  const totalCents = cents(transactionAmount);
  const parsed: { purchaseId: PurchaseShortcode; cents: number }[] = [];
  const seen = new Set<string>();
  let allocatedCents = 0;
  let reason: string | null = null;
  const refuse = (message: string) => {
    reason ??= message;
  };

  if (rows.length === 0) refuse("Add at least one Purchase.");
  rows.forEach((row, index) => {
    const code = purchaseShortcode.safeParse(row.purchaseId.trim());
    if (!code.success) {
      refuse(`${rowLabel(index)}: enter a Purchase code such as PUR-4K7M.`);
      return;
    }
    const purchaseId = code.data;
    const amount = row.amount.trim();
    if (!amount) {
      refuse(`${rowLabel(index)}: enter an amount.`);
      return;
    }
    if (!/^[+-]?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/u.test(amount)) {
      refuse(`${rowLabel(index)}: enter a decimal amount in whole cents.`);
      return;
    }
    let amountCents: number;
    try {
      amountCents = Number(moneyToMinor(Number(amount)));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      refuse(`${rowLabel(index)}: enter an amount within the supported range.`);
      return;
    }
    if (amountCents === 0) {
      refuse(`${rowLabel(index)}: enter a non-zero amount.`);
      return;
    }
    if (
      !purchaseSettlementAllowsMixedAllocations(kind) &&
      Math.sign(amountCents) !== Math.sign(totalCents)
    ) {
      refuse(
        `${rowLabel(index)}: the amount must have the same sign as the ${formatCurrency(transactionAmount)} statement entry.`,
      );
      return;
    }
    if (seen.has(purchaseId)) {
      refuse(`${rowLabel(index)}: ${purchaseId} is already allocated above.`);
      return;
    }
    seen.add(purchaseId);
    allocatedCents += amountCents;
    parsed.push({ purchaseId, cents: amountCents });
  });

  if (reason === null && allocatedCents !== totalCents)
    reason = `Allocations total ${formatCurrency(dollars(allocatedCents))}, not ${formatCurrency(transactionAmount)}.`;

  reason ??=
    financialTransactionSettlementViolation({
      linked: true,
      kind,
      amount: transactionAmount,
    })?.message ?? null;

  return {
    allocations:
      reason === null
        ? parsed.map((allocation) => ({
            purchaseId: allocation.purchaseId,
            amount: dollars(allocation.cents),
          }))
        : null,
    allocatedTotal: dollars(allocatedCents),
    remaining: dollars(totalCents - allocatedCents),
    reason,
  };
}
