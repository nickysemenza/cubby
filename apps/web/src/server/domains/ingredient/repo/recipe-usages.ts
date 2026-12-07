import type { IngredientId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { recipeSourceRelations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import { recipeSectionIngredient } from "~/server/db/schema";
import { computeRecipeUsages } from "~/server/domains/recipe/repo/helpers";

export const getRecipeUsagesForIngredient = async (
  db: Database,
  ingredientId: IngredientId,
) => {
  const rows = await getRelationalDb(db).query.recipeSectionIngredient.findMany(
    {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(recipeSectionIngredient.ingredientId, ingredientId),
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
  return computeRecipeUsages(rows);
};
