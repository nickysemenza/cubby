import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

/**
 * Cheap per-day evidence stamp for one member's Diary.
 *
 * `stamp` changes whenever a row the Diary nutrition read depends on changes:
 * the member's live food entries and recipe portions, their Meals (date and
 * meal type), and the catalog rows those foods read (Product, its unit
 * mappings, Ingredient and the Ingredient it derives from, MealRecipe decision
 * totals and Recipe totals). A deletion removes a part and so changes the
 * stamp; a day whose last food is deleted disappears from the result.
 *
 * `cacheable` is false while a Recipe's stored totals or a MealRecipe's
 * decision totals are being rebuilt; those days are always hydrated live.
 */
export interface DiaryDayStamp {
  stamp: string;
  cacheable: boolean;
}

export async function getDiaryDayStamps(
  db: Database,
  memberId: LedgerPartyId,
  from: string,
  to: string,
): Promise<Map<string, DiaryDayStamp>> {
  const out = new Map<string, DiaryDayStamp>();
  if (from > to) return out;
  const result = await repositoryQueries(db).execute<{
    date: string;
    stamp: string;
    uncacheable: boolean;
  }>(sql`
    SELECT x."date" AS "date",
           md5(string_agg(x.part, ',' ORDER BY x.part)) AS stamp,
           bool_or(x.uncacheable) AS uncacheable
    FROM (
      SELECT m."date"::text AS "date",
             concat_ws(':', 'f', e.id, m."mealType",
               extract(epoch FROM m."updatedAt"),
               extract(epoch FROM e."updatedAt"),
               extract(epoch FROM p."updatedAt"), ${notDeleted("p")},
               (SELECT extract(epoch FROM max(u."updatedAt"))
                  FROM "ProductUnitMappings" u
                 WHERE u."productId" = e."productId"),
               extract(epoch FROM i."updatedAt"), ${notDeleted("i")},
               extract(epoch FROM di."updatedAt")) AS part,
             false AS uncacheable
        FROM "MealFoodEntry" e
        JOIN "Meal" m ON m.id = e."mealId" AND ${notDeleted("m")}
        LEFT JOIN "Product" p ON p.id = e."productId"
        LEFT JOIN "Ingredient" i ON i.id = e."ingredientId"
        LEFT JOIN "Ingredient" di ON di.id = i."derivedFromIngredientId"
       WHERE e."ledgerPartyId" = ${memberId}
         AND ${notDeleted("e")}
         AND m."date" >= ${from}::date AND m."date" <= ${to}::date
      UNION ALL
      SELECT m."date"::text AS "date",
             concat_ws(':', 'r', pr.id, m."mealType",
               extract(epoch FROM m."updatedAt"),
               extract(epoch FROM pr."updatedAt"),
               extract(epoch FROM mr."updatedAt"),
               extract(epoch FROM mr."decisionTotalsComputedAt"),
               ${notDeleted("mr")}, ${notDeleted("sm")},
               extract(epoch FROM r."updatedAt"),
               extract(epoch FROM r."totalsComputedAt"),
               ${notDeleted("r")}) AS part,
             (r."totals" IS NULL OR r."totalsComputedAt" IS NULL OR
              (mr."decisions" IS NOT NULL AND
               (mr."decisionTotals" IS NULL OR
                mr."decisionTotalsComputedAt" IS NULL))) AS uncacheable
        FROM "MealRecipePortion" pr
        JOIN "Meal" m ON m.id = pr."mealId" AND ${notDeleted("m")}
        JOIN "MealRecipe" mr ON mr.id = pr."mealRecipeId"
        JOIN "Meal" sm ON sm.id = mr."mealId"
        JOIN "Recipe" r ON r.id = mr."recipeId"
       WHERE pr."ledgerPartyId" = ${memberId}
         AND ${notDeleted("pr")}
         AND m."date" >= ${from}::date AND m."date" <= ${to}::date
    ) x
    GROUP BY x."date"
  `);
  for (const row of result.rows) {
    out.set(row.date, { stamp: row.stamp, cacheable: !row.uncacheable });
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
       WHERE pr."ledgerPartyId" = ${memberId} AND ${notDeleted("pr")}
      UNION ALL
      SELECT (min(s."start") AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date AS d
        FROM "HealthSample" s
       WHERE s."memberId" = ${memberId}
         AND s."type" = 'HKQuantityTypeIdentifierBodyMass'
         AND s."unit" = 'kg'
         AND s."value" > 0
    ) bounds
  `);
  return result.rows[0]?.earliest ?? null;
}
