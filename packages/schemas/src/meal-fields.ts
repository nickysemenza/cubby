import { z } from "zod";
import { timestampedFields } from "./base-entity";
import { storedProjectionVersionsSchema } from "./field-envelope";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
  mealFoodEntryId,
  mealRecipeId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifier-fields";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { mealFoodAmount, mealScale, mealYieldGrams } from "./meal-shared";
import { nutrientKey, nutritionTotals } from "./nutrition";
import {
  rawRecipeTopLevel,
  recipeDecisions,
  recipeTotals,
} from "./recipe-shared";

/** @public Names a generated native model. */
export const mealFoodNutrients = z
  .partialRecord(nutrientKey, z.number().nonnegative())
  .refine(
    (values) => Object.values(values).some((value) => value != null),
    "Enter at least one nutrient",
  );
export type MealFoodNutrients = z.infer<typeof mealFoodNutrients>;

export const mealFoodSourceKind = z.enum(["ingredient", "product", "manual"]);
export type MealFoodSourceKind = z.infer<typeof mealFoodSourceKind>;

export const rawMealFoodEntryOut = z.object({
  id: mealFoodEntryId,
  mealId: mealShortcode,
  sourceKind: mealFoodSourceKind,
  ledgerPartyId: ledgerPartyShortcode,
  eater: ledgerPartyRefOut,
  productId: productShortcode.nullable(),
  ingredientId: ingredientShortcode.nullable(),
  name: z.string(),
  amount: mealFoodAmount.nullable(),
  nutrients: mealFoodNutrients.nullable(),
  ...timestampedFields,
});
export type RawMealFoodEntryOut = z.infer<typeof rawMealFoodEntryOut>;

export const mealRecipeInput = z.object({
  recipeId: recipeShortcode.describe("Recipe ID to plan into the meal"),
  scale: mealScale.default(1).describe("Scale multiplier (1 = as written)"),
  sortOrder: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe("Sort order within the meal"),
  estimatedYieldGrams: mealYieldGrams
    .nullable()
    .optional()
    .describe(
      "Estimated total cooked yield in grams for this planned occurrence",
    ),
  decisions: recipeDecisions
    .optional()
    .meta({ opaque: true })
    .describe("Per-line cook/plan decisions keyed by transitive line path"),
});
export type MealRecipeInput = z.infer<typeof mealRecipeInput>;

const scaledTotals = nutritionTotals;

/** A recipe as summarized inside a meal (no ingredient graph). */
const rawMealRecipeSummary = rawRecipeTopLevel
  .pick({
    id: true,
    name: true,
    servings: true,
    yield: true,
  })
  .extend({
    totals: recipeTotals.nullish(),
    storedProjectionVersions: storedProjectionVersionsSchema,
  });

export const rawMealRecipeOut = z.object({
  id: mealRecipeId,
  mealId: mealShortcode,
  recipeId: recipeShortcode,
  recipe: rawMealRecipeSummary,
  scale: mealScale,
  sortOrder: z.number().int().nullable(),
  estimatedYieldGrams: mealYieldGrams.nullable(),
  actualYieldGrams: mealYieldGrams.nullable(),
  decisions: recipeDecisions.optional(),
  /** Current recipe totals scaled to this occurrence. */
  scaledTotals,
  ...timestampedFields,
});
export type RawMealRecipeOut = z.infer<typeof rawMealRecipeOut>;

export const mealTotals = nutritionTotals;

import { displayImagesField } from "./display-images";
import { listLabel } from "./entity-definitions/label-field";
export function mealReadSchemas<S extends z.ZodRawShape>(base: z.ZodObject<S>) {
  const list = base.extend({
    displayImages: displayImagesField,
    // Server-composed text for the Cost column.
    costTotalLabel: listLabel,
  });
  return { output: base, list, detail: base };
}
