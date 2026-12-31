import type {
  WFoodAmountInput,
  WFoodDerivedFrom,
  WProductInput,
} from "@cubby/recipebridge";
import type { DerivedNutritionMode } from "@cubby/schemas/codec";
import type { IngredientWithFoodLeanOut } from "@cubby/schemas/ingredient";
import type {
  MealFoodAmount,
  MealFoodNutrients,
  MealPreparationYieldBasis,
} from "@cubby/schemas/meal";
import type {
  MeasureEstimate,
  NutritionTotals,
} from "@cubby/schemas/nutrition";
import type { ProductMeasuredPrice } from "@cubby/schemas/product-fields";
import type { RecipeYield } from "@cubby/schemas/recipe-shared";
import { isNutrientKey, TIER1_NUTRIENTS } from "@cubby/schemas/usda-food";

import {
  fromWMeasureEstimate,
  fromWTotals,
  nutrientOptOutCodes,
  toWTotals,
} from "./nutrition-estimates";
import { nutrientTargets, toWAmount, toWProductInput } from "./recipe-costing";
import { wasm } from "./wasm";

type WProductParams = Parameters<typeof toWProductInput>[0];

type NutritionProduct = Omit<WProductParams, "measuredPrices" | "pricing"> & {
  measuredPrices?: readonly ProductMeasuredPrice[] | null;
  pricing?: Pick<NonNullable<WProductParams["pricing"]>, "effectivePrice"> & {
    measuredPrices?: readonly ProductMeasuredPrice[] | null;
    averagePrices?: WProductParams["averagePrices"];
  };
};

export type FoodAmountSource =
  | { kind: "product"; product: NutritionProduct }
  | {
      kind: "ingredient";
      ingredient: Pick<IngredientWithFoodLeanOut, "naKinds"> & {
        product: NutritionProduct[];
      };
      derivedSource?: {
        ingredient: Pick<IngredientWithFoodLeanOut, "naKinds"> & {
          product: NutritionProduct[];
        };
        yieldFactor: number;
        nutritionMode: DerivedNutritionMode;
      };
    }
  | {
      kind: "recipe";
      /** Current batch totals, already multiplied by `scale`. */
      batch: NutritionTotals;
      yieldBasis: MealPreparationYieldBasis;
      recipeYield: RecipeYield | null;
      /** Servings in the unscaled recipe. */
      servings: number | null;
      servingsUpper?: number;
      scale: number;
    }
  | { kind: "manual"; nutrients: MealFoodNutrients }
  | { kind: "unavailable" };

export type FoodAmountCalculation = {
  totals: NutritionTotals;
  /** Exact resolved weight only; ranged weights remain represented in `weight`. */
  grams: number | null;
  weight: MeasureEstimate;
  /** Fraction of the current prepared batch; only recipe sources provide it. */
  batchShare: MeasureEstimate;
};

const toWProduct = (product: NutritionProduct): WProductInput => {
  const averagePrices =
    product.averagePrices !== undefined
      ? product.averagePrices
      : product.pricing?.averagePrices;
  const measuredPrices =
    product.measuredPrices ?? product.pricing?.measuredPrices ?? [];
  return toWProductInput({
    ...product,
    measuredPrices,
    ...(averagePrices !== undefined ? { averagePrices } : {}),
  });
};

const toMappedProducts = (products: NutritionProduct[]): WProductInput[] =>
  products.map(toWProduct);

const mappedSource = (
  products: NutritionProduct[],
  optOuts: readonly string[] = [],
  derivedFrom?: WFoodDerivedFrom,
): WFoodAmountInput["source"] => ({
  kind: "mapped",
  nutrient_opt_out_codes: nutrientOptOutCodes(optOuts),
  products: toMappedProducts(products),
  ...(derivedFrom ? { derived_from: derivedFrom } : {}),
});

const toWSource = (source: FoodAmountSource): WFoodAmountInput["source"] => {
  switch (source.kind) {
    case "product":
      return mappedSource([source.product]);
    case "ingredient":
      return mappedSource(
        source.ingredient.product,
        source.ingredient.naKinds ?? [],
        source.derivedSource
          ? {
              source_products: toMappedProducts(
                source.derivedSource.ingredient.product,
              ),
              source_nutrient_opt_out_codes: nutrientOptOutCodes(
                source.derivedSource.ingredient.naKinds ?? [],
              ),
              yield_factor: source.derivedSource.yieldFactor,
              nutrition_mode: source.derivedSource.nutritionMode,
            }
          : undefined,
      );
    case "recipe":
      return {
        kind: "recipe",
        batch: toWTotals(source.batch),
        yield_basis: {
          kind: source.yieldBasis.kind,
          lower_grams: source.yieldBasis.lowerGrams,
          upper_grams: source.yieldBasis.upperGrams,
        },
        recipe_yield: source.recipeYield ? toWAmount(source.recipeYield) : null,
        ...(source.recipeYield?.equivalents &&
        source.recipeYield.equivalents.length > 0
          ? {
              recipe_yield_equivalents:
                source.recipeYield.equivalents.map(toWAmount),
            }
          : {}),
        servings: source.servings,
        ...(source.servingsUpper != null
          ? { servings_upper: source.servingsUpper }
          : {}),
        scale: source.scale,
      };
    case "manual":
      return {
        kind: "manual",
        nutrients: Object.entries(source.nutrients).flatMap(([key, value]) =>
          value == null || !isNutrientKey(key)
            ? []
            : [{ code: TIER1_NUTRIENTS[key].code, value }],
        ),
      };
    case "unavailable":
      return { kind: "unavailable" };
  }
};

/**
 * Resolve one logged amount against its current source data. Unit conversion,
 * product graph merging, price selection, and recipe-yield range arithmetic
 * live in recipebridge; unknown or stale source units become unavailable data.
 */
export const calculateFoodAmount = (
  amount: MealFoodAmount | null,
  source: FoodAmountSource,
): FoodAmountCalculation => {
  const result = wasm.calculate_food_amount({
    amount: amount ? toWAmount(amount) : null,
    source: toWSource(source),
    nutrient_targets: nutrientTargets(),
  });
  return {
    totals: {
      ...fromWTotals(result.totals),
      ...(source.kind === "recipe" && source.batch.stale
        ? { stale: true }
        : {}),
    },
    grams: result.grams ?? null,
    weight: fromWMeasureEstimate(result.weight),
    batchShare: fromWMeasureEstimate(result.batch_share),
  };
};

export const manualFoodTotals = (
  nutrients: MealFoodNutrients,
): NutritionTotals =>
  calculateFoodAmount(null, { kind: "manual", nutrients }).totals;

export function productFoodTotals(
  product: NutritionProduct,
  grams: number,
): NutritionTotals {
  return calculateFoodAmount(
    { value: grams, unit: "g" },
    { kind: "product", product },
  ).totals;
}

/** A package label overrides USDA serving weights, including when they conflict. */
export function productServingGrams(product: NutritionProduct): number | null {
  return (
    wasm.product_serving_grams(
      toWProduct(product),
      product.labelNutrition?.servingGrams,
    ) ?? null
  );
}
