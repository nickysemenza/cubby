import { formatCalendarDay } from "~/lib/date-format";

/**
 * A purchase's human label.
 *
 * `Purchase` has no `name` column — its human-readable title leads with the
 * vendor and optional `displayLabel` or date, keeping raw vendor `orderId`
 * values in their own qualifier/identifier slot instead of burying the vendor
 * behind an opaque order number.
 */
export type PurchaseLabelInput = {
  orderId: string | null;
  displayLabel?: string | null;
  vendorName?: string | null;
  date?: string | null;
};

export function purchaseLabel(purchase: PurchaseLabelInput): string {
  const vendor = purchase.vendorName?.trim() || null;
  const displayLabel = purchase.displayLabel?.trim() || null;
  const orderId = purchase.orderId?.trim() || null;
  if (displayLabel) {
    if (vendor && !displayLabel.toLowerCase().startsWith(vendor.toLowerCase()))
      return `${vendor} · ${displayLabel}`;
    return displayLabel;
  }
  if (vendor) {
    if (purchase.date)
      return `${vendor} · ${formatCalendarDay(purchase.date, "dateShort")}`;
    if (orderId) return `${vendor} · ${orderId}`;
    return vendor;
  }
  return orderId || "Purchase";
}
