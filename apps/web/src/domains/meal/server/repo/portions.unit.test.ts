import {
  type MealFoodEntryId,
  type MealId,
  type LedgerPartyId,
  type ProductId,
  type IngredientId,
} from "@cubby/schemas/identifiers";
import { rawMealFoodEntryOut } from "@cubby/schemas/meal-fields";
import {
  toStoredTotals,
  buildNutrition,
  type MeasureEstimate,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { aggregateTotals } from "~/lib/nutrition-estimates";

import { mapMealFoodEntryRow } from "./food";
import { batchTotalsFor, portionTotalsFor, yieldBasisFor } from "./portions";

const complete = (
  lower: number,
  upper: number | null = null,
): MeasureEstimate => ({
  status: "complete",
  lower,
  upper,
  coverage: { covered: 2, total: 2 },
});

const totals = (): NutritionTotals =>
  withMacros({
    cost: complete(10, 12),
    nutrition: buildNutrition((key) =>
      key === "kcal"
        ? complete(800, 960)
        : key === "protein"
          ? complete(80, 96)
          : { status: "unavailable", reason: "no_data" },
    ),
  });

describe("meal portion estimates", () => {
  it("prefers actual, then estimated, then current recipe yield", () => {
    const recipeYield = { value: 400, upperValue: 500, unit: "g" };
    expect(yieldBasisFor(525, 450, recipeYield, 2)).toEqual({
      kind: "actual",
      lowerGrams: 525,
      upperGrams: null,
    });
    expect(yieldBasisFor(null, 450, recipeYield, 2)).toEqual({
      kind: "estimated",
      lowerGrams: 450,
      upperGrams: null,
    });
    expect(yieldBasisFor(null, null, recipeYield, 2)).toEqual({
      kind: "recipe",
      lowerGrams: 800,
      upperGrams: 1000,
    });
  });

  it("extracts weight yield from recipe.yield.equivalents when primary yield is volume", () => {
    const basis = yieldBasisFor(
      null,
      null,
      {
        value: 2,
        unit: "cup",
        equivalents: [{ value: 480, unit: "g", unitKind: "weight" }],
      },
      1.5,
    );
    expect(basis).toEqual({
      kind: "recipe",
      lowerGrams: 720,
      upperGrams: null,
    });
  });

  it("scales every nutrient before applying a ranged recipe yield", () => {
    const basis = yieldBasisFor(
      null,
      null,
      { value: 400, upperValue: 500, unit: "g" },
      2,
    );
    const portion = portionTotalsFor(
      batchTotalsFor(toStoredTotals(totals()), new Date(), 2),
      basis,
      200,
    );

    expect(portion.cost).toMatchObject({
      status: "complete",
      lower: 4,
      upper: 6,
    });
    expect(portion.nutrition.protein).toMatchObject({
      status: "complete",
      lower: 32,
      upper: 48,
    });
    expect(portion.nutrition.calcium).toEqual({
      status: "unavailable",
      reason: "no_data",
    });
  });

  it("keeps missing and stale recipe totals explicit", () => {
    expect(batchTotalsFor(null, null, 1).cost).toEqual({
      status: "pending",
      reason: "totals_missing",
    });
    const stale = batchTotalsFor(totals(), null, 1);
    expect(stale.stale).toBe(true);
    expect(stale.nutrition.protein).toEqual(complete(80, 96));
  });

  it("keeps a known subtotal when another portion is pending", () => {
    const known = totals();
    const pending = batchTotalsFor(null, null, 1);
    const aggregate = aggregateTotals([known, pending]);

    expect(aggregate.cost).toMatchObject({
      status: "partial",
      lower: 10,
      upper: 12,
    });
    expect(aggregate.nutrition.kcal).toMatchObject({
      status: "partial",
      lower: 800,
      upper: 960,
    });
  });
});

describe("mapMealFoodEntryRow", () => {
  it("maps product, ingredient, and manual food entries into rawMealFoodEntryOut", () => {
    const mealCode = testShortcode("meal", "MEL-FOOD");
    const eaterCode = testShortcode("ledgerParty", "LPY-EATR");
    const productCode = testShortcode("product", "PRD-YOGU");
    const ingredientCode = testShortcode("ingredient", "ING-BERR");
    const createdAt = new Date("2026-06-16T08:00:00Z");
    const updatedAt = new Date("2026-06-16T08:05:00Z");

    const baseEntry = {
      id: "00000000-0000-4000-8000-000000000001" as MealFoodEntryId,
      mealId: "00000000-0000-4000-8000-000000000002" as MealId,
      ledgerPartyId: "00000000-0000-4000-8000-000000000003" as LedgerPartyId,
      productId: null as ProductId | null,
      ingredientId: null as IngredientId | null,
      amountValue: 150 as number | null,
      amountUnit: "g" as string | null,
      name: null as string | null,
      nutrients: null as { kcal?: number } | null,
      createdAt,
      updatedAt,
      deletedAt: null,
      isEstimate: false,
      evidence: null,
      intakeIntent: null,
      intakeUpdatedAt: null,
    };

    const productMapped = rawMealFoodEntryOut.parse(
      mapMealFoodEntryRow(mealCode, {
        entry: {
          ...baseEntry,
          sourceKind: "product",
          productId: "00000000-0000-4000-8000-000000000004" as ProductId,
        },
        eaterId: eaterCode,
        eaterName: "Synthetic Member",
        productId: productCode,
        productName: "Plain Yogurt",
        ingredientId: null,
        ingredientName: null,
      }),
    );
    expect(productMapped).toMatchObject({
      mealId: mealCode,
      sourceKind: "product",
      ledgerPartyId: eaterCode,
      eater: { id: eaterCode, name: "Synthetic Member" },
      productId: productCode,
      ingredientId: null,
      name: "Plain Yogurt",
      amount: { value: 150, unit: "g" },
      nutrients: null,
    });

    const ingredientMapped = rawMealFoodEntryOut.parse(
      mapMealFoodEntryRow(mealCode, {
        entry: {
          ...baseEntry,
          sourceKind: "ingredient",
          ingredientId: "00000000-0000-4000-8000-000000000005" as IngredientId,
          amountValue: 50,
        },
        eaterId: eaterCode,
        eaterName: "Synthetic Member",
        productId: null,
        productName: null,
        ingredientId: ingredientCode,
        ingredientName: "Blueberries",
      }),
    );
    expect(ingredientMapped).toMatchObject({
      sourceKind: "ingredient",
      productId: null,
      ingredientId: ingredientCode,
      name: "Blueberries",
      amount: { value: 50, unit: "g" },
      nutrients: null,
    });

    const manualMapped = rawMealFoodEntryOut.parse(
      mapMealFoodEntryRow(mealCode, {
        entry: {
          ...baseEntry,
          sourceKind: "manual",
          amountValue: null,
          amountUnit: null,
          name: "Cafe latte",
          nutrients: { kcal: 190 },
        },
        eaterId: eaterCode,
        eaterName: "Synthetic Member",
        productId: null,
        productName: null,
        ingredientId: null,
        ingredientName: null,
      }),
    );
    expect(manualMapped).toMatchObject({
      sourceKind: "manual",
      productId: null,
      ingredientId: null,
      name: "Cafe latte",
      amount: null,
      nutrients: { kcal: 190 },
    });
  });
});
