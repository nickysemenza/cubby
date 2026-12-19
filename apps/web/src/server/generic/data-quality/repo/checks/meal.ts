import { and, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { effectiveMealRecipeCostSql } from "~/server/db/helpers/meal-recipe-totals";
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
const mealRecipeCost = effectiveMealRecipeCostSql(
  "dq_meal_cost",
  "dq_recipe_cost",
);

const MEAL_QUALITY_RULES_VERSION = 3;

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
    meal_food_nutrition_conflict: when(
      (record) => record.hasManualNutrition,
      observed((record) => !record.hasNutritionConflict),
    ),
    meal_food_calories_missing: when(
      (record) => record.hasManualNutrition,
      observed((record) => !record.hasMissingCalories),
    ),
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

const mealNutritionFoodSchema = z.array(
  z.object({
    amount: z.number().nullable(),
    unit: z.string().nullable(),
    nutrients: z
      .object({
        kcal: z.number().nullable().optional(),
        protein: z.number().nullable().optional(),
        fat: z.number().nullable().optional(),
        fiber: z.number().nullable().optional(),
        carbs: z.number().nullable().optional(),
        sodium: z.number().nullable().optional(),
      })
      .nullable(),
    intent: z.string().nullable(),
  }),
);

async function loadMealQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  // Only manual entries carry portion totals. No conversion or energy
  // inference is valid for missing nutrients, servings or liquid volumes.
  const records = await unwrapDb(db)
    .select({
      id: meal.id,
      shortcode: meal.shortcode,
      mealKind: meal.mealKind,
      nutritionFoods: sql<unknown>`COALESCE((
        SELECT json_agg(json_build_object(
          'amount', dq_mfe."amountValue",
          'unit', dq_mfe."amountUnit",
          'nutrients', dq_mfe."nutrients",
          'intent', dq_mfe."intakeIntent"
        ))
        FROM "MealFoodEntry" dq_mfe
        WHERE dq_mfe."mealId" = ${mealColumn("id")}
          AND ${notDeleted("dq_mfe")}
          AND dq_mfe."nutrients" IS NOT NULL
      ), '[]'::json)`,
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
            ${mealRecipeCost} ->> 'status' = ${partialCost}
            OR (
              ${mealRecipeCost} ->> 'status' = ${unavailableCost}
              AND COALESCE((${mealRecipeCost} #>> '{coverage,total}')::int, 0) > 0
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
  return records.map(({ nutritionFoods, ...record }) => {
    let hasManualNutrition = false;
    let hasNutritionConflict = false;
    let hasMissingCalories = false;
    for (const {
      amount,
      unit,
      nutrients,
      intent,
    } of mealNutritionFoodSchema.parse(nutritionFoods)) {
      if (!nutrients || intent === "skipped") continue;
      hasManualNutrition = true;
      const { kcal, protein, fat, fiber, carbs, sodium } = nutrients;
      if (kcal == null) hasMissingCalories = true;
      if (
        (unit === "g" &&
          amount != null &&
          sodium != null &&
          sodium > amount * 1000) ||
        (fiber != null && carbs != null && fiber > carbs + 1) ||
        (kcal === 0 && ((fat ?? 0) >= 1 || (protein ?? 0) >= 2))
      )
        hasNutritionConflict = true;
    }
    return {
      ...record,
      hasManualNutrition,
      hasNutritionConflict,
      hasMissingCalories,
    };
  });
}
