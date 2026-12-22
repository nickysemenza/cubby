import {
  isPurchaseAdjustmentExpense,
  type ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";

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
