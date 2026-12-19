import {
  classifyPurchaseExpenseSides,
  type PurchaseExpenseSide,
  type PurchaseExpenseSideAllocationInput,
  type PurchaseExpenseSidePurchaseInput,
} from "./expense-side";

/**
 * Live Expense rows after provenance has identified costs carried by another line.
 * Delegates charge/refund side classification to `classifyPurchaseExpenseSides`
 * (honoring caller-provided `refundPaired` as refund evidence) so charges see
 * full gross capacity and refunds link against existing refund/adjustment
 * credits (including later-dated or later-claimed adjustments) without creating
 * duplicate aggregate Expenses.
 */
export function bookingAction(input: {
  economicRole: string;
  transactionAmountMinor: bigint;
  purchase?: PurchaseExpenseSidePurchaseInput;
  allocations?: readonly PurchaseExpenseSideAllocationInput[];
  expenses: readonly {
    costMinor: bigint | null;
    future: boolean;
    economicRole: string;
    lineKind: string;
    carriedElsewhere: boolean;
    /** `isRefundPairedLine`: returned money, never charge capacity. */
    refundPaired: boolean;
    date?: string | null;
    sourceCurrency?: string | null;
    sourceCostMinor?: number | null;
    bookingTransactionCode?: string | null;
    bookingTransactionKind?: string | null;
    claimDates?: readonly string[];
  }[];
  previouslySettledMinor: bigint;
}) {
  const vendorLines = input.expenses.filter(
    (line) =>
      !line.future && line.economicRole === "vendor" && !line.carriedElsewhere,
  );
  if (
    input.economicRole === "vendor" &&
    vendorLines.some((line) => line.costMinor === null)
  )
    return {
      kind: "refused" as const,
      reason:
        "Finish pricing the existing Expense lines before linking settlement.",
    };
  if (
    input.economicRole === "vendor" &&
    vendorLines.some((line) => line.lineKind === "unclassified")
  )
    return {
      kind: "refused" as const,
      reason:
        "Classify the unresolved receipt roles before linking settlement; their amounts may already cover this transaction.",
    };
  const negative = input.transactionAmountMinor < 0n;
  const adapted = vendorLines.map((line) => ({
    line,
    economicRole: line.economicRole,
    lineKind: line.lineKind,
    date: line.date ?? null,
    costMinor: line.costMinor,
    sourceCurrency: line.sourceCurrency ?? null,
    sourceCostMinor: line.sourceCostMinor ?? null,
    bookingTransactionCode: line.bookingTransactionCode ?? null,
    bookingTransactionKind: line.refundPaired
      ? "refund"
      : (line.bookingTransactionKind ?? null),
    claimDates: line.claimDates,
  }));
  const sides = classifyPurchaseExpenseSides({
    purchase: input.purchase ?? { date: null },
    expenses: adapted,
    allocations: input.allocations ?? [],
  });
  const targetSide: PurchaseExpenseSide = negative ? "refund" : "charge";
  const bookedMinor = adapted
    .filter((entry) => {
      let side = sides.get(entry) ?? "out_of_scope";
      // When dates are absent on legacy callers, an unbooked negative principal
      // line is still a returned-item credit rather than a receipt discount.
      if (
        side === "charge" &&
        !entry.line.refundPaired &&
        entry.bookingTransactionCode === null &&
        entry.costMinor !== null &&
        entry.costMinor < 0n &&
        entry.lineKind === "principal"
      ) {
        side = "refund";
      }
      return side === targetSide;
    })
    .reduce((sum, entry) => sum + (entry.costMinor ?? 0n), 0n);
  const difference = bookedMinor - input.previouslySettledMinor;
  const remainingMinor = negative
    ? difference < 0n
      ? difference
      : 0n
    : difference > 0n
      ? difference
      : 0n;
  const remaining = remainingMinor < 0n ? -remainingMinor : remainingMinor;
  const amount = negative
    ? -input.transactionAmountMinor
    : input.transactionAmountMinor;
  if (input.economicRole === "vendor" && remaining > 0n && remaining < amount)
    return {
      kind: "refused" as const,
      reason:
        "Existing Expenses cover only part of this transaction. Review the remaining amount and individual lines before booking.",
    };
  return {
    kind: "ready" as const,
    action:
      input.economicRole === "vendor" && remaining >= amount
        ? "link_existing"
        : "create_aggregate",
    existingBookedMinor: bookedMinor,
    previouslySettledMinor: input.previouslySettledMinor,
    remainingBookedMinor: remainingMinor,
  };
}
