type InvoiceLine = {
  lineKind: string | null;
  amountMinor: bigint | null;
  productId: string | null;
  quantity?: number;
};

type RecordedLine = {
  lineKind: string | null;
  cost: bigint | null;
  productId: string | null;
  productQuantity: number | null;
};

/** Prove a gross invoice breakdown without attributing its adjustments to Expenses. */
export function corroboratesRecordedInvoiceBreakdown(
  invoice: readonly InvoiceLine[],
  recorded: readonly RecordedLine[],
  gross: bigint,
) {
  if (gross <= 0n) return false;
  if (
    invoice.some((line) => line.amountMinor === null) ||
    recorded.some((line) => line.cost === null) ||
    invoice.reduce((total, line) => total + (line.amountMinor ?? 0n), 0n) !==
      gross ||
    recorded.reduce((total, line) => total + (line.cost ?? 0n), 0n) !== gross
  )
    return false;

  const invoiceItems = invoice.filter((line) => line.lineKind === "principal");
  const acquisitions = recorded.filter((line) => line.lineKind === "principal");
  if (!acquisitions.length || acquisitions.length !== invoiceItems.length)
    return false;

  const used = new Set<RecordedLine>();
  let added = 0n;
  let deducted = 0n;
  for (const line of invoiceItems) {
    if (
      line.amountMinor! < 0n ||
      !line.productId ||
      line.quantity === undefined ||
      line.quantity <= 0
    )
      return false;
    const [match, rival] = acquisitions.filter(
      (row) =>
        row.productId === line.productId &&
        row.productQuantity === line.quantity,
    );
    if (!match || rival || match.cost! < 0n || used.has(match)) return false;
    used.add(match);
    const delta = match.cost! - line.amountMinor!;
    if (delta > 0n) added += delta;
    else deducted -= delta;
  }

  // Remove only a unique exact already-recorded adjustment. The rest stay in
  // the invoice and can explain the signed differences in the recorded items.
  const adjustments = invoice.filter((line) => line.lineKind !== "principal");
  if (
    adjustments.some(
      (line) =>
        line.productId !== null ||
        !["tax", "shipping", "discount", "fee"].includes(line.lineKind ?? "") ||
        (line.lineKind === "discount"
          ? line.amountMinor! > 0n
          : line.amountMinor! < 0n),
    )
  )
    return false;
  const usedAdjustments = new Set<InvoiceLine>();
  for (const row of recorded) {
    if (row.lineKind === "principal") continue;
    const [match, rival] = adjustments.filter(
      (line) => line.lineKind === row.lineKind && line.amountMinor === row.cost,
    );
    if (
      row.productId !== null ||
      row.productQuantity !== null ||
      !match ||
      rival ||
      usedAdjustments.has(match)
    )
      return false;
    usedAdjustments.add(match);
  }

  let positive = 0n;
  let negative = 0n;
  for (const line of adjustments) {
    if (usedAdjustments.has(line)) continue;
    if (line.amountMinor! > 0n) positive += line.amountMinor!;
    else negative -= line.amountMinor!;
  }
  return added <= positive && deducted <= negative;
}
