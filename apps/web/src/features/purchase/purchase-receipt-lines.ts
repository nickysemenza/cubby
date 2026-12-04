import {
  isPurchaseAdjustmentExpense,
  type ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";

import { formatCount } from "~/lib/number-format";

export interface ReceiptLinePartition<T> {
  principal: T[];
  adjustments: T[];
}

/** Split receipt lines into purchased items vs taxes, discounts, shipping, and fees. */
export function partitionReceiptLines<T extends { lineKind: ExpenseLineKind }>(
  lines: readonly T[],
): ReceiptLinePartition<T> {
  const principal: T[] = [];
  const adjustments: T[] = [];
  for (const line of lines) {
    if (isPurchaseAdjustmentExpense(line)) adjustments.push(line);
    else principal.push(line);
  }
  return { principal, adjustments };
}

/** Hide a product subtitle when it repeats the expense line's own title. */
export function dedupedProductLabel(
  lineName: string,
  productName: string | null | undefined,
): string | null {
  if (!productName) return null;
  return productName.trim().toLowerCase() === lineName.trim().toLowerCase()
    ? null
    : productName;
}

/** True when a single-line title simply repeats the vendor or purchase title. */
export function matchesPurchaseTitle(
  purchaseTitle: string,
  lineLabel: string | null | undefined,
): boolean {
  if (!lineLabel) return false;
  return lineLabel.trim().toLowerCase() === purchaseTitle.trim().toLowerCase();
}

export function formatLineQuantity(
  quantity: number | null | undefined,
): string | null {
  if (quantity == null || quantity === 1) return null;
  const formatted = Number.isInteger(quantity)
    ? formatCount(quantity, 0)
    : formatCount(quantity, 2).replace(/\.?0+$/, "");
  return `×${formatted}`;
}
