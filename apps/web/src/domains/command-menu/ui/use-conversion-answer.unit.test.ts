import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";
import { productPriceInputs } from "~/lib/unit-price-format";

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
    expect(eachBought).toMatchObject({
      result: "6 each",
      cost: null,
      pricedBy: "Synthetic PRD-CM-UNSIZED",
    });
    expect(bought?.pricedBy).toBe("Synthetic PRD-CM-CHEAP");
    expect(priced?.pricedBy).toBe("Synthetic PRD-CM-CHEAP");
  });

  it("converts money into cups, tbsp, tsp, weights, ml, each, and custom units directly", async () => {
    const flour = syntheticProduct("PRD-CM-FLOUR", {
      name: "Plain Flour",
      unitMappings: [
        manualUnitMapping(each, { value: 1, unit: "cup" }),
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
        manualUnitMapping(
          { value: 1, unit: "cup" },
          { value: 4, unit: "scoop" },
        ),
      ],
      averagePrices: [perEach(4, 1)],
    });
    const ing = { id: "ING-FLOUR", name: "Flour", products: [flour] };

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "cups",
      }),
    ).toMatchObject({ result: "2 cups", cost: null, pricedBy: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "tbsp",
      }),
    ).toMatchObject({ result: "32 tbsp", cost: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "tsp",
      }),
    ).toMatchObject({ result: "96 tsp", cost: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "g",
      }),
    ).toMatchObject({ result: "200 g", cost: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "oz",
      }),
    ).toMatchObject({
      result: expect.stringMatching(/^7\.05\d* oz$/),
      cost: null,
    });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "lb",
      }),
    ).toMatchObject({
      result: expect.stringMatching(/^0\.44\d* lb$/),
      cost: null,
    });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "ml",
      }),
    ).toMatchObject({
      result: expect.stringMatching(/^473\.1\d* ml$/),
      cost: null,
    });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "each",
      }),
    ).toMatchObject({ result: "2 each", cost: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 8,
        unit: "dollars",
        name: "Flour",
        target: "scoop",
      }),
    ).toMatchObject({ result: "8 scoops", cost: null });
  });

  it("shows both ends for a possibly-free $0-$4/kg range instead of flat $4", async () => {
    const maybeFree = syntheticProduct("PRD-CM-MAYBE-FREE", {
      unitMappings: [
        manualUnitMapping(
          { value: 1, unit: "kg" },
          { value: 0, upperValue: 4, unit: "dollar" },
        ),
      ],
      averagePrices: [],
    });
    const ing = { id: "ING-MAYBE", name: "Maybe", products: [maybeFree] };

    expect(
      await resolveConversionAnswer(ing, {
        value: 1,
        unit: "kg",
        name: "Maybe",
        target: "dollars",
      }),
    ).toMatchObject({ result: "$0 - $4", cost: null });

    expect(
      await resolveConversionAnswer(ing, {
        value: 1,
        unit: "kg",
        name: "Maybe",
        target: "g",
      }),
    ).toMatchObject({ result: "1000 g", cost: "$0 - $4" });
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

  it("suppresses stale stored prices when averagePrices is empty via productPriceInputs", async () => {
    const stale = syntheticProduct("PRD-CM-STALE", {
      ...productPriceInputs({
        price: 5,
        measuredPrices: [
          {
            price: 4,
            amount: { value: 100, unit: "g" },
            basis: "paid",
            id: null,
            seller: null,
            seenOn: null,
            estimated: false,
            receiptCount: 1,
          },
        ],
        averagePrices: [],
      }),
    });
    const ing = { id: "ING-STALE", name: "Synthetic Stale", products: [stale] };
    expect(
      await resolveConversionAnswer(ing, {
        value: 100,
        unit: "g",
        name: "Synthetic Stale",
        target: "dollars",
      }),
    ).toBeNull();
    expect(
      await resolveConversionAnswer(ing, {
        value: 5,
        unit: "dollars",
        name: "Synthetic Stale",
        target: "g",
      }),
    ).toBeNull();
  });

  it("shows sub-cent positive prices with precision ($0.004, $0 - $0.004) and keeps real $0 as $0", async () => {
    const fourPerKg = syntheticProduct("PRD-CM-4KG", {
      unitMappings: [
        manualUnitMapping(each, { value: 1, unit: "kg" }),
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 100, unit: "g" }),
      ],
      averagePrices: [perEach(4, 1)],
    });
    expect(
      await resolveConversionAnswer(
        { id: "ING-4KG", name: "Spice", products: [fourPerKg] },
        { value: 1, unit: "g", name: "Spice", target: "dollars" },
      ),
    ).toMatchObject({ result: "$0.004", cost: null });

    expect(
      await resolveConversionAnswer(
        { id: "ING-4KG", name: "Spice", products: [fourPerKg] },
        { value: 1, unit: "g", name: "Spice", target: "mg" },
      ),
    ).toMatchObject({ result: "1000 mg", cost: "$0.004" });

    const rangePerKg = syntheticProduct("PRD-CM-0-4KG", {
      unitMappings: [
        manualUnitMapping(
          { value: 1, unit: "kg" },
          { value: 0, upperValue: 4, unit: "dollar" },
        ),
      ],
      averagePrices: [],
    });
    expect(
      await resolveConversionAnswer(
        { id: "ING-0-4KG", name: "Maybe Spice", products: [rangePerKg] },
        { value: 1, unit: "g", name: "Maybe Spice", target: "dollars" },
      ),
    ).toMatchObject({ result: "$0 - $0.004", cost: null });

    const freePerKg = syntheticProduct("PRD-CM-FREE-KG", {
      unitMappings: [manualUnitMapping(each, { value: 1, unit: "kg" })],
      averagePrices: [perEach(0, 1)],
    });
    expect(
      await resolveConversionAnswer(
        { id: "ING-FREE-KG", name: "Free Spice", products: [freePerKg] },
        { value: 1, unit: "g", name: "Free Spice", target: "dollars" },
      ),
    ).toMatchObject({ result: "$0", cost: null });
  });
});
