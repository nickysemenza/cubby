export type CancellationLine = {
  id: string;
  offsetsExpenseId: string | null;
  purchaseId: string | null;
  future: boolean;
  economicRole: string;
  bookingTransactionCode: string | null;
  lineKind: string;
  cost: bigint | null;
  productId: string | null;
  productQuantity: number | null;
  productQuantityUnit?: string | null;
};

export function reversibleLine(row: CancellationLine) {
  return (
    !row.future &&
    row.economicRole === "vendor" &&
    row.cost !== null &&
    !row.bookingTransactionCode
  );
}

// Only a complete one-to-one inverse permits replay or bank-proven restoration.
export function hasCompleteCancellationOffsets(
  rows: readonly CancellationLine[],
) {
  const originals = new Map(
    rows.filter((row) => !row.offsetsExpenseId).map((row) => [row.id, row]),
  );
  if (!rows.length) return false;
  for (const row of rows) {
    if (!reversibleLine(row) || row.cost === null) return false;
    if (!row.offsetsExpenseId) continue;
    const line = originals.get(row.offsetsExpenseId);
    if (
      !line ||
      !line.purchaseId ||
      line.purchaseId !== row.purchaseId ||
      line.cost !== -row.cost ||
      row.lineKind !== line.lineKind ||
      row.productId !== line.productId ||
      row.productQuantity !==
        (line.productQuantity ? -line.productQuantity : null) ||
      (row.productQuantityUnit ?? null) !== (line.productQuantityUnit ?? null)
    )
      return false;
    originals.delete(line.id);
  }
  return [...originals.values()].every(
    (row) => row.cost === 0n && !row.productQuantity,
  );
}
