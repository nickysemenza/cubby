import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { priceInventoryGroup } from "./valuation";

const productId = testEntityId("product", "stock");
const good = {
  id: testShortcode("product", "PRD-TEST"),
  unitMappings: [],
  food: null,
  labelNutrition: null,
};
const receipt = {
  id: testEntityId("expense", "receipt"),
  shortcode: testShortcode("expense", "EXP-TEST"),
  purchaseId: testEntityId("purchase", "purchase"),
  productId,
  cost: 10,
  quantity: 2,
};
const later = {
  ...receipt,
  id: testEntityId("expense", "later"),
  purchaseId: null,
  cost: 26,
};
const item = {
  id: testEntityId("inventory", "stock"),
  productId,
  amountValue: 1,
  amountUnit: "each",
};

describe("inventory acquisition valuation", () => {
  it("prices the remaining fraction using its receipt and exposes replacement separately", () => {
    const [exact, estimate, overReceipt] = priceInventoryGroup(
      [
        { ...item, sourceExpenseId: receipt.id },
        item,
        { ...item, amountValue: 3, sourceExpenseId: later.id },
      ],
      good,
      [receipt, later],
      40,
    );
    expect(exact).toMatchObject({
      value: 5,
      evidence: {
        basis: "receipt",
        sourceExpense: receipt.shortcode,
        replacementValue: 40,
      },
    });
    expect(estimate).toMatchObject({
      value: 9,
      evidence: {
        basis: "average_paid",
        sourceExpense: null,
        replacementValue: 40,
      },
    });
    expect(overReceipt).toMatchObject({
      value: 27,
      evidence: { basis: "average_paid" },
    });
  });

  it("does not claim the same receipt beyond its quantity across shelves", () => {
    const results = priceInventoryGroup(
      [
        { ...item, sourceExpenseId: receipt.id },
        { ...item, amountValue: 2, sourcePurchaseId: receipt.purchaseId },
      ],
      good,
      [receipt, later],
      null,
    );
    expect(results.map((row) => row.evidence.basis)).toEqual([
      "average_paid",
      "average_paid",
    ]);
  });

  it("uses the kit share only when no paid price for the component is known", () => {
    expect(priceInventoryGroup([item], good, [], 40, 6)[0]).toMatchObject({
      value: 6,
      evidence: { basis: "kit_share", replacementValue: 40 },
    });
    expect(
      priceInventoryGroup([item], good, [{ ...receipt, cost: 0 }], 40, 6)[0],
    ).toMatchObject({ value: 0, evidence: { basis: "average_paid" } });
  });

  it("preserves free receipts and distinguishes missing prices from missing conversions", () => {
    const [free, unmapped] = priceInventoryGroup(
      [
        { ...item, sourcePurchaseId: receipt.purchaseId },
        { ...item, amountUnit: "g" },
      ],
      good,
      [{ ...receipt, cost: 0 }],
      30,
    );
    expect(free).toMatchObject({
      value: 0,
      evidence: { basis: "receipt", gap: null },
    });
    expect(unmapped).toMatchObject({
      value: null,
      evidence: { gap: "conversion" },
    });
    expect(priceInventoryGroup([item], good, [], 0)[0]).toMatchObject({
      value: null,
      evidence: { gap: "price", replacementValue: 0 },
    });
  });

  it("uses a USDA portion to convert a weighed remainder to purchased units", () => {
    const [priced] = priceInventoryGroup(
      [
        {
          ...item,
          amountValue: 60,
          amountUnit: "g",
          sourceExpenseId: receipt.id,
        },
      ],
      {
        ...good,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 1, unit: "cup" },
            source: null,
          },
        ],
        food: {
          fdc_id: 123,
          legacyFoodInfo: null,
          foodInfo: {
            data_type: "foundation_food",
            description: "Synthetic dry food",
          },
          nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
          brandedFoodInfo: null,
          portionInfoRaw: [{ amount: 1, modifier: "cup", gram_weight: 120 }],
        },
      },
      [receipt],
      null,
    );
    expect(priced).toMatchObject({
      value: 2.5,
      evidence: { basis: "receipt" },
    });
  });
});
