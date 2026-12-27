import { formatCurrency } from "~/lib/number-format";
import { formatUnitPrice } from "~/lib/unit-price-format";

export type PricePosition = "Low" | "High";

interface ComparisonPriceRow {
  id: string;
  lastPaid?: { price: number } | null;
  unitPrice?: { price: number; unit: string } | null;
}

export function comparisonPricePositions(rows: readonly ComparisonPriceRow[]) {
  const lastPaid = new Map<string, PricePosition>();
  const unitPrice = new Map<string, PricePosition>();
  const prices = rows.flatMap(({ id, lastPaid }) =>
    lastPaid && Number.isFinite(lastPaid.price)
      ? [{ id, price: lastPaid.price }]
      : [],
  );
  const units = new Map<string, typeof prices>();
  for (const row of rows) {
    if (!row.unitPrice || !Number.isFinite(row.unitPrice.price)) continue;
    const { price, unit } = row.unitPrice;
    const peers = units.get(unit) ?? [];
    peers.push({ id: row.id, price });
    units.set(unit, peers);
  }

  const markRange = (
    peers: typeof prices,
    positions: Map<string, PricePosition>,
    format: (price: number) => string,
  ) => {
    if (peers.length < 2) return;
    let low = Infinity;
    let high = -Infinity;
    for (const { price } of peers) {
      low = Math.min(low, price);
      high = Math.max(high, price);
    }
    const magnitude = Math.max(Math.abs(low), Math.abs(high));
    // Require a visible difference and at least one percent of the upper price.
    if (high - low < magnitude * 0.01 || format(high) === format(low)) return;
    for (const { id, price } of peers) {
      if (price === low) positions.set(id, "Low");
      if (price === high) positions.set(id, "High");
    }
  };

  markRange(prices, lastPaid, (price) =>
    formatCurrency(price, 2, { fixedCents: true }),
  );
  for (const peers of units.values()) {
    markRange(peers, unitPrice, formatUnitPrice);
  }
  return { lastPaid, unitPrice };
}
