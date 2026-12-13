import { z } from "zod";
import { withFieldEnvelopes } from "./field-envelope";
import {
  mealFieldEnvelopeFields,
  mealPublicReadFields,
} from "./generated/entity-field-envelope-fields.meal.gen";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { mealFoodAmount } from "./meal-amount";
import { mealFoodNutrients, type MealFoodNutrients } from "./meal-fields";
import {
  ledgerPartyShortcode,
  ingredientShortcode,
  mealFoodEntryId,
  mealRecipeId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifiers";
import { mealDate } from "./meal-shared";
import { generatedMealFieldSchemas } from "./generated/entity-field-schemas.meal.gen";
import { nutritionTotals, measureEstimate } from "./nutrition";

export { type MealFoodNutrients };
const foodEntryCommon = {
  id: mealFoodEntryId.optional(),
  mealId: mealShortcode,
  ledgerPartyId: ledgerPartyShortcode,
  isEstimate: z
    .boolean()
    .default(false)
    .describe(
      "True when this food entry is a rough ballpark estimate rather than weighed or label-backed.",
    ),
};
export const saveMealFoodInput = z.discriminatedUnion("sourceKind", [
  z.object({
    ...foodEntryCommon,
    sourceKind: z.literal("product"),
    productId: productShortcode,
    amount: mealFoodAmount,
  }),
  z.object({
    ...foodEntryCommon,
    sourceKind: z.literal("ingredient"),
    ingredientId: ingredientShortcode,
    amount: mealFoodAmount,
  }),
  z.object({
    ...foodEntryCommon,
    sourceKind: z.literal("manual"),
    name: z.string().trim().min(1).max(200),
    nutrients: mealFoodNutrients,
    amount: mealFoodAmount.nullable().optional(),
  }),
]);
export type SaveMealFoodInput = z.infer<typeof saveMealFoodInput>;
export const removeMealFoodInput = z.object({
  mealId: mealShortcode,
  id: mealFoodEntryId,
});
export const mealFoodMutationOut = removeMealFoodInput.pick({
  mealId: true,
  id: true,
});
export const mealNutritionInput = z.union([
  z.object({ mealId: mealShortcode }),
  z.object({ date: z.iso.date() }),
]);
export type MealNutritionInput = z.infer<typeof mealNutritionInput>;
export const nutritionMeal = withFieldEnvelopes(
  z.object({
    id: mealShortcode,
    date: mealDate,
    name: generatedMealFieldSchemas.read.name,
    mealType: generatedMealFieldSchemas.read.mealType,
  }),
  { mealType: mealFieldEnvelopeFields.mealType },
  mealPublicReadFields,
);
const foodCommon = {
  meal: nutritionMeal,
  name: z.string(),
  amount: mealFoodAmount.nullable(),
  grams: z.number().positive().nullable(),
  weight: measureEstimate,
  batchShare: measureEstimate,
  totals: nutritionTotals,
  isEstimate: z.boolean().default(false),
};
export const mealNutritionFood = z.discriminatedUnion("sourceKind", [
  z.object({
    ...foodCommon,
    sourceKind: z.literal("ingredient"),
    id: mealFoodEntryId,
    ingredientId: ingredientShortcode,
  }),
  z.object({
    ...foodCommon,
    sourceKind: z.literal("recipe"),
    mealRecipeId,
    recipeId: recipeShortcode,
    sourceMealId: mealShortcode,
  }),
  z.object({
    ...foodCommon,
    sourceKind: z.literal("product"),
    id: mealFoodEntryId,
    productId: productShortcode,
  }),
  z.object({
    ...foodCommon,
    sourceKind: z.literal("manual"),
    id: mealFoodEntryId,
    nutrients: mealFoodNutrients,
  }),
]);
export type MealNutritionFood = z.infer<typeof mealNutritionFood>;
const mealNutritionPerson = z
  .object({
    eater: ledgerPartyRefOut,
    totals: nutritionTotals,
    hasEstimates: z.boolean().default(false),
    meals: z.array(
      z.object({
        meal: nutritionMeal,
        totals: nutritionTotals,
        hasEstimates: z.boolean().default(false),
      }),
    ),
    foods: z.array(mealNutritionFood),
  })
  .meta({ id: "MealNutritionPerson" });
export type MealNutritionPerson = z.infer<typeof mealNutritionPerson>;
export const mealNutritionOut = z.object({
  meals: z.array(nutritionMeal),
  people: z.array(mealNutritionPerson),
});
