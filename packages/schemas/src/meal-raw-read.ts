/** Repository/compiler projections. Public Meal reads use generated envelopes. */
import { readSchemas as definitionSchemas } from "./entity-definitions/06-meal.entity";
import { z } from "zod";
import { mealShortcode } from "./identifier-fields";
import { mealDate } from "./meal-shared";
import { mealTypeSchema, mealKindSchema } from "./meal-classification";
import { mealTotals } from "./meal-fields";

export { type RawMealFoodEntryOut, type RawMealRecipeOut } from "./meal-fields";
export const rawMealOutput = definitionSchemas.output;
export const rawMealList = definitionSchemas.list;
export type RawMealOutput = z.output<typeof rawMealOutput>;
export const rawUpcomingMealSummary = z.object({
  id: mealShortcode,
  date: mealDate,
  name: z.string().nullable(),
  mealType: mealTypeSchema.nullable(),
  mealKind: mealKindSchema,
  totals: mealTotals,
});
export type RawUpcomingMealSummary = z.output<typeof rawUpcomingMealSummary>;
