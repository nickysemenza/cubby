import { reconcilePurchase } from "@cubby/schemas/purchase";
import { cents } from "@cubby/schemas/values/money";

/** The vendor expense and settlement totals `paperwork_mismatch` compares. */
export type PurchasePaperworkTotals = {
  statedTotal: number | null;
  vendorCount: number;
  vendorUnpricedCount: number;
  vendorTotal: number;
  vendorGrossTotal: number;
  vendorRefundCount: number;
  vendorChargeUsdNativeFeeTotal?: number;
  postedRefundTotal: number;
  postedChargeTotal: number;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
  vendorSourceTotalMinor?: number;
  vendorSourceGrossTotalMinor?: number;
  vendorSourceCount?: number;
  vendorSourceUnpricedCount?: number;
};

export function paperworkReconciles(r: PurchasePaperworkTotals): boolean {
  return (
    reconcilePurchase({
      statedTotal: r.statedTotal,
      expenseTotal: r.vendorTotal,
      expenseCount: r.vendorCount,
      unpricedExpenseCount: r.vendorUnpricedCount,
      grossExpenseTotal: r.vendorGrossTotal,
      refundExpenseCount: r.vendorRefundCount,
      chargeUsdNativeFeeTotal: r.vendorChargeUsdNativeFeeTotal,
      postedRefundTotal: r.postedRefundTotal,
      postedSettlementTotal:
        (cents(r.postedChargeTotal) + cents(r.postedRefundTotal)) / 100,
      sourceCurrency: r.sourceCurrency,
      sourceStatedTotalMinor: r.sourceStatedTotalMinor,
      sourceExpenseTotalMinor: r.vendorSourceTotalMinor,
      sourceGrossExpenseTotalMinor: r.vendorSourceGrossTotalMinor,
      sourceExpenseCount: r.vendorSourceCount ?? 0,
      sourceUnpricedExpenseCount: r.vendorSourceUnpricedCount,
    }) !== "mismatch"
  );
}
