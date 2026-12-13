import { and, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { meal } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const costStatus = z.enum(["partial", "unavailable"]);
const partialCost = sqlEnumConstant(costStatus, costStatus.enum.partial);
const unavailableCost = sqlEnumConstant(
  costStatus,
  costStatus.enum.unavailable,
);

const MEAL_QUALITY_RULES_VERSION = 2;

type MealQualityRecord = Awaited<
  ReturnType<typeof loadMealQualityRecords>
>[number];
const observed = qualityCheck.observed<MealQualityRecord>;
const when = qualityCheck.when<MealQualityRecord>;
const mealColumn = (column: string) => sql`"Meal".${sql.identifier(column)}`;

export const mealChecks = defineStoredEntityChecks({
  entity: "meal",
  table: meal,
  rulesVersion: MEAL_QUALITY_RULES_VERSION,
  load: loadMealQualityRecords,
  checks: {
    meal_display_image: when(
      (record) => record.mealKind === "cooked",
      qualityCheck.hasImage,
    ),
    meal_recipe_cost_incomplete: observed(
      (record) => !record.hasIncompleteRecipeCost,
    ),
    meal_contents: when(
      (record) => record.mealKind === "cooked",
      observed((record) => record.hasRecipe || record.hasFoodEntry),
    ),
  },
});

async function loadMealQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: meal.id,
      shortcode: meal.shortcode,
      mealKind: meal.mealKind,
      hasRecipe: sql<boolean>`EXISTS (
        SELECT 1 FROM "MealRecipe" dq_meal_recipe
        JOIN "Recipe" dq_meal_live_recipe
          ON dq_meal_live_recipe."id" = dq_meal_recipe."recipeId"
          AND ${notDeleted("dq_meal_live_recipe")}
        WHERE dq_meal_recipe."mealId" = ${mealColumn("id")}
          AND ${notDeleted("dq_meal_recipe")}
      )`,
      hasFoodEntry: sql<boolean>`EXISTS (
        SELECT 1 FROM "MealFoodEntry" dq_meal_food
        WHERE dq_meal_food."mealId" = ${mealColumn("id")}
          AND ${notDeleted("dq_meal_food")}
      )`,
      hasIncompleteRecipeCost: sql<boolean>`EXISTS (
        SELECT 1 FROM "MealRecipe" dq_meal_cost
        JOIN "Recipe" dq_recipe_cost
          ON dq_recipe_cost."id" = dq_meal_cost."recipeId"
        WHERE dq_meal_cost."mealId" = ${mealColumn("id")}
          AND ${notDeleted("dq_meal_cost")}
          AND ${notDeleted("dq_recipe_cost")}
          AND (
            -- Decision-adjusted totals (stored only while decisions affect
            -- cost) replace the recipe's own for this occurrence.
            COALESCE(dq_meal_cost."decisionTotals", dq_recipe_cost."totals") -> 'cost' ->> 'status' = ${partialCost}
            OR (
              COALESCE(dq_meal_cost."decisionTotals", dq_recipe_cost."totals") -> 'cost' ->> 'status' = ${unavailableCost}
              AND COALESCE((COALESCE(dq_meal_cost."decisionTotals", dq_recipe_cost."totals") #>> '{cost,coverage,total}')::int, 0) > 0
            )
          )
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "meal",
        mealColumn("id"),
      )}`,
    })
    .from(meal)
    .where(
      and(notDeleted(meal), sql`${meal.id} = ANY(${uuidArrayParam(ids)})`),
    );
}
