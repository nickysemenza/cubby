import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { sumStockQuantities } from "~/domains/inventory/server/repo/stock-quantity";

import { describeDiscard, type DiscardShelf } from "./discard-preview";

const shelf = (
  stockCode: string,
  value: number,
  unit: string,
): DiscardShelf => ({
  id: parseShortcodeFor("inventory", stockCode),
  amount: { value, unit },
  location: {
    id: parseShortcodeFor("location", "LOC-ACDE2"),
    name: "Synthetic shelf",
  },
});

describe("discard quantity preview", () => {
  it("uses the sole measured shelf to prefill a ledger-only discard", () => {
    const measured = shelf("INV-ACDE2", 0.25, "kg");
    expect(
      describeDiscard([measured], {
        quantity: null,
        adjustInventory: false,
        inventoryEntryId: null,
        requestedQuantity: null,
      }),
    ).toMatchObject({
      selectedShelf: measured,
      defaultQuantity: 0.25,
      needsShelfChoice: false,
    });
  });

  it("asks for a shelf to determine the unit when ledger-only stock uses different units", () => {
    const measured = shelf("INV-ACDE2", 0.25, "kg");
    const counted = shelf("INV-ACDE3", 2, "each");
    const input = {
      quantity: 0.25,
      adjustInventory: false,
      requestedQuantity: null,
    };
    expect(
      describeDiscard([measured, counted], {
        ...input,
        inventoryEntryId: null,
      }),
    ).toMatchObject({ selectedShelf: null, needsShelfChoice: true });
    expect(
      describeDiscard([measured, counted], {
        ...input,
        inventoryEntryId: measured.id,
      }),
    ).toMatchObject({ selectedShelf: measured, needsShelfChoice: false });
  });

  it("treats whole and partial quantities in measured stock consistently", () => {
    const held = sumStockQuantities(0.1, 0.7);
    const measured = shelf("INV-ACDE2", held, "kg");
    const input = {
      adjustInventory: true,
      inventoryEntryId: measured.id,
      requestedQuantity: null,
    };
    expect(
      describeDiscard([measured], { ...input, quantity: 0.8 }).warning,
    ).toMatchObject({
      tone: "warning",
      message: expect.stringMatching(/empties/),
    });
    expect(
      describeDiscard([measured], { ...input, quantity: 0.1 }).warning,
    ).toBeNull();
    expect(sumStockQuantities(0.3, -0.1)).toBe(0.2);
    expect(sumStockQuantities(0.123456789012345, 1e-15)).toBe(
      0.123456789012346,
    );
  });
});
