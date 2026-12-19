import { isRefundPairedLine, type RefundPairAllocation } from "./refund-paired";

export type PurchaseExpenseSide = "charge" | "refund" | "out_of_scope";

export type PurchaseExpenseSidePurchaseInput = {
  date: string | null;
  statedTotalMinor?: bigint | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
};

export type PurchaseExpenseSideLineInput = {
  economicRole: string;
  lineKind: string;
  date: string | null;
  costMinor: bigint | null;
  sourceCurrency?: string | null;
  sourceCostMinor?: number | null;
  bookingTransactionCode?: string | null;
  bookingTransactionKind?: string | null;
  /** Optional source-claim occurredOn dates (Calendar refund evidence). */
  claimDates?: readonly string[];
};

export type PurchaseExpenseSideAllocationInput = {
  transactionKind: string;
  /** Optional fields enabling exact `isRefundPairedLine` matching. */
  transactionCode?: string;
  amountMinor?: bigint;
  /** Defaults to `true` when omitted (callers usually pre-filter live non-void allocations). */
  live?: boolean;
};

const CHARGE_BOOKING_KINDS = new Set(["purchase", "adjustment", "fee"]);

type PendingSide = PurchaseExpenseSide | "deferred_negative" | "deferred_fee";

type AllocationSummary = {
  refundPairAllocations: RefundPairAllocation[];
  hasRefundAllocation: boolean;
  hasPositiveChargeAllocation: boolean;
};

function summarizeAllocations(
  allocations: readonly PurchaseExpenseSideAllocationInput[],
): AllocationSummary {
  const refundPairAllocations: RefundPairAllocation[] = [];
  let hasRefundAllocation = false;
  let hasPositiveChargeAllocation = false;

  for (const allocation of allocations) {
    if (allocation.live === false) continue;
    if (allocation.transactionKind === "refund") {
      hasRefundAllocation = true;
    } else if (
      CHARGE_BOOKING_KINDS.has(allocation.transactionKind) &&
      (allocation.amountMinor === undefined || allocation.amountMinor > 0n)
    ) {
      hasPositiveChargeAllocation = true;
    }
    if (
      allocation.transactionCode !== undefined &&
      allocation.amountMinor !== undefined
    ) {
      refundPairAllocations.push({
        transactionCode: allocation.transactionCode,
        amountMinor: allocation.amountMinor,
        live: true,
      });
    }
  }

  return {
    refundPairAllocations,
    hasRefundAllocation,
    hasPositiveChargeAllocation,
  };
}

function currencyHelpers(purchase: PurchaseExpenseSidePurchaseInput) {
  const foreignCurrency = purchase.sourceCurrency ?? null;
  const isForeignStated =
    foreignCurrency !== null &&
    purchase.sourceStatedTotalMinor !== null &&
    purchase.sourceStatedTotalMinor !== undefined;

  const isForeignLine = (line: PurchaseExpenseSideLineInput): boolean =>
    foreignCurrency !== null &&
    line.sourceCurrency === foreignCurrency &&
    line.sourceCostMinor !== null &&
    line.sourceCostMinor !== undefined;

  const signedAmountOf = (line: PurchaseExpenseSideLineInput): bigint | null =>
    isForeignLine(line) ? BigInt(line.sourceCostMinor!) : line.costMinor;

  const statedMinor: bigint | null = isForeignStated
    ? BigInt(purchase.sourceStatedTotalMinor!)
    : foreignCurrency === null
      ? (purchase.statedTotalMinor ?? null)
      : null;

  const receiptCostOf = (line: PurchaseExpenseSideLineInput): bigint | null => {
    if (isForeignStated) {
      return isForeignLine(line) ? BigInt(line.sourceCostMinor!) : null;
    }
    return foreignCurrency === null ? line.costMinor : null;
  };

  return { signedAmountOf, statedMinor, receiptCostOf };
}

function classifyInitialSide(
  line: PurchaseExpenseSideLineInput,
  refundPairAllocations: readonly RefundPairAllocation[],
  signedAmount: bigint | null,
): PendingSide {
  if (line.economicRole !== "vendor") return "out_of_scope";

  const txKind = line.bookingTransactionKind ?? null;
  if (
    txKind === "refund" ||
    isRefundPairedLine(
      {
        costMinor: line.costMinor,
        bookingTransactionCode: line.bookingTransactionCode ?? null,
      },
      refundPairAllocations,
    )
  ) {
    return "refund";
  }
  if (txKind !== null) {
    return CHARGE_BOOKING_KINDS.has(txKind) ? "charge" : "out_of_scope";
  }

  if (signedAmount !== null && signedAmount < 0n) {
    return line.lineKind === "discount" ? "charge" : "deferred_negative";
  }
  if (signedAmount !== null && signedAmount > 0n) {
    if (line.lineKind === "discount") return "refund";
    if (line.lineKind === "fee") return "deferred_fee";
  }
  return "charge";
}

function isAfterPurchaseDate(
  purchaseDate: string | null,
  lineDate: string | null,
): boolean {
  return purchaseDate !== null && lineDate !== null && lineDate > purchaseDate;
}

function hasLaterClaimDate(
  purchaseDate: string | null,
  claimDates: readonly string[] | undefined,
): boolean {
  return (
    purchaseDate !== null &&
    (claimDates?.some((claimDate) => claimDate > purchaseDate) ?? false)
  );
}

/**
 * Single authoritative charge/refund side classifier for a Purchase's Expense
 * lines, shared by FX snap (`partitionExpensesBySide`), Calendar spending
 * events (`buildPurchaseSpendingEvents`), and mirrored in SQL by
 * `vendorExpenseAggregate`.
 *
 * Precedence per line:
 * 1. `economicRole !== "vendor"` -> `"out_of_scope"`.
 * 2. `bookingTransactionKind === "refund"` OR `isRefundPairedLine(line, liveAllocations)`
 *    -> `"refund"` (covers receipt-first `other_adjustment` and statement-first
 *    aggregate `principal` refund bookings alike).
 * 3. `bookingTransactionKind` in `["purchase", "adjustment", "fee"]` -> `"charge"`;
 *    any other non-null `bookingTransactionKind` (e.g. `"income"`) -> `"out_of_scope"`.
 * 4. Unbooked lines:
 *    - Negative `discount` -> `"charge"`; positive `discount` (clawback) -> `"refund"`.
 *    - Negative non-discount -> `"refund"` when the Purchase has a live `refund`
 *      allocation, the line (or a source claim) is dated after `purchase.date`,
 *      initial non-fee charge lines already cover `statedTotal`, OR the Purchase
 *      has no charge-side evidence (return-only Purchase); otherwise `"charge"`
 *      (deposit/credit netted into the original receipt).
 *    - Positive `fee` -> `"refund"` when the Purchase has a refund (line or
 *      allocation) AND either the fee is dated after `purchase.date` on/after the
 *      earliest refund line date, OR non-fee charge lines already cover
 *      `statedTotal`; otherwise `"charge"`.
 *    - All other unbooked vendor lines -> `"charge"`.
 */
export function classifyPurchaseExpenseSides<
  L extends PurchaseExpenseSideLineInput,
>(input: {
  purchase: PurchaseExpenseSidePurchaseInput;
  expenses: readonly L[];
  allocations: readonly PurchaseExpenseSideAllocationInput[];
}): Map<L, PurchaseExpenseSide> {
  const { purchase, expenses, allocations } = input;
  const {
    refundPairAllocations,
    hasRefundAllocation,
    hasPositiveChargeAllocation,
  } = summarizeAllocations(allocations);
  const { signedAmountOf, statedMinor, receiptCostOf } =
    currencyHelpers(purchase);

  const initial = new Map<L, PendingSide>();
  let nonFeeChargeTotal = 0n;
  let hasInitialChargeLine = false;

  for (const line of expenses) {
    const side = classifyInitialSide(
      line,
      refundPairAllocations,
      signedAmountOf(line),
    );
    initial.set(line, side);
    if (side === "charge") {
      hasInitialChargeLine = true;
      const receiptCost = receiptCostOf(line);
      if (receiptCost !== null) nonFeeChargeTotal += receiptCost;
    }
  }

  const chargeLinesCoverStatedTotal =
    statedMinor !== null && nonFeeChargeTotal === statedMinor;
  const hasChargeSideEvidence =
    hasInitialChargeLine ||
    hasPositiveChargeAllocation ||
    (statedMinor !== null && statedMinor > 0n);

  for (const [line, side] of initial) {
    if (side !== "deferred_negative") continue;
    const receiptCost = receiptCostOf(line);
    const afterSale =
      hasRefundAllocation ||
      isAfterPurchaseDate(purchase.date, line.date) ||
      hasLaterClaimDate(purchase.date, line.claimDates) ||
      (receiptCost !== null && chargeLinesCoverStatedTotal) ||
      !hasChargeSideEvidence;
    initial.set(line, afterSale ? "refund" : "charge");
    if (!afterSale && receiptCost !== null) {
      nonFeeChargeTotal += receiptCost;
    }
  }

  let hasRefundLine = false;
  let earliestRefundDate: string | null = null;
  for (const [line, side] of initial) {
    if (side !== "refund") continue;
    hasRefundLine = true;
    if (
      line.date !== null &&
      (earliestRefundDate === null || line.date < earliestRefundDate)
    ) {
      earliestRefundDate = line.date;
    }
  }

  const hasRefund = hasRefundLine || hasRefundAllocation;
  const result = new Map<L, PurchaseExpenseSide>();

  for (const line of expenses) {
    const side = initial.get(line) ?? "out_of_scope";
    if (side === "charge" || side === "refund" || side === "out_of_scope") {
      result.set(line, side);
      continue;
    }
    const datedWithRefund =
      isAfterPurchaseDate(purchase.date, line.date) &&
      (earliestRefundDate === null || line.date! >= earliestRefundDate);
    const receiptCost = receiptCostOf(line);
    const outsideStatedTotal =
      receiptCost !== null &&
      statedMinor !== null &&
      nonFeeChargeTotal === statedMinor;
    result.set(
      line,
      hasRefund && (datedWithRefund || outsideStatedTotal)
        ? "refund"
        : "charge",
    );
  }

  return result;
}
