import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import { cents } from "@cubby/shared";

/** The dollar totals `paperwork_mismatch` compares, read per Purchase. */
export type PurchasePaperworkTotals = {
  statedTotal: number | null;
  vendorCount: number;
  vendorUnpricedCount: number;
  /** Net of every vendor line, refund lines included. */
  vendorTotal: number;
  /** Positive vendor lines only: what the order charged before refunds. */
  vendorGrossTotal: number;
  /** Vendor lines below zero: a refund recorded on the paperwork. */
  vendorRefundCount: number;
  /** Posted refunds, negative. */
  postedRefundTotal: number;
  /** Posted settling charges, positive. */
  postedChargeTotal: number;
};

/**
 * Whether the vendor lines agree with the stated total. They agree within
 * tolerance; or, short of it, by exactly the refunds that posted; or, when the
 * paperwork refunds the whole order (its gross lines match the stated total
 * and refund lines net them to zero) and no money moved on net (neither the
 * charge nor the refund posted, or both did), the stated original total is
 * the order's history, not a discrepancy.
 */
export function paperworkReconciles(r: PurchasePaperworkTotals): boolean {
  if (r.statedTotal === null || r.vendorCount === 0) return true;
  const tolerance = cents(RECONCILIATION_TOLERANCE);
  const delta = cents(r.vendorTotal) - cents(r.statedTotal);
  if (Math.abs(delta) <= tolerance) return true;
  if (r.vendorUnpricedCount > 0) return false;
  if (delta < -tolerance && cents(r.postedRefundTotal) === delta) return true;
  return (
    r.vendorRefundCount > 0 &&
    Math.abs(cents(r.vendorTotal)) <= tolerance &&
    Math.abs(cents(r.vendorGrossTotal) - cents(r.statedTotal)) <= tolerance &&
    cents(r.postedChargeTotal) + cents(r.postedRefundTotal) === 0
  );
}
