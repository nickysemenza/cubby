import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import { convertAmountToPrice, safeConvertAmount } from "~/lib/recipe-costing";

import {
  getAllUnitMappingsFromProduct,
  getProductDisplays,
  type ProductQuoteInput,
  quoteProducts,
  spendOnProducts,
  toWFoodInput,
  usdaFoodState,
} from "./unit-mapping-utils";

// A branded food whose household serving text parses to a bare count + name
// (the ProMix shape, fdc 576208: "2 SCOOPS" → 2 ⟨whole⟩, name "SCOOPS").
const brandedFood = (householdText: string): FoodSummary => ({
  fdc_id: 576208,
  legacyFoodInfo: null,
  foodInfo: { data_type: "branded_food", description: "WHEY PROTEIN POWDER" },
  nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
  portionInfoRaw: [],
  brandedFoodInfo: {
    brand_owner: null,
    brand_name: null,
    branded_food_category: null,
    gtin_upc: "791083667692",
    ingredients: null,
    serving: {
      serving_size: 44.3,
      serving_size_unit: "g",
      household_serving_fulltext: householdText,
    },
  },
});

const promixProduct = (householdText: string) => ({
  id: testShortcode("product", "PRD-2345"),
  unitMappings: [],
  food: brandedFood(householdText),
  labelNutrition: null,
  price: 39.99,
  measuredPrices: [],
});

describe("createServingMapping bare-count guard (serving/whole conflation)", () => {
  // Regression: in the unit graph "whole" ≡ "each" ≡ the priced item, so a
  // household serving COUNT emitted as `whole` let one serving inherit the
  // per-item price (34 g of protein powder costed $61.38 — 1.5 "bags").

  it('"2 SCOOPS" emits the household word as the unit, not whole', () => {
    const mappings = getAllUnitMappingsFromProduct(promixProduct("2 SCOOPS"));
    const serving = mappings.find((m) => m.source === "USDA FDC serving");

    expect(serving?.a).toEqual({ value: 44.3, unit: "g" });
    expect(serving?.b.value).toBe(2);
    expect(serving?.b.unit).toBe("scoop"); // normalized, NOT "whole"
  });

  it("grams have no path to money (a scoop is not a purchasable item)", () => {
    const mappings = getAllUnitMappingsFromProduct(promixProduct("2 SCOOPS"));

    const fiftyGrams = convertAmountToPrice({ value: 50, unit: "g" }, mappings);
    // Pre-fix this resolved to ~$90.27 (50 g ÷ 22.15 g/serving × $39.99/each).
    expect(fiftyGrams.isErr()).toBe(true);
    const [display] = getProductDisplays([promixProduct("2 SCOOPS")]);
    expect(display?.unitPrice.perGram).toBeNull();
    expect(display?.unitPrice.natural).toEqual({ unit: "each", price: 39.99 });
  });

  it("scoops still convert to grams (weight↔serving intact)", () => {
    const mappings = getAllUnitMappingsFromProduct(promixProduct("2 SCOOPS"));

    const grams = safeConvertAmount(
      { value: 1, unit: "scoop" },
      mappings,
      "weight",
    );
    expect(grams.isOk()).toBe(true);
    if (!grams.isOk()) return;
    expect(grams.value.value).toBeCloseTo(22.15, 0);
  });

  it("isolates whole ingredient counts from retail each pricing", () => {
    const mappings = getAllUnitMappingsFromProduct(promixProduct("2 SCOOPS"));

    // "2 whole" (an ingredient piece count) must NOT price as 2 retail bags,
    // while an explicit retail count "2 each" still prices via `1 each = $39.99`.
    const twoWhole = convertAmountToPrice(
      { value: 2, unit: "whole" },
      mappings,
    );
    expect(twoWhole.isErr()).toBe(true);

    const twoItems = convertAmountToPrice({ value: 2, unit: "each" }, mappings);
    expect(twoItems.isOk()).toBe(true);
    if (!twoItems.isOk()) return;
    expect(twoItems.value.value).toBeCloseTo(79.98, 2);
  });

  it("household text with a real unit is unchanged", () => {
    const mappings = getAllUnitMappingsFromProduct(promixProduct("0.5 cup"));
    const serving = mappings.find((m) => m.source === "USDA FDC serving");

    expect(serving?.b.unit).toBe("cup");
    expect(serving?.b.value).toBe(0.5);
  });
});

describe("nutrition mapping inputs", () => {
  it("preserves an explicit zero nutrient reading", () => {
    const food: FoodSummary = {
      ...brandedFood("2 SCOOPS"),
      nutritionInfo: {
        nutrientSummary: [],
        nutrientsPer100: { "203": 0, "999": 0 },
      },
    };

    expect(toWFoodInput(food).nutrients_per_100).toEqual([
      { unit: "g protein", amount: 0 },
    ]);
  });

  it("classifies unambiguous raw vs cooked USDA food descriptions", () => {
    expect(usdaFoodState("Rice, white, short-grain, raw, unenriched")).toBe(
      "raw",
    );
    expect(usdaFoodState("Rice, white, short-grain, cooked, unenriched")).toBe(
      "cooked",
    );
    expect(usdaFoodState("Pork, cured, bacon, cooked, pan-fried")).toBe(
      "cooked",
    );
    expect(usdaFoodState("Almonds, dry roasted, without salt added")).toBe(
      "cooked",
    );
    expect(usdaFoodState("WHEY PROTEIN POWDER")).toBeNull();
    expect(usdaFoodState("Oatmeal, prepared from dry, cooked")).toBe("cooked");
  });
});

describe("quoteProducts and spendOnProducts", () => {
  const perPiece = (
    id: string,
    overrides: Partial<ProductQuoteInput>,
  ): ProductQuoteInput => ({
    id: testShortcode("product", id),
    name: "Synthetic snack",
    packageForm: null,
    unitMappings: [],
    food: null,
    labelNutrition: null,
    price: 6,
    measuredPrices: [],
    averagePrices: [{ unit: "each", price: 4, count: 2, estimated: false }],
    ...overrides,
  });
  const sized = perPiece("PRD-SIZED", {
    unitMappings: [
      manualUnitMapping({ value: 1, unit: "each" }, { value: 200, unit: "g" }),
    ],
    labelNutrition: {
      servingGrams: 50,
      nutrients: { kcal: 50 },
      source: null,
    },
  });

  it("answers per product and amount, with the averages and route behind it", () => {
    const quotes = quoteProducts([
      {
        product: perPiece("PRD-UNSIZED", {}),
        amounts: [{ value: 1, unit: "g" }],
      },
      {
        product: sized,
        amounts: [
          { value: 100, unit: "g", upperValue: 200 },
          { value: 100, unit: "kcal" },
        ],
      },
    ]);
    expect(quotes[0]).toEqual([null]);
    expect(quotes[1]?.[0]).toEqual({
      price: { value: 2, unit: "$", upper_value: 4 },
      averaged: {
        count: 2,
        groups: [{ unit: "each", count: 2, estimated: false }],
      },
      steps: [
        { from_unit: "g", to_unit: "each", factor: 0.005 },
        { from_unit: "each", to_unit: "cent", factor: 400 },
      ],
    });
    expect(quotes[1]?.[1]?.price.value).toBe(2);
  });

  it("spends money on the cheapest product for each kind", () => {
    const [weight, calories, volume] = spendOnProducts(
      [sized],
      { value: 6, unit: "dollar" },
      ["weight", "calories", "volume"],
    );
    expect(weight).toMatchObject({
      productId: sized.id,
      amount: { value: 300, unit: "g" },
      rate: { averaged: { count: 2 } },
    });
    expect(calories?.amount).toEqual({ value: 300, unit: "kcal" });
    expect(volume).toBeNull();
  });

  it("spends money on a count", () => {
    const [pieces] = spendOnProducts(
      [perPiece("PRD-PIECE", {})],
      { value: 8, unit: "dollar" },
      ["other:each"],
    );
    expect(pieces?.amount).toEqual({ value: 2, unit: "each" });
  });

  it("counts a loose item as one piece in a quote and leaves its unit price alone", () => {
    const onion = perPiece("PRD-LOOSE", {
      name: "Synthetic Yellow Onion, 1 Each",
    });
    const [loose, bagged] = quoteProducts(
      [onion, { ...onion, packageForm: "bag" }].map((product) => ({
        product,
        amounts: [{ value: 1, unit: "whole" }],
      })),
    );
    expect(loose?.[0]?.price.value).toBe(4);
    expect(bagged).toEqual([null]);
    expect(getAllUnitMappingsFromProduct(onion).map((m) => m.source)).toEqual([
      "price",
    ]);
  });
});
