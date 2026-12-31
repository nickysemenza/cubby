import type { Amount } from "@cubby/schemas/codec";
import { testShortcode } from "@cubby/schemas/testing";
import {
  manualUnitMapping,
  type UnitMapping,
} from "@cubby/schemas/unitmapping";
import { describe, expect, it } from "vite-plus/test";

import {
  computeInventoryValuation,
  computeInventoryValuations,
  computePerUnitPrices,
  ingredientUnitPrices,
  isMoneyMapping,
  partitionMoneyMappings,
} from "./price-mapping-utils";
import {
  getAllUnitMappingsFromProduct,
  getProductDisplays,
} from "./unit-mapping-utils";

describe("isMoneyMapping", () => {
  const CASES: {
    name: string;
    mapping: {
      a: { value: number; unit: string };
      b: { value: number; unit: string };
    };
    expected: boolean;
  }[] = [
    {
      name: "1 each ↔ money",
      mapping: {
        a: { value: 1, unit: "each" },
        b: { value: 9.99, unit: "dollar" },
      },
      expected: true,
    },
    {
      name: "money ↔ 1 each (reversed)",
      mapping: {
        a: { value: 5.99, unit: "dollar" },
        b: { value: 1, unit: "each" },
      },
      expected: true,
    },
    {
      name: "per-measure money mapping",
      mapping: {
        a: { value: 1, unit: "quart" },
        b: { value: 4, unit: "dollar" },
      },
      expected: true,
    },
    {
      name: "reversed per-measure money mapping",
      mapping: {
        a: { value: 7, unit: "dollar" },
        b: { value: 1, unit: "lb" },
      },
      expected: true,
    },
    {
      name: "cents money mapping",
      mapping: {
        a: { value: 1, unit: "medium" },
        b: { value: 90, unit: "cents" },
      },
      expected: true,
    },
    {
      name: "money unit with stray spaces",
      mapping: {
        a: { value: 1, unit: "lb" },
        b: { value: 4, unit: " dollar " },
      },
      expected: true,
    },
    {
      name: "multi-count money mapping",
      mapping: {
        a: { value: 2, unit: "each" },
        b: { value: 8, unit: "dollar" },
      },
      expected: true,
    },
    {
      name: "pure measurement conversion",
      mapping: { a: { value: 1, unit: "each" }, b: { value: 5, unit: "lb" } },
      expected: false,
    },
  ];

  it.each(CASES)("$name", ({ mapping, expected }) => {
    expect(isMoneyMapping(mapping)).toBe(expected);
  });
});

describe("partitionMoneyMappings", () => {
  const moneyRow = {
    id: "00000000-0000-4000-8000-000000000001",
    a: { value: 1, unit: "lb" },
    b: { value: 4, unit: "dollar" },
  };
  const physicalRow = {
    id: "00000000-0000-4000-8000-000000000002",
    a: { value: 1, unit: "serving" },
    b: { value: 40, unit: "g" },
  };

  it("freezes matching stored money rows by id regardless of source and allows new physical rows", () => {
    expect(
      partitionMoneyMappings(
        [moneyRow, { ...physicalRow, id: undefined }],
        [moneyRow],
      ),
    ).toEqual({ frozenIds: new Set([moneyRow.id]), rejected: [] });
  });

  it("allows omitting a stored money row or editing it into a physical conversion", () => {
    expect(partitionMoneyMappings([], [moneyRow])).toEqual({
      frozenIds: new Set(),
      rejected: [],
    });
    expect(
      partitionMoneyMappings(
        [{ ...moneyRow, b: { value: 454, unit: "g" } }],
        [moneyRow],
      ),
    ).toEqual({ frozenIds: new Set(), rejected: [] });
  });

  it("rejects new, altered, duplicated, or physical-turned-money rows", () => {
    const cases = [
      // create with money row
      { next: [{ a: moneyRow.a, b: moneyRow.b }], stored: [], rejected: [0] },
      // new money row with unknown id
      {
        next: [{ ...moneyRow, id: "00000000-0000-4000-8000-000000000099" }],
        stored: [moneyRow],
        rejected: [0],
      },
      // new money row with stray whitespace in unit
      {
        next: [{ a: moneyRow.a, b: { value: 4, unit: "dollar " } }],
        stored: [moneyRow],
        rejected: [0],
      },
      // changed amount or unit on stored money row
      {
        next: [{ ...moneyRow, b: { value: 5, unit: "dollar" } }],
        stored: [moneyRow],
        rejected: [0],
      },
      {
        next: [{ ...moneyRow, b: { value: 400, unit: "cents" } }],
        stored: [moneyRow],
        rejected: [0],
      },
      {
        next: [{ ...moneyRow, a: { value: 1, unit: "oz" } }],
        stored: [moneyRow],
        rejected: [0],
      },
      {
        next: [{ ...moneyRow, b: { value: 4, unit: "dollar " } }],
        stored: [moneyRow],
        rejected: [0],
      },
      // stored physical row changed into money
      {
        next: [{ ...physicalRow, b: { value: 2, unit: "dollar" } }],
        stored: [physicalRow],
        rejected: [0],
      },
      // duplicate id for a stored money row
      {
        next: [moneyRow, moneyRow],
        stored: [moneyRow],
        rejected: [0, 1],
      },
    ];
    for (const { next, stored, rejected } of cases) {
      expect(partitionMoneyMappings(next, stored)).toEqual({
        frozenIds: new Set(),
        rejected,
      });
    }
  });
});

/**
 * Valuation routes an amount to money through the product's own conversion
 * graph, so the graph is built the way production builds it — through
 * `getAllUnitMappingsFromProduct`, which is what synthesizes the `1 each =
 * $price` edge. Hand-writing that edge here would test a graph the app never
 * assembles.
 */
const graphFor = (
  price: number | null,
  stored: Array<{ a: Amount; b: Amount }> = [],
): UnitMapping[] =>
  getAllUnitMappingsFromProduct({
    id: testShortcode("product", "PRD-TEST"),
    unitMappings: stored.map((m) => ({ ...m, source: null })),
    food: null,
    labelNutrition: null,
    price,
    measuredPrices: [],
  });

const PACK_OF_FOUR = {
  a: { value: 1, unit: "each" },
  b: { value: 4, unit: "roll" },
};
const CAN_IS_EACH = {
  a: { value: 1, unit: "each" },
  b: { value: 1, unit: "can" },
};

describe("computeInventoryValuation", () => {
  const CASES: {
    name: string;
    amount: Amount;
    mappings: UnitMapping[];
    expected: number | null;
  }[] = [
    {
      name: "sub-unit amount values through the pack mapping",
      amount: { value: 4, unit: "roll" },
      mappings: graphFor(8, [PACK_OF_FOUR]),
      expected: 8,
    },
    {
      name: "no path to money → null, never a naive multiply",
      amount: { value: 500, unit: "g" },
      mappings: graphFor(12),
      expected: null,
    },
    {
      name: "each amounts land on price × quantity",
      amount: { value: 5, unit: "each" },
      mappings: graphFor(10),
      expected: 50,
    },
    {
      name: "can amounts reach money via the each↔can row",
      amount: { value: 8, unit: "can" },
      mappings: graphFor(5.5, [CAN_IS_EACH]),
      expected: 44,
    },
    {
      name: "whole is isolated from retail each pricing without a bridge",
      amount: { value: 1, unit: "whole" },
      mappings: graphFor(10),
      expected: null,
    },
    {
      name: "each prices directly at the retail price",
      amount: { value: 1, unit: "each" },
      mappings: graphFor(10),
      expected: 10,
    },
    // Six live products are priced at $0. The synthesized edge is `1 each = $0`,
    // whose reverse direction is 1/0 — the `real` column must still never see
    // Infinity or NaN.
    {
      name: "$0 price values at 0, not null",
      amount: { value: 5, unit: "each" },
      mappings: graphFor(0),
      expected: 0,
    },
    {
      name: "no price at all → null",
      amount: { value: 5, unit: "each" },
      mappings: graphFor(null),
      expected: null,
    },
    {
      name: "zero amount → 0",
      amount: { value: 0, unit: "each" },
      mappings: graphFor(10),
      expected: 0,
    },
    {
      name: "decimal values round to cents",
      amount: { value: 2.5, unit: "each" },
      mappings: graphFor(4.99),
      expected: 12.48,
    },
  ];

  it.each(CASES)("$name", ({ amount, mappings, expected }) => {
    expect(computeInventoryValuation(amount, mappings)).toBe(expected);
  });
});

describe("computeInventoryValuations", () => {
  it("agrees with the single-amount path, elementwise", () => {
    const mappings = graphFor(8, [PACK_OF_FOUR]);
    const amounts: Amount[] = [
      { value: 4, unit: "roll" },
      { value: 2, unit: "each" },
      { value: 500, unit: "g" },
      { value: 1, unit: "roll" },
    ];
    expect(computeInventoryValuations(amounts, mappings)).toEqual(
      amounts.map((a) => computeInventoryValuation(a, mappings)),
    );
  });

  it("one unconvertible amount does not blank the rest of the batch", () => {
    expect(
      computeInventoryValuations(
        [
          { value: 500, unit: "g" },
          { value: 3, unit: "each" },
        ],
        graphFor(10),
      ),
    ).toEqual([null, 30]);
  });
});

/**
 * The comparable unit price — what "$2.73 each" plus "1 each = 32 oz" is worth
 * per ounce, so an organic bag and a conventional one can be read side by side.
 *
 * Same graph construction as valuation above, for the same reason: the price
 * edge is synthesized by `getAllUnitMappingsFromProduct`, so asking the graph
 * for "1 oz in money" IS the whole computation. No new arithmetic exists here.
 */
const BAG_OF_32_OZ = {
  a: { value: 1, unit: "each" },
  b: { value: 32, unit: "oz" },
};
const BOTTLE_750_ML = {
  a: { value: 1, unit: "each" },
  b: { value: 750, unit: "ml" },
};
const OLIVE_OIL_DENSITY = {
  a: { value: 1, unit: "ml" },
  b: { value: 0.92, unit: "g" },
};

describe("computePerUnitPrices", () => {
  it("prices a bagged good per ounce and per gram", () => {
    const prices = computePerUnitPrices(graphFor(2.73, [BAG_OF_32_OZ]));
    expect(prices.natural?.unit).toBe("oz");
    expect(prices.natural?.price).toBeCloseTo(2.73 / 32, 6);
    expect(prices.perGram).toBeCloseTo(2.73 / (32 * 28.349523125), 6);
  });

  it("falls back to each for something with no measure at all", () => {
    expect(computePerUnitPrices(graphFor(178.29)).natural).toEqual({
      unit: "each",
      price: 178.29,
    });
    expect(computePerUnitPrices(graphFor(178.29)).perGram).toBeNull();
  });

  it("reaches grams for a volume product only through a density", () => {
    expect(
      computePerUnitPrices(graphFor(15.29, [BOTTLE_750_ML])).perGram,
    ).toBeNull();
    expect(
      computePerUnitPrices(graphFor(15.29, [BOTTLE_750_ML, OLIVE_OIL_DENSITY]))
        .perGram,
    ).toBeCloseTo(15.29 / (750 * 0.92), 6);
  });

  it("returns nothing when there is no price to route to", () => {
    expect(computePerUnitPrices(graphFor(null, [BAG_OF_32_OZ]))).toEqual({
      natural: null,
      perGram: null,
    });
  });

  it("reads a genuinely free product as $0, never as Infinity", () => {
    const prices = computePerUnitPrices(graphFor(0));
    expect(prices.natural?.price).toBe(0);
    expect(prices.perGram === null || Number.isFinite(prices.perGram)).toBe(
      true,
    );
  });
});

describe("ingredientUnitPrices", () => {
  it("quotes by-weight measured prices and never pools two products' prices", () => {
    const weightedUnpriced = {
      id: testShortcode("product", "PRD-NOPRICE"),
      unitMappings: [
        { a: { value: 1, unit: "each" }, b: { value: 500, unit: "g" } },
      ],
      food: null,
      labelNutrition: null,
      price: null,
      measuredPrices: [],
    };
    const pricedUnweighted = {
      id: testShortcode("product", "PRD-NOWEIGHT"),
      unitMappings: [],
      food: null,
      labelNutrition: null,
      price: 5,
      measuredPrices: [],
    };
    // Product A's 500 g/each must never combine with Product B's $5/each.
    expect(ingredientUnitPrices([weightedUnpriced, pricedUnweighted])).toEqual({
      natural: { unit: "each", price: 5 },
      perGram: null,
    });

    const byWeight = {
      id: testShortcode("product", "PRD-LB"),
      unitMappings: [],
      food: null,
      labelNutrition: null,
      price: null,
      measuredPrices: [
        {
          price: 6.4,
          amount: { value: 1, unit: "lb" },
          basis: "paid" as const,
          id: null,
          seller: null,
          seenOn: null,
          estimated: false,
          receiptCount: 3,
        },
      ],
    };
    const quoted = ingredientUnitPrices([weightedUnpriced, byWeight]);
    expect(quoted.natural?.unit).toBe("oz");
    expect(quoted.natural?.price).toBeCloseTo(0.4, 5);
    expect(quoted.perGram).toBeCloseTo(6.4 / 453.592, 6);
  });

  it("reads $4 on both Product and Ingredient for $2 and $6 quotes, and preserves old behavior when averagePrices is absent", () => {
    const averagedProduct = {
      id: testShortcode("product", "PRD-AVG26"),
      unitMappings: [],
      food: null,
      labelNutrition: null,
      price: 2,
      measuredPrices: [],
      averagePrices: [{ unit: "each", price: 4, count: 2, estimated: false }],
    };
    const [productDisplay] = getProductDisplays([averagedProduct]);
    expect(productDisplay?.unitPrice.natural).toEqual({
      unit: "each",
      price: 4,
    });
    expect(ingredientUnitPrices([averagedProduct]).natural).toEqual({
      unit: "each",
      price: 4,
    });

    // Absent averagePrices (old stored evidence) keeps the scalar $2 result.
    const { averagePrices: _omitted, ...legacyProduct } = averagedProduct;
    const [legacyDisplay] = getProductDisplays([legacyProduct]);
    expect(legacyDisplay?.unitPrice.natural).toEqual({
      unit: "each",
      price: 2,
    });
    expect(ingredientUnitPrices([legacyProduct]).natural).toEqual({
      unit: "each",
      price: 2,
    });
  });

  it("values part of a package at what was paid, not at the average", () => {
    const mappings = getAllUnitMappingsFromProduct({
      id: testShortcode("product", "PRD-SHELF"),
      unitMappings: [
        manualUnitMapping(
          { value: 1, unit: "each" },
          { value: 120, unit: "g" },
        ),
      ],
      food: null,
      labelNutrition: null,
      price: 6,
      measuredPrices: [],
      averagePrices: [{ unit: "each", price: 4, count: 2, estimated: false }],
    });
    expect(computeInventoryValuation({ value: 60, unit: "g" }, mappings)).toBe(
      3,
    );
  });
});
