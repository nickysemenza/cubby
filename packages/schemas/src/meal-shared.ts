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

/** Explicit stored intake intent on a food entry or recipe portion. */
const mealIntakeIntentValues = ["logged", "planned", "skipped"] as const;
export const mealIntakeIntent = z
  .enum(mealIntakeIntentValues)
  .meta({ id: "MealIntakeIntent" });
export type MealIntakeIntent = z.infer<typeof mealIntakeIntent>;

/** Effective intake state resolved at `asOf` in the household timezone. */
const mealIntakeStateValues = [
  "logged",
  "assumed_eaten",
  "planned",
  "skipped",
] as const;
export const mealIntakeState = z
  .enum(mealIntakeStateValues)
  .meta({ id: "MealIntakeState" });
export type MealIntakeState = z.infer<typeof mealIntakeState>;

/** Provenance of how an entry's effective `intakeState` was determined. */
const mealIntakeSourceValues = [
  "explicit",
  "planned_elapsed",
  "legacy_confirmed",
  "legacy_inferred",
] as const;
export const mealIntakeSource = z
  .enum(mealIntakeSourceValues)
  .meta({ id: "MealIntakeSource" });
export type MealIntakeSource = z.infer<typeof mealIntakeSource>;
