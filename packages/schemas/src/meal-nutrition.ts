import { fdcId } from "@cubby/schemas/usda-food";
import { z } from "zod";
import { dateTime } from "./codec";
import { withFieldEnvelopes } from "./field-envelope";
import {
  mealFieldEnvelopeFields,
  mealPublicReadFields,
} from "./generated/entity-field-envelope-fields.meal.gen";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { mealFoodAmount } from "./meal-amount";
import {
  mealEntryEvidenceInput,
  mealEntryEvidenceOut,
  mealFoodNutrients,
  mealFoodNutrientValues,
  mealUsdaFoodSelection,
  portionDescription,
  mealUsdaFoodSnapshot,
  type MealFoodNutrients,
} from "./meal-fields";
import {
  ledgerPartyShortcode,
  ingredientShortcode,
  mealFoodEntryId,
  mealRecipeId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifiers";
import {
  mealDate,
  mealIntakeIntent,
  mealIntakeSource,
  mealIntakeState,
  type MealIntakeIntent,
} from "./meal-shared";
import { generatedMealFieldSchemas } from "./generated/entity-field-schemas.meal.gen";
import {
  measureEstimate,
  nutritionProvenance,
  nutritionTotals,
} from "./nutrition";

export { type MealFoodNutrients, type MealIntakeIntent };
const foodEntryCommon = {
  id: mealFoodEntryId.optional(),
  mealId: mealShortcode,
  ledgerPartyId: ledgerPartyShortcode,
  isEstimate: z
    .boolean()
    .optional()
    .describe(
      "True for a rough estimate. Omit to preserve the existing flag on edit or default to false on create.",
    ),
  evidence: mealEntryEvidenceInput
    .nullable()
    .optional()
    .describe(
      "What was originally recorded, kept for review and never used to convert or calculate. Omit on update to keep it; null clears it.",
    ),
  intakeIntent: mealIntakeIntent
    .optional()
    .describe(
      "Explicit intake intent: logged counts immediately, planned affects projection until usual household mealtime, skipped is excluded. Omit on create to default to logged on today/past meals and planned on future meals; omit on update to preserve existing intent.",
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
    expectedRevision: z.string().optional(),
    fdcId: fdcId.optional(),
    portionDescription,
    name: z.string().trim().min(1).max(200),
    nutrients: mealFoodNutrients,
    amount: mealFoodAmount.nullable().optional(),
  }),
  z.object({ ...foodEntryCommon, ...mealUsdaFoodSelection }),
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
export const setMealIntakeIntentInput = z
  .discriminatedUnion("entryKind", [
    z.object({
      entryKind: z.literal("food"),
      mealId: mealShortcode,
      id: mealFoodEntryId,
      intakeIntent: mealIntakeIntent,
    }),
    z.object({
      entryKind: z.literal("recipePortion"),
      mealRecipeId,
      mealId: mealShortcode,
      ledgerPartyId: ledgerPartyShortcode,
      intakeIntent: mealIntakeIntent,
    }),
  ])
  .meta({ id: "SetMealIntakeIntentInput" });
export type SetMealIntakeIntentInput = z.infer<typeof setMealIntakeIntentInput>;
export const setMealIntakeIntentOut = z
  .object({
    entryKind: z.enum(["food", "recipePortion"]),
    mealId: mealShortcode,
    id: mealFoodEntryId.nullable(),
    mealRecipeId: mealRecipeId.nullable(),
    ledgerPartyId: ledgerPartyShortcode,
    intakeIntent: mealIntakeIntent,
    intakeState: mealIntakeState,
    intakeSource: mealIntakeSource,
    intakeUpdatedAt: dateTime,
    nextTransitionAt: dateTime.nullable(),
  })
  .meta({ id: "SetMealIntakeIntentOut" });
export type SetMealIntakeIntentOut = z.infer<typeof setMealIntakeIntentOut>;
export const mealNutritionInput = z.union([
  z.object({ mealId: mealShortcode }),
  z.object({ date: z.iso.date() }),
]);
export type MealNutritionInput = z.infer<typeof mealNutritionInput>;
export const nutritionMeal = withFieldEnvelopes(
  z.object({
    id: mealShortcode,
    date: mealDate,
    displayName: generatedMealFieldSchemas.read.displayName,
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
  intakeState: mealIntakeState.default("logged"),
  intakeIntent: mealIntakeIntent.nullable().default(null),
  intakeSource: mealIntakeSource.default("explicit"),
  nextTransitionAt: dateTime.nullable().default(null),
  nutritionProvenance: nutritionProvenance
    .nullable()
    .optional()
    .describe("Where this food's calories come from; null when none are known"),
};
const foodEvidence = mealEntryEvidenceOut.nullable().optional();
export const mealNutritionFood = z.discriminatedUnion("sourceKind", [
  z.object({
    ...foodCommon,
    sourceKind: z.literal("ingredient"),
    id: mealFoodEntryId,
    evidence: foodEvidence,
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
    evidence: foodEvidence,
    productId: productShortcode,
  }),
  z.object({
    ...foodCommon,
    sourceKind: z.literal("manual"),
    id: mealFoodEntryId,
    revision: z.string().optional(),
    evidence: foodEvidence,
    nutrients: mealFoodNutrientValues,
    usda: mealUsdaFoodSnapshot.optional(),
  }),
]);
export type MealNutritionFood = z.infer<typeof mealNutritionFood>;
const mealNutritionPerson = z
  .object({
    eater: ledgerPartyRefOut,
    /** Actual consumed totals at `asOf` (logged + assumed_eaten). */
    totals: nutritionTotals,
    /** Projected totals at `asOf` (actual + planned; excludes skipped). */
    projectedTotals: nutritionTotals,
    hasEstimates: z.boolean().default(false),
    projectedHasEstimates: z.boolean().default(false),
    nextTransitionAt: dateTime.nullable().default(null),
    meals: z.array(
      z.object({
        meal: nutritionMeal,
        totals: nutritionTotals,
        projectedTotals: nutritionTotals,
        hasEstimates: z.boolean().default(false),
        projectedHasEstimates: z.boolean().default(false),
        nextTransitionAt: dateTime.nullable().default(null),
      }),
    ),
    foods: z.array(mealNutritionFood),
  })
  .meta({ id: "MealNutritionPerson" });
export type MealNutritionPerson = z.infer<typeof mealNutritionPerson>;
export const mealNutritionOut = z.object({
  asOf: dateTime,
  nextTransitionAt: dateTime.nullable(),
  meals: z.array(nutritionMeal),
  people: z.array(mealNutritionPerson),
});
export type MealNutritionOut = z.infer<typeof mealNutritionOut>;
