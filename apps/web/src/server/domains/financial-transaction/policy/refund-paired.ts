/** One allocation on the Purchase, read with its transaction's shortcode. */
export type RefundPairAllocation = {
  transactionCode: string;
  amountMinor: bigint;
  /** The allocation and its transaction are live and not void. */
  live: boolean;
};

/**
 * A refund-paired Expense line is money returned after the order: a credit
 * line whose booking transaction is a live credit allocated to the same
 * Purchase for exactly that amount. Receipt-first gift card refunds book it as
 * `other_adjustment`; statement-first refund bookings book it as an aggregate
 * `principal`. The shape, not the line kind, decides: either way the line sits
 * outside the order's gross total and outside charge capacity, and it is the
 * Expense that backs a returned credit.
 */
export function isRefundPairedLine(
  line: { costMinor: bigint | null; bookingTransactionCode: string | null },
  allocations: readonly RefundPairAllocation[],
): boolean {
  const { costMinor, bookingTransactionCode } = line;
  if (costMinor === null || costMinor >= 0n || !bookingTransactionCode)
    return false;
  return allocations.some(
    (allocation) =>
      allocation.live &&
      allocation.transactionCode === bookingTransactionCode &&
      allocation.amountMinor === costMinor,
  );
}
