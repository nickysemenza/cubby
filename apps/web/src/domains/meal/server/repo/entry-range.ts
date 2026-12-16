import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { IntakeRangeInput } from "@cubby/schemas/meal-entry-change";
import { and, asc, eq, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
export const KIND_RANK = { food: 0, recipePortion: 1 } as const;
type RangeKey = [date: string, mealId: string, kind: number, childId: string];

const compareKeys = (a: RangeKey, b: RangeKey) => {
  for (const index of [0, 1, 2, 3] as const) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
};

/** One page of child keys in (day, meal, kind, child) order. */
export async function readRangeKeys(
  db: Database,
  input: IntakeRangeInput,
  memberId: LedgerPartyId,
  after: RangeKey | null,
  take: number,
) {
  const inRange = and(
    notDeleted(meal),
    gte(meal.date, input.from),
    lte(meal.date, input.to),
  );
  const beyond = (rank: number, child: AnyPgColumn): SQL | undefined =>
    after
      ? sql`(${meal.date}, ${meal.id}, ${rank}::int, ${child}) > (${after[0]}::date, ${after[1]}::uuid, ${after[2]}::int, ${after[3]}::uuid)`
      : undefined;
  const kinds = input.sourceKinds;
  const foodKinds = (
    kinds ?? (["product", "ingredient", "manual"] as const)
  ).flatMap((kind) => (kind === "recipe" ? [] : [kind]));
  const sourceMeal = alias(meal, "IntakeSourceMeal");
  const [foods, portions] = await Promise.all([
    foodKinds.length
      ? getDb(db)
          .select({
            date: meal.date,
            mealId: meal.id,
            childId: mealFoodEntry.id,
          })
          .from(mealFoodEntry)
          .innerJoin(meal, eq(mealFoodEntry.mealId, meal.id))
          .where(
            and(
              inRange,
              notDeleted(mealFoodEntry),
              eq(mealFoodEntry.ledgerPartyId, memberId),
              inArray(mealFoodEntry.sourceKind, foodKinds),
              beyond(KIND_RANK.food, mealFoodEntry.id),
            ),
          )
          .orderBy(asc(meal.date), asc(meal.id), asc(mealFoodEntry.id))
          .limit(take)
      : [],
    !kinds || kinds.includes("recipe")
      ? getDb(db)
          .select({
            date: meal.date,
            mealId: meal.id,
            childId: mealRecipe.id,
          })
          .from(mealRecipePortion)
          .innerJoin(meal, eq(mealRecipePortion.mealId, meal.id))
          .innerJoin(
            mealRecipe,
            and(
              eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
              notDeleted(mealRecipe),
            ),
          )
          .innerJoin(
            sourceMeal,
            and(eq(mealRecipe.mealId, sourceMeal.id), notDeleted(sourceMeal)),
          )
          .innerJoin(
            recipe,
            and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
          )
          .where(
            and(
              inRange,
              notDeleted(mealRecipePortion),
              eq(mealRecipePortion.ledgerPartyId, memberId),
              beyond(KIND_RANK.recipePortion, mealRecipe.id),
            ),
          )
          .orderBy(asc(meal.date), asc(meal.id), asc(mealRecipe.id))
          .limit(take)
      : [],
  ]);
  const keyed = (
    rank: number,
    rows: { date: string; mealId: string; childId: string }[],
  ) => rows.map((row): RangeKey => [row.date, row.mealId, rank, row.childId]);
  return [
    ...keyed(KIND_RANK.food, foods),
    ...keyed(KIND_RANK.recipePortion, portions),
  ]
    .sort(compareKeys)
    .slice(0, take);
}
