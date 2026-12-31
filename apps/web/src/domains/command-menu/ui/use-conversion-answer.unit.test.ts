import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";

import { resolveConversionAnswer } from "./use-conversion-answer";

const each = { value: 1, unit: "each" };
const perEach = (price: number, count = 1) => ({
  unit: "each",
  price,
  count,
  estimated: false,
});

const syntheticProduct = (
  id: string,
  overrides: Partial<ProductQuoteInput>,
): ProductQuoteInput => ({
  id: testShortcode("product", id),
  name: `Synthetic ${id}`,
  packageForm: null,
  unitMappings: [manualUnitMapping(each, { value: 200, unit: "g" })],
  food: null,
  labelNutrition: null,
  price: null,
  measuredPrices: [],
  averagePrices: [],
  ...overrides,
});

const syntheticUsdaFood = (
  nutrientsPer100: Record<string, number>,
): FoodSummary => ({
  fdc_id: 900002,
  legacyFoodInfo: null,
  foodInfo: { data_type: "sr_legacy_food", description: "Synthetic Flour" },
  nutritionInfo: { nutrientSummary: [], nutrientsPer100 },
  portionInfoRaw: [],
  brandedFoodInfo: null,
});

describe("resolveConversionAnswer", () => {
  it("prices calorie inputs through a label and through USDA", async () => {
    const labelled = syntheticProduct("PRD-CM-LABEL", {
      averagePrices: [perEach(4, 2)],
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 100 },
        source: null,
      },
    });
    const labelAnswer = await resolveConversionAnswer(
      { id: "ING-FLOUR", name: "Synthetic Flour", products: [labelled] },
      { value: 100, unit: "kcal", name: "Synthetic Flour", target: "g" },
    );
    expect(labelAnswer).toMatchObject({
      result: "100 g",
      cost: "$2",
    });

    const labelDollars = await resolveConversionAnswer(
      { id: "ING-FLOUR", name: "Synthetic Flour", products: [labelled] },
      {
        value: 100,
        unit: "kcal",
        name: "Synthetic Flour",
        target: "dollars",
      },
    );
    expect(labelDollars).toMatchObject({
      result: "$2",
      cost: null,
    });

    const usda = syntheticProduct("PRD-CM-USDA", {
      averagePrices: [perEach(4, 1)],
      food: syntheticUsdaFood({ "208": 50 }),
    });
    const usdaAnswer = await resolveConversionAnswer(
      { id: "ING-FLOUR", name: "Synthetic Flour", products: [usda] },
      { value: 100, unit: "kcal", name: "Synthetic Flour", target: "g" },
    );
    expect(usdaAnswer).toMatchObject({
      result: "200 g",
      cost: "$4",
    });
  });

  it("inverts money to the amount that costs that money without borrowing sizes", async () => {
    const unsized = syntheticProduct("PRD-CM-UNSIZED", {
      unitMappings: [],
      averagePrices: [perEach(1, 1)],
    });
    const cheap = syntheticProduct("PRD-CM-CHEAP", {
      unitMappings: [manualUnitMapping(each, { value: 100, unit: "g" })],
      averagePrices: [perEach(2, 2)],
    });
    const dear = syntheticProduct("PRD-CM-DEAR", {
      unitMappings: [manualUnitMapping(each, { value: 100, unit: "g" })],
      averagePrices: [perEach(4, 1)],
    });

    const bought = await resolveConversionAnswer(
      {
        id: "ING-OATS",
        name: "Synthetic Oats",
        products: [unsized, dear, cheap],
      },
      { value: 6, unit: "dollars", name: "Synthetic Oats", target: "g" },
    );
    expect(bought).toMatchObject({ result: "300 g", cost: null });

    const priced = await resolveConversionAnswer(
      {
        id: "ING-OATS",
        name: "Synthetic Oats",
        products: [unsized, dear, cheap],
      },
      { value: 300, unit: "g", name: "Synthetic Oats", target: "dollars" },
    );
    expect(priced).toMatchObject({ result: "$6", cost: null });

    const eachBought = await resolveConversionAnswer(
      {
        id: "ING-OATS",
        name: "Synthetic Oats",
        products: [unsized, dear, cheap],
      },
      { value: 6, unit: "dollars", name: "Synthetic Oats", target: "each" },
    );
    expect(eachBought).toMatchObject({ result: "6 each", cost: null });
  });

  it("returns null for money-in on a free product and 0 for a zero-calorie food", async () => {
    const free = syntheticProduct("PRD-CM-FREE", {
      averagePrices: [perEach(0, 1)],
    });
    expect(
      await resolveConversionAnswer(
        { id: "ING-FREE", name: "Synthetic Free", products: [free] },
        { value: 6, unit: "dollars", name: "Synthetic Free", target: "g" },
      ),
    ).toBeNull();

    const zeroCal = syntheticProduct("PRD-CM-ZEROCAL", {
      averagePrices: [perEach(4, 1)],
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal: 0 },
        source: null,
      },
    });
    expect(
      await resolveConversionAnswer(
        { id: "ING-SALT", name: "Synthetic Salt", products: [zeroCal] },
        { value: 6, unit: "dollars", name: "Synthetic Salt", target: "kcal" },
      ),
    ).toMatchObject({ result: "0 kcal", cost: null });
  });
});
