import { parseEntityId, type IngredientId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, isNotNull, or, lte, max } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { groupBy } from "es-toolkit";

import { computeRecipeUsages } from "~/domains/recipe/server/repo/helpers";
import { householdLocalDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { recipeSourceRelations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import {
  recipeSectionIngredient,
  mealRecipe,
  meal,
  mealRecipePortion,
} from "~/server/db/schema";

export const loadIngredientRecipeUsages = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) => {
  const rows = await getRelationalDb(db).query.recipeSectionIngredient.findMany(
    {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              inArray(
                recipeSectionIngredient.ingredientId,
                ids.map((id) => parseEntityId("ingredient", id)),
              ),
              notDeleted(recipeSectionIngredient),
            ),
          ),
      },
      with: {
        recipeSection: {
          with: { recipe: { with: recipeSourceRelations } },
        },
      },
    },
  );
  // A planned occurrence can be in the past. Require measured yield or
  // confirmed consumption, excluding leftovers and inferred portions.
  const recipeIds = [
    ...new Set(rows.map((row) => row.recipeSection.recipe.id)),
  ];
  const cooks = recipeIds.length
    ? await unwrapDb(db)
        .select({
          id: mealRecipe.recipeId,
          date: max(meal.date),
        })
        .from(mealRecipe)
        .innerJoin(meal, eq(meal.id, mealRecipe.mealId))
        .leftJoin(
          mealRecipePortion,
          and(
            eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
            eq(mealRecipePortion.mealId, meal.id),
            notDeleted(mealRecipePortion),
          ),
        )
        .where(
          and(
            inArray(mealRecipe.recipeId, recipeIds),
            notDeleted(mealRecipe),
            notDeleted(meal),
            eq(meal.mealKind, "cooked"),
            lte(meal.date, householdLocalDate()),
            or(
              isNotNull(mealRecipe.actualYieldGrams),
              eq(mealRecipePortion.intakeIntent, "logged"),
              and(
                isNull(mealRecipePortion.intakeIntent),
                isNotNull(mealRecipePortion.confirmedAt),
              ),
            ),
          ),
        )
        .groupBy(mealRecipe.recipeId)
    : [];
  const dates = new Map(cooks.map((cook) => [cook.id, cook.date]));
  const groups = groupBy(rows, (row): string => row.ingredientId ?? "");
  const byLine = new Map(
    rows.map((row) => [String(row.id), dates.get(row.recipeSection.recipe.id)]),
  );
  return new Map(
    ids.map((id) => [
      id,
      computeRecipeUsages(groups[id] ?? []).recipeUsages.map((usage) => ({
        ...usage,
        lastCookedAt: byLine.get(usage.id) ?? null,
      })),
    ]),
  );
};

export async function getRecipeUsagesForIngredient(
  db: Database,
  ingredientId: IngredientId,
) {
  return {
    recipeUsages:
      (await loadIngredientRecipeUsages(db, [ingredientId])).get(
        ingredientId,
      ) ?? [],
  };
}
