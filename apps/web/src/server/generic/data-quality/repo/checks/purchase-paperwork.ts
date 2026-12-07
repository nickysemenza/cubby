import {
  RECONCILIATION_TOLERANCE,
  sourceReconciliationToleranceMinor,
} from "@cubby/schemas/purchase";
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
  /** The non-USD code a foreign purchase was stated in; null for USD. */
  sourceCurrency?: string | null;
  /** The stated total in source-currency minor units. */
  sourceStatedTotalMinor?: number | null;
  /** Net source-currency minor units of the vendor lines that carry one. */
  vendorSourceTotalMinor?: number;
  /** Positive source-priced vendor lines only, in source minor units. */
  vendorSourceGrossTotalMinor?: number;
  /** Vendor lines carrying a source cost. */
  vendorSourceCount?: number;
  /** Vendor lines stated in a foreign currency with no source cost yet. */
  vendorSourceUnpricedCount?: number;
};

/**
 * The foreign-currency twin of the USD rule, in the purchase's source
 * currency: the source-priced vendor lines agree with the source stated total
 * to one minor unit (none for a zero-decimal currency). USD-native lines (a
 * transfer fee added after the invoice) carry no source cost and stay out of
 * it. Mirrors `reconcilePurchase`: no source-priced line is `unknown`, not a
 * mismatch, and a posted refund explains only a USD gap.
 */
function sourcePaperworkReconciles(
  r: PurchasePaperworkTotals,
  sourceCurrency: string,
  sourceStatedTotalMinor: number,
): boolean {
  const tolerance = sourceReconciliationToleranceMinor(sourceCurrency);
  const sourceTotal = r.vendorSourceTotalMinor ?? 0;
  if (Math.abs(sourceTotal - sourceStatedTotalMinor) <= tolerance) return true;
  if ((r.vendorSourceCount ?? 0) === 0) return true;
  if (r.vendorUnpricedCount > 0 || (r.vendorSourceUnpricedCount ?? 0) > 0)
    return false;
  if (r.statedTotal !== null) {
    const usdTolerance = cents(RECONCILIATION_TOLERANCE);
    const usdDelta = cents(r.vendorTotal) - cents(r.statedTotal);
    if (usdDelta < -usdTolerance && cents(r.postedRefundTotal) === usdDelta)
      return true;
  }
  return (
    r.vendorRefundCount > 0 &&
    Math.abs(sourceTotal) <= tolerance &&
    Math.abs((r.vendorSourceGrossTotalMinor ?? 0) - sourceStatedTotalMinor) <=
      tolerance &&
    cents(r.postedChargeTotal) + cents(r.postedRefundTotal) === 0
  );
}

/**
 * Whether the vendor lines agree with the stated total. They agree within
 * tolerance; or, short of it, by exactly the refunds that posted; or, when the
 * paperwork refunds the whole order (its gross lines match the stated total
 * and refund lines net them to zero) and no money moved on net (neither the
 * charge nor the refund posted, or both did), the stated original total is
 * the order's history, not a discrepancy. A foreign-currency purchase with a
 * source stated total compares in that currency instead.
 */
export function paperworkReconciles(r: PurchasePaperworkTotals): boolean {
  if (r.sourceCurrency != null && r.sourceStatedTotalMinor != null) {
    if (r.vendorCount === 0) return true;
    return sourcePaperworkReconciles(
      r,
      r.sourceCurrency,
      r.sourceStatedTotalMinor,
    );
  }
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
