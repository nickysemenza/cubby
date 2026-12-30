import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { priceInventoryGroup, replacementUnitPrice } from "./valuation";

const productId = testEntityId("product", "stock");
const good = {
  id: testShortcode("product", "PRD-TEST"),
  unitMappings: [],
  food: null,
  labelNutrition: null,
  measuredPrices: [],
};
const receipt = {
  id: testEntityId("expense", "receipt"),
  shortcode: testShortcode("expense", "EXP-TEST"),
  purchaseId: testEntityId("purchase", "purchase"),
  productId,
  date: "2026-03-01",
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

  it("lets the chosen replacement price beat a stored money mapping", () => {
    const [byWeight, byCount, free] = [12, 12, 0].map(
      (price, index) =>
        priceInventoryGroup(
          [index === 0 ? { ...item, amountValue: 100, amountUnit: "g" } : item],
          {
            ...good,
            unitMappings: [
              { a: { value: 1, unit: "each" }, b: { value: 100, unit: "g" } },
              { a: { value: 100, unit: "g" }, b: { value: 8, unit: "$" } },
            ],
          },
          [],
          price,
        )[0],
    );
    expect(byWeight?.evidence.replacementValue).toBe(12);
    expect(byCount?.evidence.replacementValue).toBe(12);
    expect(free?.evidence.replacementValue).toBe(0);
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

  it("keeps acquisition value unchanged while pricing replacement via measured prices when per-each replacement is absent", () => {
    const weighedGood = {
      ...good,
      measuredPrices: [
        {
          price: 6,
          amount: { value: 1, unit: "lb" },
          basis: "paid" as const,
          id: null,
          seller: null,
          seenOn: null,
          estimated: false,
          receiptCount: 2,
        },
      ],
    };
    const [weighed, unconvertible] = priceInventoryGroup(
      [
        { ...item, amountValue: 8, amountUnit: "oz" },
        { ...item, amountValue: 2, amountUnit: "cup" },
      ],
      weighedGood,
      [],
      null,
    );
    expect(weighed).toMatchObject({
      value: null,
      evidence: { basis: null, gap: "price", replacementValue: 3 },
    });
    expect(unconvertible).toMatchObject({
      value: null,
      evidence: { basis: null, gap: "price", replacementValue: null },
    });

    // When a per-each replacement price exists, it stays unchanged and wins.
    const [withPerEach] = priceInventoryGroup(
      [{ ...item, amountValue: 2, amountUnit: "each" }],
      weighedGood,
      [],
      10,
    );
    expect(withPerEach).toMatchObject({
      value: null,
      evidence: { replacementValue: 20 },
    });
  });
});

describe("replacementUnitPrice", () => {
  const realPrice = (price: number, seenOn: string) => ({
    price,
    estimated: false,
    seenOn,
  });
  const estimatedPrice = (price: number, seenOn = "2026-05-01") => ({
    price,
    estimated: true,
    seenOn,
  });
  const paid = (
    cost: number | null,
    quantity: number | null,
    date: string | null,
    id = "line-1",
  ) => ({ id, cost, quantity, date });

  it("picks the newer date between a real saved Price and the latest dated purchase, with ties going to the saved Price", () => {
    // Newer receipt beats older real saved Price.
    expect(
      replacementUnitPrice({
        savedPrice: realPrice(24, "2026-02-01"),
        paidLines: [
          paid(20, 2, "2026-01-15", "older"),
          paid(45, 3, "2026-03-10", "newer"),
        ],
        kitShare: 8,
      }),
    ).toBe(15);

    // Newer real saved Price beats older receipt.
    expect(
      replacementUnitPrice({
        savedPrice: realPrice(18, "2026-04-01"),
        paidLines: [paid(45, 3, "2026-03-10")],
        kitShare: 8,
      }),
    ).toBe(18);

    // Same date: real saved Price wins, including $0 (free).
    expect(
      replacementUnitPrice({
        savedPrice: realPrice(22, "2026-03-10"),
        paidLines: [paid(45, 3, "2026-03-10")],
        kitShare: 8,
      }),
    ).toBe(22);
    expect(
      replacementUnitPrice({
        savedPrice: realPrice(0, "2026-03-10"),
        paidLines: [paid(45, 3, "2026-03-10")],
        kitShare: 8,
      }),
    ).toBe(0);
  });

  it("ignores zero, negative, and incomplete purchase lines when picking real evidence", () => {
    expect(
      replacementUnitPrice({
        savedPrice: null,
        paidLines: [
          paid(0, 1, "2026-05-01", "free"),
          paid(-10, 1, "2026-05-02", "refund"),
          paid(30, null, "2026-05-03", "no-qty"),
          paid(null, 2, "2026-05-04", "no-cost"),
          paid(18, 2, "2026-02-01", "valid"),
        ],
        kitShare: 7,
      }),
    ).toBe(9);
  });

  it("falls back through estimated Price, kit share, and null", () => {
    // estimated saved Price beats kit share, including $0.
    expect(
      replacementUnitPrice({
        savedPrice: estimatedPrice(30),
        paidLines: [paid(0, 1, "2026-04-01")],
        kitShare: 8,
      }),
    ).toBe(30);
    expect(
      replacementUnitPrice({
        savedPrice: estimatedPrice(0),
        paidLines: [],
        kitShare: 8,
      }),
    ).toBe(0);

    // kit share is the last fallback.
    expect(
      replacementUnitPrice({
        savedPrice: null,
        paidLines: [],
        kitShare: 8.5,
      }),
    ).toBe(8.5);

    // Nothing available.
    expect(
      replacementUnitPrice({
        savedPrice: null,
        paidLines: [],
        kitShare: null,
      }),
    ).toBeNull();
  });
});
