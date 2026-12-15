import type { MealType } from "@cubby/schemas/meal-classification";

import type { DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";

// A meal can serve multiple people. Lock the household slot before looking up
// candidate meals, even if the caller only intends to add one person's serving.
export function lockMealSlots(
  tx: DrizzleTransaction,
  slots: readonly { date: string; mealType: MealType }[],
) {
  return advisoryXactLocks(
    tx,
    "meal-slot",
    slots.map(({ date, mealType }) => `${date}:${mealType}`),
  );
}
