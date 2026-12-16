import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { mealIntakeIntent } from "@cubby/schemas/meal-shared";
import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import { sql } from "drizzle-orm";

import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { mealRecipeAffectingDecisionsSql } from "~/server/db/helpers/meal-recipe-totals";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { productUnitMappings } from "~/server/db/tables/food";
import { storedDerivedPendingSql } from "~/server/generic/derived/repo/read";

/**
 * Cheap per-day evidence stamp for one member's Diary.
 *
 * Include the rows read by Diary, including linked products of an Ingredient
 * or its derived source, and the release used to resolve their USDA links.
 * Recipe portions read stored Recipe and occurrence totals. Pending totals
 * and live decision costing are never cached.
 */
export interface DiaryDayStamp {
  stamp: string;
  cacheable: boolean;
  recipeRefreshPending?: boolean;
}

export async function getDiaryDayStamps(
  db: Database,
  memberId: LedgerPartyId,
  from: string,
  to: string,
  usdaRelease = "",
): Promise<Map<string, DiaryDayStamp>> {
  const out = new Map<string, DiaryDayStamp>();
  if (from > to) return out;
  const result = await repositoryQueries(db).execute<{
    date: string;
    stamp: string;
    uncacheable: boolean;
    recipeRefreshPending: boolean;
  }>(sql`
    WITH foods AS MATERIALIZED (
      SELECT m."date", e.id, m.xmin AS meal_version, m.ctid AS meal_tuple,
             e.xmin AS food_version, e.ctid AS food_tuple,
             e."productId", i.id AS ingredient_id, di.id AS source_id,
             i.xmin AS ingredient_version, i.ctid AS ingredient_tuple,
             di.xmin AS source_version, di.ctid AS source_tuple
      FROM "MealFoodEntry" e
      JOIN "Meal" m ON m.id = e."mealId" AND ${notDeleted("m")}
      LEFT JOIN "Ingredient" i ON i.id = e."ingredientId" AND ${notDeleted("i")}
      LEFT JOIN "Ingredient" di
        ON di.id = i."derivedFromIngredientId" AND ${notDeleted("di")}
      WHERE e."ledgerPartyId" = ${memberId} AND ${notDeleted("e")}
        AND m."date" BETWEEN ${from}::date AND ${to}::date
    ), food_products AS MATERIALIZED (
      SELECT id AS food_id, "productId" AS product_id
      FROM foods WHERE "productId" IS NOT NULL
      UNION
      SELECT f.id, p.id
      FROM foods f
      JOIN "Product" p ON p."ingredientId" IN (f.ingredient_id, f.source_id)
      WHERE ${notDeleted("p")}
    ), product_versions AS MATERIALIZED (
      SELECT p.id, concat_ws(':', p.id, p.xmin, p.ctid,
        (SELECT md5(string_agg(concat_ws(':', u.id, u.xmin, u.ctid), ',' ORDER BY u.id))
         FROM ${productUnitMappings} u
         WHERE u."productId" = p.id AND ${notDeleted("u")}),
        (SELECT md5(string_agg(concat_ws(':', g.id, g.xmin, g.ctid), ',' ORDER BY g.id))
         FROM "EntityExternalId" g
         WHERE g."entityId" = p.id AND ${notDeleted("g")}
           AND (g.source = ${GTIN_SOURCE} OR g.kind = ${GTIN_KIND}))) AS version
      FROM (SELECT DISTINCT product_id FROM food_products) refs
      JOIN "Product" p ON p.id = refs.product_id AND ${notDeleted("p")}
    ), food_catalog AS (
      SELECT fp.food_id, md5(string_agg(p.version, ',' ORDER BY p.id)) AS version
      FROM food_products fp JOIN product_versions p ON p.id = fp.product_id
      GROUP BY fp.food_id
    )
    SELECT x."date"::text AS "date",
           md5(${usdaRelease} || ':' || string_agg(x.part, ',' ORDER BY x.part)) AS stamp,
           bool_or(x.uncacheable) AS uncacheable,
           bool_or(x.pending_recipe) AS "recipeRefreshPending"
    FROM (
      SELECT f."date",
             concat_ws(':', 'f', f.id, f.meal_version, f.meal_tuple,
               f.food_version, f.food_tuple,
               f.ingredient_id, f.ingredient_version, f.ingredient_tuple,
               f.source_id, f.source_version, f.source_tuple, c.version) AS part,
             false AS uncacheable, false AS pending_recipe
      FROM foods f LEFT JOIN food_catalog c ON c.food_id = f.id
      UNION ALL
      SELECT m."date",
             concat_ws(':', 'r', pr.id, m.xmin, m.ctid, pr.xmin, pr.ctid,
               mr.xmin, mr.ctid, r.xmin, r.ctid) AS part,
             (r.totals ->> 'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)} OR r."totalsComputedAt" IS NULL OR
              (${mealRecipeAffectingDecisionsSql(sql`mr.decisions`)} AND
               (mr."decisionTotals" ->> 'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)} OR
                mr."decisionTotalsComputedAt" IS NULL))) AS uncacheable,
             (pr."intakeIntent" IS DISTINCT FROM ${mealIntakeIntent.enum.skipped} AND
               (${storedDerivedPendingSql("recipe", "totals")} OR
                CASE WHEN ${mealRecipeAffectingDecisionsSql(sql`mr.decisions`)}
                  THEN mr."decisionTotals" IS NOT NULL AND mr."decisionTotalsComputedAt" IS NULL
                  ELSE r.totals IS NOT NULL AND r."totalsComputedAt" IS NULL
                END)) AS pending_recipe
        FROM "MealRecipePortion" pr
        JOIN "Meal" m ON m.id = pr."mealId" AND ${notDeleted("m")}
        JOIN "MealRecipe" mr ON mr.id = pr."mealRecipeId" AND ${notDeleted("mr")}
        JOIN "Meal" sm ON sm.id = mr."mealId" AND ${notDeleted("sm")}
        JOIN "Recipe" r ON r.id = mr."recipeId" AND ${notDeleted("r")}
       WHERE pr."ledgerPartyId" = ${memberId}
         AND ${notDeleted("pr")}
         AND m."date" BETWEEN ${from}::date AND ${to}::date
    ) x
    GROUP BY x."date"
  `);
  for (const row of result.rows) {
    out.set(row.date, {
      stamp: row.stamp,
      cacheable: !row.uncacheable,
      recipeRefreshPending: row.recipeRefreshPending,
    });
  }
  return out;
}

/**
 * Earliest household date with this member's Diary food or Health weigh-in.
 * Coaching replays start no later than this anchor so a day's state never
 * depends on which chart range asked for it.
 */
export async function getDiaryAndWeightEvidenceStart(
  db: Database,
  memberId: LedgerPartyId,
): Promise<string | null> {
  const result = await repositoryQueries(db).execute<{
    earliest: string | null;
  }>(sql`
    SELECT min(d)::text AS earliest FROM (
      SELECT min(m."date") AS d
        FROM "MealFoodEntry" e
        JOIN "Meal" m ON m.id = e."mealId" AND ${notDeleted("m")}
       WHERE e."ledgerPartyId" = ${memberId} AND ${notDeleted("e")}
      UNION ALL
      SELECT min(m."date") AS d
        FROM "MealRecipePortion" pr
        JOIN "Meal" m ON m.id = pr."mealId" AND ${notDeleted("m")}
        JOIN "MealRecipe" mr ON mr.id = pr."mealRecipeId" AND ${notDeleted("mr")}
        JOIN "Meal" sm ON sm.id = mr."mealId" AND ${notDeleted("sm")}
        JOIN "Recipe" r ON r.id = mr."recipeId" AND ${notDeleted("r")}
       WHERE pr."ledgerPartyId" = ${memberId} AND ${notDeleted("pr")}
      UNION ALL
      SELECT (min(s."start") AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date AS d
        FROM "HealthReading" s
        JOIN "HealthOrigin" o ON o.id = s."originId" AND o."unit" = 'kg'
       WHERE s."streamId" = (
               SELECT h.id FROM "HealthStream" h
                WHERE h."memberId" = ${memberId}
                  AND h."type" = 'HKQuantityTypeIdentifierBodyMass')
         AND s."value" > 0
    ) bounds
  `);
  return result.rows[0]?.earliest ?? null;
}
