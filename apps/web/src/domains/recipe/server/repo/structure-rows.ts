import type { RecipeId } from "@cubby/schemas/identifiers";
import { and, asc, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";

/**
 * Loads live recipe sections, lines, and alternative options in the canonical
 * `(sortOrder, createdAt, id)` order shared by recipe costing and Undo snapshots.
 */
export async function loadOrderedRecipeStructureRows(
  db: Database | DrizzleTransaction,
  recipeIds: readonly RecipeId[],
) {
  if (recipeIds.length === 0) {
    return { sections: [], lines: [], options: [] };
  }
  const client = unwrapDb(db);
  const sections = await client
    .select()
    .from(recipeSection)
    .where(
      and(
        inArray(recipeSection.recipeId, [...recipeIds]),
        notDeleted(recipeSection),
      ),
    )
    .orderBy(
      asc(recipeSection.sortOrder),
      asc(recipeSection.createdAt),
      asc(recipeSection.id),
    );

  const sectionIds = sections.map((section) => section.id);
  const lines =
    sectionIds.length > 0
      ? await client
          .select()
          .from(recipeSectionIngredient)
          .where(
            and(
              inArray(recipeSectionIngredient.recipeSectionId, sectionIds),
              notDeleted(recipeSectionIngredient),
            ),
          )
          .orderBy(
            asc(recipeSectionIngredient.sortOrder),
            asc(recipeSectionIngredient.createdAt),
            asc(recipeSectionIngredient.id),
          )
      : [];

  const lineIds = lines.map((line) => line.id);
  const options =
    lineIds.length > 0
      ? await client
          .select()
          .from(recipeSectionIngredientOption)
          .where(
            and(
              inArray(
                recipeSectionIngredientOption.recipeSectionIngredientId,
                lineIds,
              ),
              notDeleted(recipeSectionIngredientOption),
            ),
          )
          .orderBy(
            asc(recipeSectionIngredientOption.sortOrder),
            asc(recipeSectionIngredientOption.createdAt),
            asc(recipeSectionIngredientOption.id),
          )
      : [];

  return { sections, lines, options };
}
