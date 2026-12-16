import type { ActorContext } from "@cubby/schemas/context";
import type { LogMealInput, LogMealOut } from "@cubby/schemas/diary";
import {
  type MealRecipeId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { and, inArray } from "drizzle-orm";

import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { insertMealFoodsTx } from "~/domains/meal/server/repo/food";
import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { meal, mealRecipe } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { lockSlot, resolveTargetMeal, servePreparationTx } from "./move";

const mealKindFor = (preparations: LogMealInput["preparations"]) =>
  preparations.length > 0 &&
  preparations.every((item) => item.mode === "existingPreparation")
    ? ("leftovers" as const)
    : ("cooked" as const);

/**
 * Log one eating event: every food, batch and portion lands on one meal or
 * nothing does. Each lock set is taken once, up front and in id order: slot,
 * people, meals, catalog foods, then batches.
 */
export async function logMealTx(
  tx: DrizzleTransaction,
  input: LogMealInput,
  actor: ActorContext,
  usdaSources: ReadonlyMap<number, FoodSummary>,
): Promise<LogMealOut> {
  await lockSlot(tx, input);
  await lockLedgerPartiesForReference(tx, [
    ...input.foods.map((food) => food.ledgerPartyId),
    ...input.preparations.flatMap((item) =>
      item.portions.map((portion) => portion.ledgerPartyId),
    ),
  ]);
  const target = await resolveTargetMeal(tx, actor, input, {
    mealKind: mealKindFor(input.preparations),
    lockTarget: false,
  });

  const batchIds: MealRecipeId[] = input.preparations.flatMap((item) =>
    item.mode === "existingPreparation" ? [item.mealRecipeId] : [],
  );
  const batches = batchIds.length
    ? await tx
        .select({ mealId: mealRecipe.mealId })
        .from(mealRecipe)
        .where(and(inArray(mealRecipe.id, batchIds), notDeleted(mealRecipe)))
    : [];
  const mealIds = [
    ...new Set([target.id, ...batches.map((row) => row.mealId)]),
  ];
  const meals = await tx
    .select({ id: meal.id, date: meal.date, mealType: meal.mealType })
    .from(meal)
    .where(and(inArray(meal.id, mealIds), notDeleted(meal)))
    .orderBy(meal.id)
    .for("share");
  const destination = meals.find((row) => row.id === target.id);
  if (
    destination &&
    (destination.date !== target.date ||
      destination.mealType !== target.mealType)
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "The meal moved. Refresh before logging food.",
    );
  if (meals.length !== mealIds.length)
    throw createAppError(
      "MEAL_NOT_FOUND",
      "A source or target meal is no longer live.",
    );

  const foodIds = await insertMealFoodsTx(
    tx,
    target,
    input.foods.map((food) => ({
      ...food,
      intakeIntent: food.intakeIntent ?? input.intakeIntent,
    })),
    actor,
    usdaSources,
  );

  if (batchIds.length > 0)
    await tx
      .select({ id: mealRecipe.id })
      .from(mealRecipe)
      .where(and(inArray(mealRecipe.id, batchIds), notDeleted(mealRecipe)))
      .orderBy(mealRecipe.id)
      .for("update");
  const preparations: LogMealOut["preparations"] = [];
  for (const [index, item] of input.preparations.entries()) {
    const served = await servePreparationTx(
      tx,
      target,
      {
        ...item,
        portions: item.portions.map((portion) => ({
          ...portion,
          intakeIntent:
            portion.intakeIntent ??
            (portion.confirmed === undefined ? input.intakeIntent : undefined),
        })),
      },
      actor,
    );
    preparations.push({
      index,
      mealRecipeId: served.mealRecipeId,
      createdBatch: served.createdBatch,
      portions: served.savedPortions,
    });
  }

  return {
    mealId: parseShortcodeFor("meal", target.shortcode),
    date: target.date,
    mealType: target.mealType,
    createdMeal: target.created,
    foods: input.foods.map((food, index) => ({
      index,
      id: foodIds[index]!,
      ledgerPartyId: food.ledgerPartyId,
    })),
    preparations,
  };
}
