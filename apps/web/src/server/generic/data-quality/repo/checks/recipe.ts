import { and, sql } from "drizzle-orm";

import { resolveRecipeServingValue } from "~/lib/recipe-servings";
import type { Database, DrizzleTransaction } from "~/server/db";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { recipe } from "~/server/db/retained-tables";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { atMost, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const RECIPE_QUALITY_RULES_VERSION = 4;

const recipeColumn = (column: string) =>
  sql`"Recipe".${sql.identifier(column)}`;

export const recipeChecks = defineStoredEntityChecks({
  entity: "recipe",
  table: recipe,
  rulesVersion: RECIPE_QUALITY_RULES_VERSION,
  load: loadRecipeQualityRecords,
  facts: {
    sourceUrl: "source URL",
    costCoverageTotal: "costable ingredient count",
  },
  checks: {
    recipe_display_image: { pass: { hasDisplayImage: true } },
    recipe_ingredients: {
      when: { cookbookId: null },
      pass: { hasIngredientLines: true },
    },
    recipe_instructions: {
      when: { cookbookId: null, sourceType: not("Book") },
      pass: { hasInstructions: true },
    },
    recipe_source: {
      when: { cookbookId: null },
      pass: {
        sourceType: present,
        any: [
          { sourceType: not("Other") },
          { sourceUrl: present },
          { sourceLabel: present },
        ],
      },
    },
    recipe_servings: {
      when: { cookbookId: null },
      pass: {
        custom: {
          label: "servings or yield gives a serving count",
          test: (r) =>
            (resolveRecipeServingValue({
              servings: r.servings,
              yield: r.yield,
            }) ?? 0) > 0,
        },
      },
    },
    recipe_cost_complete: {
      when: { cookbookId: null, hasIngredientLines: true, costStatus: present },
      pass: {
        costStatus: not("partial"),
        any: [
          { costStatus: not("unavailable") },
          { costCoverageTotal: atMost(0) },
        ],
      },
    },
  },
});

async function loadRecipeQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: recipe.id,
      shortcode: recipe.shortcode,
      cookbookId: recipe.cookbookId,
      sourceType: recipe.sourceType,
      sourceUrl: recipe.sourceUrl,
      sourceLabel: recipe.sourceLabel,
      servings: recipe.servings,
      yield: recipe.yield,
      costStatus: sql<string | null>`${recipe.totals} -> 'cost' ->> 'status'`,
      costCoverageTotal: sql<number>`COALESCE((${recipe.totals} #>> '{cost,coverage,total}')::int, 0)`,
      hasIngredientLines: sql<boolean>`EXISTS (
        SELECT 1 FROM "RecipeSection" dq_recipe_section
        JOIN "RecipeSectionIngredient" dq_recipe_line
          ON dq_recipe_line."recipeSectionId" = dq_recipe_section."id"
          AND ${notDeleted("dq_recipe_line")}
        LEFT JOIN "Ingredient" dq_recipe_ingredient
          ON dq_recipe_ingredient."id" = dq_recipe_line."ingredientId"
          AND ${notDeleted("dq_recipe_ingredient")}
        LEFT JOIN "Recipe" dq_recipe_sub_recipe
          ON dq_recipe_sub_recipe."id" = dq_recipe_line."subRecipeId"
          AND ${notDeleted("dq_recipe_sub_recipe")}
        WHERE dq_recipe_section."recipeId" = ${recipeColumn("id")}
          AND ${notDeleted("dq_recipe_section")}
          AND (dq_recipe_ingredient."id" IS NOT NULL OR dq_recipe_sub_recipe."id" IS NOT NULL)
      )`,
      hasInstructions: sql<boolean>`EXISTS (
        SELECT 1 FROM "RecipeSection" dq_recipe_instructions
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(dq_recipe_instructions."instructions") = 'array'
            THEN dq_recipe_instructions."instructions" ELSE '[]'::jsonb END
        ) dq_recipe_step(step)
        WHERE dq_recipe_instructions."recipeId" = ${recipeColumn("id")}
          AND ${notDeleted("dq_recipe_instructions")}
          AND ${hasTextSql(sql`COALESCE(
            CASE WHEN jsonb_typeof(dq_recipe_step.step) = 'string'
              THEN dq_recipe_step.step #>> '{}' END,
            dq_recipe_step.step ->> 'text',
            ''
          )`)}
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "recipe",
        recipeColumn("id"),
      )}`,
    })
    .from(recipe)
    .where(
      and(notDeleted(recipe), sql`${recipe.id} = ANY(${uuidArrayParam(ids)})`),
    );
}
