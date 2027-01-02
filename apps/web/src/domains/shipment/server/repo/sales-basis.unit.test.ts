import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { type SaleStockMovement, saleMovementBasis } from "./sales-basis";

const movement = (
  name: string,
  date: string | null,
  quantity: number | null,
  acquisitionMinor: number | null = null,
): SaleStockMovement => ({
  productId: "synthetic-product",
  expense: { id: parseShortcodeFor("expense", `EXP-${name}`), name },
  date,
  quantity,
  acquisitionMinor,
});

describe("sold-unit basis", () => {
  it("preserves the acquisition's cents across partial sales", () => {
    const bought = movement("BUYAA", "2026-01-01", 3, 1000);
    const sales = [
      movement("SAKEA", "2026-01-02", -1),
      movement("SAKEB", "2026-01-03", -1),
      movement("SAKEC", "2026-01-04", -1),
    ];
    const basis = saleMovementBasis([sales[1]!, bought, sales[0]!, sales[2]!]);
    expect(sales.map((sale) => basis.get(sale.expense.id)?.paidMinor)).toEqual([
      333, 334, 333,
    ]);
    expect(basis.get(sales[0]!.expense.id)?.lines).toEqual([bought.expense]);
  });

  it("leaves mixed remaining lots unknown until the previous stock is depleted", () => {
    const first = movement("BUYAA", "2026-01-01", 1, 800);
    const second = movement("BUYAB", "2026-01-02", 1, 1200);
    const ambiguous = movement("SAKEA", "2026-01-03", -1);
    const disposed = movement("DRUPX", "2026-01-04", -1);
    const third = movement("BUYAC", "2026-01-05", 1, 1800);
    const known = movement("SAKEB", "2026-01-06", -1);
    const basis = saleMovementBasis([
      first,
      second,
      ambiguous,
      disposed,
      third,
      known,
    ]);
    expect(basis.get(ambiguous.expense.id)).toBeUndefined();
    expect(basis.get(known.expense.id)).toEqual({
      paidMinor: 1800,
      lines: [third.expense],
    });
  });

  it("leaves unknown acquisitions and same-day ordering unresolved", () => {
    const unknown = movement("BUYAA", "2026-01-01", 1);
    const firstSale = movement("SAKEA", "2026-01-02", -1);
    const sameDay = movement("BUYAB", "2026-01-02", 1, 1200);
    const secondSale = movement("SAKEB", "2026-01-03", -1);
    expect(
      saleMovementBasis([unknown, firstSale, sameDay, secondSale]).size,
    ).toBe(0);
    expect(
      saleMovementBasis([movement("BUYAC", null, 1, 100), secondSale]).size,
    ).toBe(0);
  });

  it("does not pick which same-day sale gets the last priced unit", () => {
    const bought = movement("BUYAA", "2026-01-01", 1, 1500);
    const first = movement("SAKEA", "2026-01-02", -1);
    const second = movement("SAKEB", "2026-01-02", -1);
    const restocked = movement("BUYAB", "2026-01-03", 1, 1800);
    const third = movement("SAKEC", "2026-01-04", -1);
    const basis = saleMovementBasis([bought, first, second, restocked, third]);
    expect(basis.get(first.expense.id)).toBeUndefined();
    expect(basis.get(second.expense.id)).toBeUndefined();
    expect(basis.get(third.expense.id)?.paidMinor).toBe(1800);
  });

  it("retains earlier basis when an unknown quantity obscures later stock", () => {
    const acquired = movement("BUYAA", "2026-01-01", 3, 900);
    const priorSale = movement("SAKEA", "2026-01-02", -1);
    const unknown = movement("UNKNW", "2026-01-03", null);
    const sameDay = movement("SAKEB", "2026-01-03", -1);
    const laterSale = movement("SAKEC", "2026-01-04", -1);
    const restocked = movement("BUYAB", "2026-01-05", 1, 400);
    const latestSale = movement("SAKED", "2026-01-06", -1);
    const basis = saleMovementBasis([
      acquired,
      priorSale,
      unknown,
      sameDay,
      laterSale,
      restocked,
      latestSale,
    ]);
    expect([...basis]).toEqual([
      [priorSale.expense.id, { paidMinor: 300, lines: [acquired.expense] }],
    ]);
  });

  it("carries an unallocated concession through depletion of affected stock", () => {
    const acquired = movement("BUYAA", "2026-01-01", 3, 900);
    const priorSale = movement("SAKEA", "2026-01-02", -1);
    const concession = movement("ADJST", "2026-01-03", 0);
    const sameDay = movement("SAKEB", "2026-01-03", -1);
    const laterSale = movement("SAKEC", "2026-01-04", -1);
    const restocked = movement("BUYAB", "2026-01-05", 1, 400);
    const newSale = movement("SAKED", "2026-01-06", -1);
    const basis = saleMovementBasis([
      acquired,
      priorSale,
      concession,
      sameDay,
      laterSale,
      restocked,
      newSale,
    ]);
    expect([...basis]).toEqual([
      [priorSale.expense.id, { paidMinor: 300, lines: [acquired.expense] }],
      [newSale.expense.id, { paidMinor: 400, lines: [restocked.expense] }],
    ]);
  });

  it("keeps stock basis across repeated same-unit-cost restocks without float drift", () => {
    const first = movement("BUYAA", "2026-01-01", 5, 7);
    const partial = movement("SAKEA", "2026-01-02", -4);
    const restockOne = movement("BUYAB", "2026-01-03", 5, 7);
    const restockTwo = movement("BUYAC", "2026-01-04", 5, 7);
    const clear = movement("SAKEB", "2026-01-05", -11);
    const basis = saleMovementBasis([
      first,
      partial,
      restockOne,
      restockTwo,
      clear,
    ]);
    expect(basis.get(partial.expense.id)?.paidMinor).toBe(6);
    expect(basis.get(clear.expense.id)).toEqual({
      paidMinor: 15,
      lines: [first.expense, restockOne.expense, restockTwo.expense],
    });
  });
});
