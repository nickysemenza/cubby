import type { ShipmentSalesOutput } from "@cubby/schemas/shipment-fields";
import { groupBy } from "es-toolkit";

type ExpenseRef =
  ShipmentSalesOutput["sales"][number]["items"][number]["expense"];

export type SaleStockMovement = {
  productId: string;
  expense: ExpenseRef;
  date: string | null;
  quantity: number;
  /** Only a paid, actual acquisition with a known quantity supplies basis. */
  acquisitionMinor: number | null;
};

type KnownBasis = { paidMinor: number; lines: ExpenseRef[] };

type Stock = {
  quantity: number;
  priced: {
    acquired: number;
    paidMinor: number;
    lines: ExpenseRef[];
  } | null;
};

const sameQuantity = (left: number, right: number) =>
  Math.abs(left - right) <=
  Number.EPSILON * Math.max(Math.abs(left), Math.abs(right)) * 8;

/**
 * A Product's remaining stock carries basis while all available units have
 * the same documented unit cost. No lot-order assumption resolves mixed
 * costs. A dated depletion clears earlier ambiguity for later acquisitions.
 */
export function saleMovementBasis(movements: readonly SaleStockMovement[]) {
  const byProduct = groupBy(movements, (row) => row.productId);
  const basis = new Map<ExpenseRef["id"], KnownBasis>();
  for (const rows of Object.values(byProduct)) {
    if (rows.some(({ date }) => date === null)) continue;
    const days = groupBy(rows, (row) => row.date!);
    const stock: Stock = { quantity: 0, priced: null };
    for (const date of Object.keys(days).sort()) {
      const day = days[date]!;
      const added = day.filter(({ quantity }) => quantity > 0);
      const removed = day.filter(({ quantity }) => quantity < 0);
      // Without an event order, every removal that day must fit in earlier stock.
      const removedQuantity = removed.reduce(
        (total, row) => total - row.quantity,
        0,
      );
      const pricedDay =
        added.length === 0 &&
        (removedQuantity <= stock.quantity ||
          sameQuantity(removedQuantity, stock.quantity));
      for (const row of removed.toSorted((a, b) =>
        a.expense.id.localeCompare(b.expense.id),
      )) {
        const amount = -row.quantity;
        const remaining = sameQuantity(stock.quantity, amount)
          ? 0
          : stock.quantity - amount;
        if (pricedDay && stock.priced && remaining >= 0) {
          const { paidMinor, acquired, lines } = stock.priced;
          // Differences of rounded remaining basis preserve the original
          // cents across partial sales of a single acquisition.
          basis.set(row.expense.id, {
            paidMinor:
              Math.round((paidMinor * stock.quantity) / acquired) -
              Math.round((paidMinor * remaining) / acquired),
            lines: [...lines],
          });
        }
        stock.quantity = remaining;
        if (remaining <= 0) stock.priced = null;
      }
      for (const row of added) {
        const paid = row.acquisitionMinor;
        if (removed.length > 0 || paid === null) {
          stock.priced = null;
        } else if (stock.quantity === 0) {
          stock.priced = {
            acquired: row.quantity,
            paidMinor: paid,
            lines: [row.expense],
          };
        } else if (
          stock.priced &&
          stock.priced.paidMinor / stock.priced.acquired === paid / row.quantity
        ) {
          const remainingMinor =
            (stock.priced.paidMinor * stock.quantity) / stock.priced.acquired;
          stock.priced = {
            acquired: stock.quantity + row.quantity,
            paidMinor: remainingMinor + paid,
            lines: [...stock.priced.lines, row.expense],
          };
        } else {
          stock.priced = null;
        }
        stock.quantity += row.quantity;
      }
      // An unrecorded earlier acquisition cannot consume later stock.
      stock.quantity = Math.max(stock.quantity, 0);
    }
  }
  return basis;
}
