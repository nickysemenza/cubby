import { parseEntityId } from "@cubby/schemas/identifiers";
import { productPriceFacts } from "@cubby/schemas/product-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { getProductDisplays } from "~/lib/unit-mapping-utils";
import {
  formatMeasuredPriceExplanation,
  formatMeasuredPriceLabel,
} from "~/lib/unit-price-format";

import { MAX_KIT_PROJECTION_DEPTH } from "./kit-projection";
import {
  collapsePriceObservations,
  type ProductPriceObservation,
  resolveProductPriceField,
  resolveProductPricing,
  summarizeAveragePriceGroups,
} from "./pricing";
import { expectedQuantitySql } from "./quantity-ledger";

describe("resolveProductPricing", () => {
  it("uses a weighted all-history unit cost", () => {
    expect(
      resolveProductPricing({
        knownCost: 34,
        knownExpenseCount: 2,
        unknownExpenseCount: 0,
        knownUnitCount: 5,
      }),
    ).toMatchObject({
      derivedPrice: 6.8,
      effectivePrice: 6.8,
      source: "derived",
      knownExpenseCount: 2,
      unknownExpenseCount: 0,
      knownUnitCount: 5,
      partial: false,
    });
  });

  it("uses the Expense-derived price over a saved Price while exposing partial derivation", () => {
    expect(
      resolveProductPricing(
        {
          knownCost: 10,
          knownExpenseCount: 1,
          unknownExpenseCount: 2,
          knownUnitCount: 3,
        },
        {
          id: testShortcode("price", "PRC-2345"),
          price: 9.99,
          estimated: false,
          seller: null,
        },
      ),
    ).toMatchObject({
      derivedPrice: 3.33,
      effectivePrice: 3.33,
      source: "derived",
      knownExpenseCount: 1,
      unknownExpenseCount: 2,
      knownUnitCount: 3,
      partial: true,
    });
  });

  it("falls back to the saved Price when no purchase quantity is known", () => {
    expect(
      resolveProductPricing(
        {
          knownCost: 0,
          knownExpenseCount: 0,
          unknownExpenseCount: 3,
          knownUnitCount: 0,
        },
        {
          id: testShortcode("price", "PRC-2345"),
          price: 9.99,
          estimated: false,
          seller: "Acme",
        },
      ),
    ).toMatchObject({
      derivedPrice: null,
      effectivePrice: 9.99,
      source: "derived",
      knownExpenseCount: 0,
      unknownExpenseCount: 3,
      knownUnitCount: 0,
      partial: false,
    });
  });

  it("does not invent a price when every quantity is unknown", () => {
    expect(
      resolveProductPricing({
        knownCost: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 3,
        knownUnitCount: 0,
      }),
    ).toMatchObject({
      derivedPrice: null,
      recordedPrice: null,
      effectivePrice: null,
      source: "none",
      knownExpenseCount: 0,
      unknownExpenseCount: 3,
      knownUnitCount: 0,
      partial: false,
    });
  });

  it("falls back to a saved Price (including $0) only when no purchase priced it, and ignores it for services", () => {
    const saved = {
      id: testShortcode("price", "PRC-SAVED"),
      price: 14.5,
      estimated: false,
      seller: "Synthetic Depot",
    };
    const fallback = resolveProductPricing(undefined, saved);
    expect(fallback).toMatchObject({
      derivedPrice: null,
      recordedPrice: saved,
      effectivePrice: 14.5,
      source: "derived",
    });
    expect(resolveProductPriceField(fallback)).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 14.5,
      assignmentAllowed: true,
      fallbackValue: 14.5,
      source: "saved price",
      sourceEntity: {
        entityKind: "price",
        entityId: saved.id,
        name: "Synthetic Depot",
      },
      fallbackSource: {
        entityKind: "price",
        entityId: saved.id,
        name: "Synthetic Depot",
      },
      matchesFallback: false,
      canReset: false,
    });

    const free = resolveProductPricing(undefined, {
      ...saved,
      price: 0,
      estimated: true,
      seller: null,
    });
    expect(free).toMatchObject({
      effectivePrice: 0,
      source: "derived",
    });
    expect(resolveProductPriceField(free)).toMatchObject({
      value: 0,
      fallbackValue: 0,
      source: "saved price estimate",
      sourceEntity: { entityKind: "price", entityId: saved.id, name: null },
    });

    const bought = resolveProductPricing(
      {
        knownCost: 20,
        knownExpenseCount: 1,
        unknownExpenseCount: 0,
        knownUnitCount: 2,
      },
      saved,
    );
    expect(bought).toMatchObject({
      derivedPrice: 10,
      recordedPrice: saved,
      effectivePrice: 10,
      source: "derived",
    });
    expect(resolveProductPriceField(bought)).toMatchObject({
      value: 10,
      fallbackValue: 10,
      source: "average paid per item",
      sourceEntity: null,
      fallbackSource: null,
    });

    const service = resolveProductPricing(
      {
        service: true,
        knownCost: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
        knownUnitCount: 0,
      },
      saved,
    );
    expect(service).toMatchObject({
      derivedPrice: null,
      recordedPrice: null,
      effectivePrice: null,
      source: "none",
    });
    expect(resolveProductPriceField(service, true)).toMatchObject({
      value: null,
      emptyReason: "not_applicable",
      source: "not applicable to services",
      sourceEntity: null,
      fallbackSource: null,
    });
  });
});

/**
 * Kit-share rounding boundary: real recursive kit shares and counts live in
 * `list.integration.test.ts`; here we pin cent rounding of a fractional share
 * with zero own expenses.
 */
describe("resolveProductPricing over a projected kit share", () => {
  it("prices a nine-part kit at its rounded per-part share", () => {
    // $199 × 1/9 projected onto one unit.
    expect(
      resolveProductPricing({
        knownCost: 199 / 9,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
        knownUnitCount: 1,
      }).derivedPrice,
    ).toBe(22.11);
  });
});

describe("productPriceFacts stored snapshot compatibility", () => {
  it("parses stored snapshots that still carry manualPrice: null", () => {
    const legacyNull = productPriceFacts.parse({
      value: null,
      evidence: {
        manualPrice: null,
        recordedPrice: null,
        service: false,
        knownCost: 0,
        knownUnitCount: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
      },
    });
    expect(legacyNull).toEqual({
      value: null,
      evidence: {
        recordedPrice: null,
        service: false,
        knownCost: 0,
        knownUnitCount: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
      },
    });
    expect("manualPrice" in legacyNull.evidence).toBe(false);

    const legacyPriced = productPriceFacts.parse({
      value: 12.5,
      evidence: {
        manualPrice: null,
        recordedPrice: {
          id: testShortcode("price", "PRC-2345"),
          price: 12.5,
          estimated: false,
          seller: "Synthetic Market",
        },
        service: false,
        knownCost: 0,
        knownUnitCount: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
      },
    });
    expect(legacyPriced.value).toBe(12.5);
    expect("manualPrice" in legacyPriced.evidence).toBe(false);
  });
});

describe("measured price labels and explanations", () => {
  it("formats paid and saved measured rates, dividing saved amounts to per-unit", () => {
    expect(
      formatMeasuredPriceLabel({
        price: 6.99,
        amount: { value: 1, unit: "lb" },
      }),
    ).toBe("$6.99 / lb");
    expect(
      formatMeasuredPriceLabel({
        price: 5,
        amount: { value: 2, unit: "lb" },
      }),
    ).toBe("$2.50 / lb");
    expect(
      formatMeasuredPriceLabel({
        price: 0.3,
        amount: { value: 100, unit: "g" },
      }),
    ).toBe("$0.003 / g");
  });

  it("formats paid and saved measured explanations in the saved-price style", () => {
    expect(
      formatMeasuredPriceExplanation({
        basis: "paid",
        receiptCount: 9,
        seller: null,
        seenOn: null,
        estimated: false,
      }),
    ).toBe("Paid, 9 receipts");
    expect(
      formatMeasuredPriceExplanation({
        basis: "paid",
        receiptCount: 1,
        seller: null,
        seenOn: null,
        estimated: false,
      }),
    ).toBe("Paid, 1 receipt");
    expect(
      formatMeasuredPriceExplanation({
        basis: "saved",
        receiptCount: null,
        seller: "Synthetic Market",
        seenOn: "2026-12-30",
        estimated: false,
      }),
    ).toBe("Synthetic Market, Dec 30");
    expect(
      formatMeasuredPriceExplanation({
        basis: "saved",
        receiptCount: null,
        seller: "Synthetic Market",
        seenOn: "2026-12-30",
        estimated: true,
      }),
    ).toBe("Synthetic Market, Dec 30, estimate");
    expect(
      formatMeasuredPriceExplanation({
        basis: "saved",
        receiptCount: null,
        seller: null,
        seenOn: "2026-12-30",
        estimated: false,
      }),
    ).toBe("Saved price, Dec 30");
    expect(
      formatMeasuredPriceExplanation({
        basis: "saved",
        receiptCount: null,
        seller: null,
        seenOn: null,
        estimated: true,
      }),
    ).toBe("Saved price estimate");
  });

  it("uses the first measured price for descriptive cost label without altering effectivePrice", () => {
    const measured = [
      {
        price: 6.99,
        amount: { value: 1, unit: "lb" },
        basis: "paid" as const,
        id: null,
        seller: null,
        seenOn: null,
        estimated: false,
        receiptCount: 3,
      },
    ];
    const resolved = resolveProductPricing(undefined, null, measured);
    expect(resolved.effectivePrice).toBeNull();
    expect(resolved.source).toBe("none");
    expect(resolved.measuredPrices).toEqual(measured);
    expect(resolved.cost).toMatchObject({
      amount: null,
      label: "$6.99 / lb",
      explanation: "Paid, 3 receipts",
    });

    const service = resolveProductPricing(
      {
        service: true,
        knownCost: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
        knownUnitCount: 0,
      },
      null,
      measured,
    );
    expect(service.measuredPrices).toEqual([]);
    expect(service.cost?.label).toBeNull();
  });
});

describe("kit projection depth cap", () => {
  it("caps the kit walk in expectedQuantitySql", () => {
    expect(expectedQuantitySql()).toContain(
      `ka.depth < ${MAX_KIT_PROJECTION_DEPTH}`,
    );
  });
});

describe("collapsePriceObservations and summarizeAveragePriceGroups", () => {
  const sellerA = parseEntityId(
    "vendor",
    "11111111-1111-4111-8111-111111111111",
  );
  const sellerACode = testShortcode("vendor", "VEN-A111");

  const makeObs = (
    overrides: Partial<ProductPriceObservation> & {
      rowId: string;
      price: number;
      normalizedUnit: string;
      normalizedQuantity: number;
    },
  ): ProductPriceObservation => ({
    basis: "paid",
    source: "expense",
    id: testShortcode("expense", "EXP-1111"),
    name: "Synthetic line",
    sellerId: null,
    sellerShortcode: null,
    seller: null,
    date: "2026-04-10",
    estimated: false,
    amount: {
      value: overrides.normalizedQuantity,
      unit: overrides.normalizedUnit,
    },
    rate: overrides.price / overrides.normalizedQuantity,
    ...overrides,
  });

  it("collapses same-seller same-day matching rates (2 prices -> $2.50/oz) and keeps them separate without a shared seller (3 prices -> $2.67/oz)", () => {
    const pack = makeObs({
      rowId: "0001",
      price: 4,
      normalizedUnit: "each",
      normalizedQuantity: 1,
      date: "2025-01-10",
    });
    const weighedSameSeller = makeObs({
      rowId: "0002",
      price: 6,
      normalizedUnit: "lb",
      normalizedQuantity: 0.125,
      date: "2026-04-10",
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const savedSameSeller = makeObs({
      rowId: "0003",
      basis: "saved",
      source: "price",
      id: testShortcode("price", "PRC-1111"),
      name: null,
      price: 48,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      date: "2026-04-10",
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });

    const collapsed = collapsePriceObservations([
      pack,
      weighedSameSeller,
      savedSameSeller,
    ]);
    expect(collapsed).toHaveLength(2);
    expect(collapsed.map((row) => row.rowId)).toEqual(["0002", "0001"]);
    expect(collapsed[0]?.collapsed).toEqual([
      {
        id: savedSameSeller.id,
        source: "price",
        estimated: false,
        price: 48,
        amount: { value: 1, unit: "lb" },
      },
    ]);

    const groups = summarizeAveragePriceGroups(collapsed);
    expect(groups).toEqual([
      { unit: "each", price: 4, count: 1, estimated: false },
      { unit: "lb", price: 48, count: 1, estimated: false },
    ]);
    const [display2] = getProductDisplays([
      {
        id: testShortcode("product", "PRD-SPIC"),
        unitMappings: [
          { a: { value: 1, unit: "each" }, b: { value: 2, unit: "oz" } },
        ],
        food: null,
        labelNutrition: null,
        price: 4,
        measuredPrices: [],
        averagePrices: groups,
      },
    ]);
    expect(display2?.unitPrice.natural?.unit).toBe("oz");
    expect(display2?.unitPrice.natural?.price).toBeCloseTo(2.5, 4);

    // Without a shared seller: all three observations count -> ($2 + $3 + $3) / 3 = $2.67/oz.
    const uncollapsed = collapsePriceObservations([
      pack,
      {
        ...weighedSameSeller,
        sellerId: null,
        sellerShortcode: null,
        seller: null,
      },
      {
        ...savedSameSeller,
        sellerId: null,
        sellerShortcode: null,
        seller: null,
      },
    ]);
    expect(uncollapsed).toHaveLength(3);
    const groups3 = summarizeAveragePriceGroups(uncollapsed);
    expect(groups3).toEqual([
      { unit: "each", price: 4, count: 1, estimated: false },
      { unit: "lb", price: 48, count: 2, estimated: false },
    ]);
    const [display3] = getProductDisplays([
      {
        id: testShortcode("product", "PRD-SPIC"),
        unitMappings: [
          { a: { value: 1, unit: "each" }, b: { value: 2, unit: "oz" } },
        ],
        food: null,
        labelNutrition: null,
        price: 4,
        measuredPrices: [],
        averagePrices: groups3,
      },
    ]);
    expect(display3?.unitPrice.natural?.unit).toBe("oz");
    expect(display3?.unitPrice.natural?.price).toBeCloseTo(8 / 3, 4);
  });

  it("does not collapse $4/1 lb and $4/2 lb on the same day and seller, collapses within 1 cent, and lets real beat estimate", () => {
    const oneLb = makeObs({
      rowId: "0001",
      price: 4,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const twoLb = makeObs({
      rowId: "0002",
      price: 4,
      normalizedUnit: "lb",
      normalizedQuantity: 2,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const keptSeparate = collapsePriceObservations([oneLb, twoLb]);
    expect(keptSeparate).toHaveLength(2);
    expect(summarizeAveragePriceGroups(keptSeparate)).toEqual([
      { unit: "lb", price: 3, count: 2, estimated: false },
    ]);

    // Small-quantity cent rounding: $0.45 for 0.01 lb ($45/lb) vs saved $44.49/lb (>1% rate diff, <=1c total diff).
    const smallPaid = makeObs({
      rowId: "0010",
      price: 0.45,
      normalizedUnit: "lb",
      normalizedQuantity: 0.01,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const shelfTag = makeObs({
      rowId: "0011",
      basis: "saved",
      source: "price",
      id: testShortcode("price", "PRC-2222"),
      name: null,
      price: 44.49,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const smallCollapsed = collapsePriceObservations([shelfTag, smallPaid]);
    expect(smallCollapsed).toHaveLength(1);
    expect(smallCollapsed[0]?.rowId).toBe("0010");

    // Real price wins over estimate when collapsing on same seller, day, and rate.
    const estimate = makeObs({
      rowId: "0000",
      basis: "saved",
      source: "price",
      id: testShortcode("price", "PRC-3333"),
      name: null,
      price: 5,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      estimated: true,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const real = makeObs({
      rowId: "0099",
      basis: "saved",
      source: "price",
      id: testShortcode("price", "PRC-4444"),
      name: null,
      price: 5,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      estimated: false,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const realWins = collapsePriceObservations([estimate, real]);
    expect(realWins).toHaveLength(1);
    expect(realWins[0]?.estimated).toBe(false);
    expect(realWins[0]?.rowId).toBe("0099");
  });

  it("orders collapsing within one source rank by larger normalizedQuantity, then lower rate, then rowId — independent of shuffled ids", () => {
    // $100 matches $100.90 (<=1%), $100.90 matches $101.80 (<=1%), but $100 does not match $101.80 (~1.77%).
    // Ordering by lower rate keeps $100 (dropping $100.90) and keeps $101.80 regardless of rowId permutation.
    const prices = [100, 100.9, 101.8] as const;
    const idPerms: readonly [string, string, string][] = [
      ["a", "b", "c"],
      ["a", "c", "b"],
      ["b", "a", "c"],
      ["b", "c", "a"],
      ["c", "a", "b"],
      ["c", "b", "a"],
    ];
    for (const ids of idPerms) {
      const obs = prices.map((price, idx) =>
        makeObs({
          rowId: ids[idx]!,
          price,
          normalizedUnit: "each",
          normalizedQuantity: 1,
          sellerId: sellerA,
          sellerShortcode: sellerACode,
          seller: "Synthetic Grocer",
        }),
      );
      const collapsed = collapsePriceObservations(obs);
      expect(collapsed.map((row) => row.price).sort((a, b) => a - b)).toEqual([
        100, 101.8,
      ]);
    }

    // Within one source rank, larger normalizedQuantity beats smaller normalizedQuantity even with a higher rowId.
    const small = makeObs({
      rowId: "0001",
      price: 5,
      normalizedUnit: "lb",
      normalizedQuantity: 1,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const large = makeObs({
      rowId: "9999",
      price: 20,
      normalizedUnit: "lb",
      normalizedQuantity: 4,
      sellerId: sellerA,
      sellerShortcode: sellerACode,
      seller: "Synthetic Grocer",
    });
    const collapsedQty = collapsePriceObservations([small, large]);
    expect(collapsedQty).toHaveLength(1);
    expect(collapsedQty[0]?.normalizedQuantity).toBe(4);
    expect(collapsedQty[0]?.rowId).toBe("9999");
  });
});
