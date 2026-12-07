import { z } from "zod";
import { plainDate } from "./base-entity";
import { amount } from "./codec";

export const mealScale = z.number().min(0.01).max(1000);

/** Authored gram measurements are stored as positive whole grams. */
export const mealYieldGrams = z.number().int().positive();

export const mealDate = plainDate;

export const mealDateRange = z.object({ from: mealDate, to: mealDate });

/** A logged quantity is a scalar fact; conversions belong to its source. */
export const mealFoodAmount = z.strictObject({
  value: amount.shape.value.finite().positive(),
  unit: amount.shape.unit.trim().min(1),
});
export type MealFoodAmount = z.infer<typeof mealFoodAmount>;
