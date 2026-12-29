import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { scaleEstimate } from "~/lib/nutrition-estimates";
import { formatEstimate } from "~/lib/nutrition-format";
import { recipeYieldGramRange } from "~/lib/preparation-yield";
import { resolveRecipeServingBounds } from "~/lib/recipe-servings";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe as searchTablerecipe } from "~/server/db/schema";
import {
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { buildRecipeEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchFactLoader,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { wasmServerFormat } from "~/server/wasm";

const subRecipe = alias(recipe, "subRecipe");

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: recipe.id,
      name: recipe.name,
      tags: recipe.tags,
      notes: recipe.notes,
      ingredientNames: sql<
        string[]
      >`array_remove(array_agg(DISTINCT COALESCE(${ingredient.name}, ${subRecipe.name})), NULL)`.as(
        "ingredientNames",
      ),
    })
    .from(recipe)
    .leftJoin(
      recipeSection,
      and(eq(recipeSection.recipeId, recipe.id), notDeleted(recipeSection)),
    )
    .leftJoin(
      recipeSectionIngredient,
      and(
        eq(recipeSectionIngredient.recipeSectionId, recipeSection.id),
        notDeleted(recipeSectionIngredient),
      ),
    )
    .leftJoin(
      ingredient,
      eq(ingredient.id, recipeSectionIngredient.ingredientId),
    )
    .leftJoin(subRecipe, eq(subRecipe.id, recipeSectionIngredient.subRecipeId))
    .where(
      and(
        notDeleted(recipe),
        options.ids?.length
          ? inArray(
              recipe.id,
              options.ids.map((id) => parseEntityId("recipe", id)),
            )
          : undefined,
      ),
    )
    .groupBy(recipe.id);
  const rows =
    options.limit == null ? await query : await query.limit(options.limit);

  return rows.map((row) => ({
    entityKind: "recipe",
    entityId: row.id,
    embeddingText: buildRecipeEmbeddingText(row),
  }));
}

/**
 * Batch weight and calories per serving; the serving count is a field fact.
 * Reads the last stored totals even while they recompute: a refreshed
 * timestamp alone never rewrites a search document, so leaving stale totals
 * out would drop the fact for good.
 */
const loadRecipeFacts: SearchFactLoader = async (db, refs) => {
  const rows = await getDb(db)
    .select({
      id: recipe.id,
      servings: recipe.servings,
      yield: recipe.yield,
      totals: recipe.totals,
    })
    .from(recipe)
    .where(
      and(
        notDeleted(recipe),
        inArray(
          recipe.id,
          refs.map(({ entityId }) => parseEntityId("recipe", entityId)),
        ),
      ),
    );
  return new Map(
    rows.map((row) => {
      const grams = recipeYieldGramRange(row.yield);
      const servings = resolveRecipeServingBounds(row);
      const kcal = row.totals?.nutrition.kcal;
      const energy =
        kcal && servings
          ? scaleEstimate(
              kcal,
              1 / (servings.upper ?? servings.lower),
              servings.upper == null ? undefined : 1 / servings.lower,
            )
          : kcal;
      const facts: string[] = [];
      if (grams) {
        const low = wasmServerFormat.format_number(Math.round(grams.lower));
        const high =
          grams.upper == null
            ? null
            : wasmServerFormat.format_number(Math.round(grams.upper));
        facts.push(
          `${high == null ? low : low === high ? "≈" + low : low + "–" + high} g batch`,
        );
      }
      if (energy?.status === "complete" || energy?.status === "partial")
        facts.push(
          formatEstimate(
            energy,
            "kcal",
            servings ? "kcal/serving" : "kcal/batch",
          ),
        );
      return [row.id, facts];
    }),
  );
};

export const recipeSearch = {
  facts: loadRecipeFacts,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.recipe}, r."id"::text, r."shortcode", r."name", NULL, NULL, ARRAY[]::text[], ARRAY[]::text[]
      FROM "Recipe" r WHERE ${notDeleted(alias(searchTablerecipe, "r"))} AND ${entitySchema.enum.recipe} IN (${types}) AND ${requested?.match({ entity: "recipe", id: sql`r."id"` }) ?? sql`TRUE`} AND ${bounded(sql`r."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
