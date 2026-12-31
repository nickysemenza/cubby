import { saveMealFoodInput } from "@cubby/schemas/meal";
import { buildNutrition, withMacros } from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  calculateFoodAmount,
  manualFoodTotals,
  productFoodTotals,
  productServingGrams,
} from "./meal-food-nutrition";
import { aggregateTotals } from "./nutrition-estimates";
import { computeRecipeCosting } from "./recipe-costing";
import {
  getName,
  makeEntry,
  makeProduct,
  makeRootRecipe,
} from "./recipe-costing.fixtures";

describe("food logging amounts", () => {
  it("attributes verified gaps per nutrient through a serving and a meal", () => {
    const product = makeProduct("Example cereal", {
      labelNutrition: {
        servingGrams: 30,
        nutrients: { fat: 0, kcal: 120 },
        source: null,
        formulation: { verifiedFdcId: 1234, evidence: "Verified recipe" },
      },
      nutrientsPer100: { "203": 10, "204": 5 },
    });
    product.food!.fdc_id = 1234;
    product.food!.foodInfo.data_type = "foundation_food";
    const { totals } = calculateFoodAmount(
      { value: 1, unit: "serving" },
      { kind: "product", product },
    );
    expect(totals.nutrition.protein).toMatchObject({
      lower: 3,
      coverage: { supplementFdcIds: [1234] },
    });
    expect(totals.nutrition.fat).toMatchObject({ lower: 0 });
    expect(totals.nutrition.fat).not.toHaveProperty(
      "coverage.supplementFdcIds",
    );
    expect(aggregateTotals([totals, totals]).nutrition.protein).toMatchObject({
      lower: 6,
      coverage: { supplementFdcIds: [1234] },
    });
  });

  it("follows a stored serving through slices to grams", () => {
    const product = makeProduct("Example loaf", {
      mappings: [
        { a: { value: 1, unit: "serving" }, b: { value: 2, unit: "slice" } },
        { a: { value: 3, unit: "slice" }, b: { value: 90, unit: "g" } },
      ],
    });
    expect(productServingGrams(product)).toBe(60);
  });

  it("uses an NLEA reference for servings without changing household units", () => {
    const product = makeProduct("Example fruit", {
      nutrientsPer100: { "208": 50 },
    });
    product.food!.portionInfoRaw = [
      { amount: 1, modifier: "medium", gram_weight: 90 },
      { amount: 1, modifier: "NLEA serving", gram_weight: 120 },
    ];
    expect(productServingGrams(product)).toBe(120);
    const result = calculateFoodAmount(
      { value: 1.5, unit: "serving" },
      { kind: "product", product },
    );
    expect(result.grams).toBe(180);
    expect(result.totals.nutrition.kcal).toMatchObject({ lower: 90 });
  });

  it("uses a USDA label serving without requiring household text", () => {
    const product = makeProduct("Example cereal", {
      nutrientsPer100: { "208": 400, "203": 10 },
      mappings: [
        { a: { value: 1, unit: "each" }, b: { value: 300, unit: "g" } },
      ],
    });
    product.food!.brandedFoodInfo = {
      brand_owner: null,
      brand_name: null,
      branded_food_category: null,
      gtin_upc: "00000000000000",
      ingredients: null,
      serving: {
        serving_size: 30,
        serving_size_unit: "g",
        household_serving_fulltext: null,
      },
    };
    const result = calculateFoodAmount(
      { value: 1, unit: "serving" },
      { kind: "product", product },
    );
    expect(result.grams).toBe(30);
    expect(result.totals.nutrition.kcal).toMatchObject({ lower: 120 });
    expect(productServingGrams(product)).toBe(30);
    const packageResult = calculateFoodAmount(
      { value: 1, unit: "each" },
      { kind: "product", product },
    );
    expect(packageResult.grams).toBe(300);
  });

  it("resolves a canonical serving from the current label before stored mappings", () => {
    const product = makeProduct("Example cereal", {
      labelNutrition: {
        servingGrams: 30,
        nutrients: { kcal: 120, protein: 4 },
        source: null,
      },
      mappings: [
        { a: { value: 1, unit: "serving" }, b: { value: 40, unit: "g" } },
      ],
      food: {
        fdc_id: 1,
        legacyFoodInfo: null,
        foodInfo: { data_type: "branded_food", description: "Example cereal" },
        nutritionInfo: {
          nutrientSummary: [],
          nutrientsPer100: { "208": 900 },
        },
        portionInfoRaw: [],
        brandedFoodInfo: {
          brand_owner: null,
          brand_name: null,
          branded_food_category: null,
          gtin_upc: "000000000000",
          ingredients: null,
          serving: {
            serving_size: 40,
            serving_size_unit: "g",
            household_serving_fulltext: "1 serving",
          },
        },
      },
    });
    const result = calculateFoodAmount(
      { value: 1.5, unit: "serving" },
      { kind: "product", product },
    );
    expect(result.grams).toBe(45);
    expect(result.weight).toMatchObject({ status: "complete", lower: 45 });
    expect(result.totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 180,
    });
  });

  it("uses live scaled servings for a recipe amount", () => {
    const result = calculateFoodAmount(
      { value: 2, unit: "servings" },
      {
        kind: "recipe",
        batch: withMacros({
          cost: {
            status: "complete",
            lower: 20,
            upper: null,
            coverage: { covered: 1, total: 1 },
          },
          nutrition: buildNutrition((key) =>
            key === "kcal"
              ? {
                  status: "complete",
                  lower: 2_000,
                  upper: null,
                  coverage: { covered: 1, total: 1 },
                }
              : { status: "unavailable", reason: "no_data" },
          ),
        }),
        yieldBasis: {
          kind: "actual",
          lowerGrams: 800,
          upperGrams: null,
        },
        recipeYield: null,
        servings: 8,
        scale: 2,
      },
    );
    expect(result.batchShare).toMatchObject({
      status: "complete",
      lower: 0.125,
    });
    expect(result.grams).toBe(100);
    expect(result.totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 250,
    });
  });

  it("keeps entered grams exact while recipe yield uncertainty ranges totals", () => {
    const result = calculateFoodAmount(
      { value: 100, unit: "g" },
      {
        kind: "recipe",
        batch: withMacros({
          cost: { status: "unavailable", reason: "no_data" },
          nutrition: buildNutrition((key) =>
            key === "kcal"
              ? {
                  status: "complete",
                  lower: 1_000,
                  upper: null,
                  coverage: { covered: 1, total: 1 },
                }
              : { status: "unavailable", reason: "no_data" },
          ),
        }),
        yieldBasis: {
          kind: "recipe",
          lowerGrams: 800,
          upperGrams: 1_000,
        },
        recipeYield: { value: 800, upperValue: 1_000, unit: "g" },
        servings: null,
        scale: 1,
      },
    );
    expect(result.grams).toBe(100);
    expect(result.weight).toMatchObject({
      status: "complete",
      lower: 100,
      upper: null,
    });
    expect(result.batchShare).toMatchObject({
      status: "complete",
      lower: 0.1,
      upper: 0.125,
    });
    expect(result.totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 100,
      upper: 125,
    });
  });

  it("returns unavailable estimates for an unknown source unit", () => {
    const result = calculateFoodAmount(
      { value: 1, unit: "mystery ladle" },
      {
        kind: "recipe",
        batch: withMacros({
          cost: { status: "unavailable", reason: "no_data" },
          nutrition: buildNutrition((nutrient) =>
            nutrient === "kcal"
              ? {
                  status: "complete",
                  lower: 800,
                  upper: null,
                  coverage: { covered: 1, total: 1 },
                }
              : { status: "unavailable", reason: "no_data" },
          ),
        }),
        yieldBasis: {
          kind: "actual",
          lowerGrams: 800,
          upperGrams: null,
        },
        recipeYield: { value: 4, unit: "cup" },
        servings: null,
        scale: 1,
      },
    );
    expect(result.grams).toBeNull();
    expect(result.batchShare.status).toBe("unavailable");
    expect(result.totals.nutrition.kcal.status).toBe("unavailable");
  });

  it("uses package weight despite conflicting serving mappings and supports fractions", () => {
    const product = makeProduct("Example cereal", {
      labelNutrition: {
        servingGrams: 30,
        nutrients: { kcal: 120, protein: 4, fat: 0 },
        source: null,
      },
      mappings: [
        { a: { value: 1, unit: "serving" }, b: { value: 40, unit: "g" } },
      ],
      nutrientsPer100: { "208": 900, "205": 80 },
    });
    expect(productServingGrams(product)).toBe(30);
    const totals = productFoodTotals(
      product,
      1.5 * productServingGrams(product)!,
    );
    expect(totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 180,
    });
    expect(totals.nutrition.protein).toMatchObject({
      status: "complete",
      lower: 6,
    });
    expect(totals.nutrition.fat).toMatchObject({
      status: "complete",
      lower: 0,
    });
    expect(totals.nutrition.carbs.status).toBe("unavailable");
  });
  it("does not equate one package with one serving", () => {
    const product = makeProduct("Example bag", {
      mappings: [
        { a: { value: 1, unit: "each" }, b: { value: 300, unit: "g" } },
      ],
    });
    expect(productServingGrams(product)).toBeNull();
  });
  it("uses available serving mappings without a package label", () => {
    const product = makeProduct("Example food", {
      mappings: [
        { a: { value: 1, unit: "serving" }, b: { value: 25, unit: "g" } },
      ],
      nutrientsPer100: { "208": 400, "203": 10 },
    });
    expect(productServingGrams(product)).toBe(25);
    expect(productFoodTotals(product, 12.5).nutrition.protein).toMatchObject({
      status: "complete",
      lower: 1.25,
    });
  });
  it("keeps missing contributions partial and explicit zero complete", () => {
    const total = aggregateTotals([
      manualFoodTotals({ kcal: 100, fat: 0 }),
      manualFoodTotals({ kcal: 50, protein: 4, fat: 0 }),
    ]);
    expect(total.nutrition.protein).toMatchObject({
      status: "partial",
      lower: 4,
    });
    expect(total.nutrition.fat).toMatchObject({ status: "complete", lower: 0 });
    expect(total.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 150,
    });
  });
  it("requires a name and a nutrient while allowing weightless manual entries", () => {
    const common = {
      mealId: testShortcode("meal", "MEL-TEST"),
      ledgerPartyId: testShortcode("ledgerParty", "LPY-TEST"),
      sourceKind: "manual",
      grams: null,
    };
    expect(
      saveMealFoodInput.safeParse({
        ...common,
        name: " ",
        nutrients: { kcal: 0 },
      }).success,
    ).toBe(false);
    expect(
      saveMealFoodInput.safeParse({ ...common, name: "Snack", nutrients: {} })
        .success,
    ).toBe(false);
    expect(
      saveMealFoodInput.safeParse({
        ...common,
        name: "Snack",
        nutrients: { kcal: 0 },
      }).success,
    ).toBe(true);
  });

  it("costs a directly logged Product from pricing.averagePrices ($4 paid + $6 saved -> $5)", () => {
    const product = makeProduct("Synthetic cheese block", { price: 4 });
    product.pricing.averagePrices = [
      { unit: "each", price: 5, count: 2, estimated: false },
    ];
    const { totals } = calculateFoodAmount(
      { value: 1, unit: "each" },
      { kind: "product", product },
    );
    expect(totals.cost).toMatchObject({ status: "complete", lower: 5 });
  });

  it("costs a Product priced only per lb when logged directly", () => {
    const product = makeProduct("Synthetic bulk squash", { price: null });
    product.pricing.averagePrices = [
      { unit: "lb", price: 8, count: 1, estimated: false },
    ];
    const { totals } = calculateFoodAmount(
      { value: 8, unit: "oz" },
      { kind: "product", product },
    );
    expect(totals.cost).toMatchObject({ status: "complete", lower: 4 });
  });

  it("costs one loose Product the same logged directly, through its Ingredient, and in a recipe", () => {
    const onion = makeProduct("Synthetic Yellow Onion, 1 Each", { price: 4 });
    onion.packageForm = null;
    onion.pricing.averagePrices = [
      { unit: "each", price: 5, count: 2, estimated: false },
    ];
    const direct = calculateFoodAmount(
      { value: 1, unit: "whole" },
      { kind: "product", product: onion },
    );
    const viaIngredient = calculateFoodAmount(
      { value: 1, unit: "whole" },
      {
        kind: "ingredient",
        ingredient: { naKinds: [], product: [onion] },
      },
    );
    const entry = makeEntry("ING-ONIN", "Synthetic onion", [
      { value: 1, unit: "whole" },
    ]);
    const root = makeRootRecipe([entry]);
    const ingredientId = entry.ingredient!.id;
    const recipeCosting = computeRecipeCosting(
      [root],
      {
        [ingredientId]: {
          id: ingredientId,
          name: "Synthetic onion",
          naKinds: [],
          product: [
            {
              ...onion,
              averagePrices: onion.pricing.averagePrices,
            },
          ],
        },
      },
      getName,
    ).get(root.id);

    expect(direct.totals.cost).toMatchObject({ status: "complete", lower: 5 });
    expect(viaIngredient.totals.cost).toMatchObject({
      status: "complete",
      lower: 5,
    });
    expect(recipeCosting?.totals.estimates.cost).toMatchObject({
      status: "complete",
      lower: 5,
    });
  });
});
