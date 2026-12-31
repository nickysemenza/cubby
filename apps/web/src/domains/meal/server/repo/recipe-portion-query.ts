import { and, eq } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import {
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";

/** Join a portion's consuming meal and recipe. Callers filter the portions. */
export function selectRecipePortions<Fields extends SelectedFields>(
  db: Pick<RepositoryQueryClient, "select">,
  fields: Fields,
) {
  // Pin partial selection so Drizzle preserves join methods for generic fields.
  return db
    .select(fields)
    .from<
      typeof mealRecipePortion,
      {
        tableName: (typeof mealRecipePortion)["_"]["name"];
        selection: Fields;
        selectMode: "partial";
      }
    >(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      meal,
      and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, mealRecipe.recipeId), notDeleted(recipe)),
    );
}
