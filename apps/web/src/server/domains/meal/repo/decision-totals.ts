/**
 * Persistence + invalidation for decision-adjusted `MealRecipe.decisionTotals`.
 *
 * A planned recipe whose `decisions` change cost or nutrition (substitutions,
 * exclusions, option picks, product picks, amount overrides, retained fractions) stores its
 * own unscaled totals so meal reads, list filters and data-quality checks never
 * run the costing engine per read. `decisionTotals` is non-null only while the
 * decisions affect totals and a calculation succeeds.
 *
 * The derived catch-up drains rows with decisions and a missing timestamp
 * or an outdated calculation version. Rows go stale when their decisions
 * change, when their recipe's totals change, and when a substitute ingredient
 * or product named in their decisions changes.
 */
import type { RecipeId } from "@cubby/schemas/identifiers";
import {
  NUTRITION_TOTALS_CALCULATION_VERSION,
  toStoredTotals,
} from "@cubby/schemas/nutrition";
import type {
  RecipeDecisions,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { sql } from "drizzle-orm";

import { hasNutritionAffectingDecisions } from "~/lib/recipe-decisions";
import type { Database } from "~/server/db/database";
import { mealRecipeAffectingDecisionsSql } from "~/server/db/helpers/meal-recipe-totals";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import { recordChange } from "~/server/generic/changes/repo/change";

type Db = RepositoryQueryInput;

// A previously failed calculation could have been stamped with a null result.
const decisionTotalsAreStale = sql`(
  mr."decisionTotalsComputedAt" IS NULL OR CASE
    WHEN mr."decisionTotals" IS NULL THEN ${mealRecipeAffectingDecisionsSql(sql`mr.decisions`)}
    ELSE mr."decisionTotals" ->> 'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)}
  END
)`;

/**
 * Registry key of the catch-up sink that recomputes stale decision totals
 * (`workflows/derived-computes.ts`). It has no entity declaration: the
 * catch-up drain enumerates its stale rows directly.
 */
export const MEAL_RECIPE_DECISION_TOTALS_COMPUTE = "meal.recipeDecisionTotals";

/**
 * The stored decision-totals columns a `MealRecipe` write sets alongside new
 * `decisions`. Affecting decisions leave the row stale for the drain; decisions
 * that cannot change totals are stamped fresh with no totals, so they never
 * occupy the stale queue.
 */
export const decisionTotalsColumnsFor = (
  decisions: RecipeDecisions | null | undefined,
): { decisionTotals: null; decisionTotalsComputedAt: Date | null } => ({
  decisionTotals: null,
  decisionTotalsComputedAt:
    decisions && !hasNutritionAffectingDecisions(decisions) ? new Date() : null,
});

/** True when a write of these decisions owes a derived catch-up. */
export const decisionTotalsNeedDrain = (
  decisions: RecipeDecisions | null | undefined,
): boolean => hasNutritionAffectingDecisions(decisions);

/**
 * Match explicit product picks by shortcode even if the write removed the
 * ingredient link. Also match substitute ingredients and changes to their products.
 */
export const markMealRecipeDecisionTotalsStaleForWrite = async (
  db: Db,
  write: {
    table: string;
    ids: readonly string[];
    previous?: Readonly<Record<string, readonly string[]>>;
  },
  broad = false,
): Promise<number> => {
  const previousIngredientIds =
    write.table === "Product" ? (write.previous?.ingredientId ?? []) : [];
  const previousProductIds =
    write.table === "ProductUnitMapping"
      ? (write.previous?.productId ?? [])
      : [];
  if (
    !broad &&
    write.ids.length === 0 &&
    previousIngredientIds.length === 0 &&
    previousProductIds.length === 0
  )
    return 0;
  const baseIngredientIds =
    write.table === "Ingredient"
      ? sql`SELECT id FROM "Ingredient" WHERE id = ANY(${uuidArrayParam(write.ids)})`
      : write.table === "Product"
        ? sql`SELECT p."ingredientId" AS id FROM "Product" p
            WHERE p.id = ANY(${uuidArrayParam(write.ids)})
              AND p."ingredientId" IS NOT NULL
            UNION
            SELECT unnest(${uuidArrayParam(previousIngredientIds)}) AS id`
        : write.table === "ProductUnitMapping"
          ? previousProductIds.length > 0
            ? sql`SELECT p."ingredientId" AS id FROM "ProductUnitMapping" m
                JOIN "Product" p ON p.id = m."productId"
                WHERE m.id = ANY(${uuidArrayParam(write.ids)})
                  AND p."ingredientId" IS NOT NULL
                UNION
                SELECT p."ingredientId" AS id FROM "Product" p
                WHERE p.id = ANY(${uuidArrayParam(previousProductIds)})
                  AND p."ingredientId" IS NOT NULL`
            : sql`SELECT p."ingredientId" AS id FROM "ProductUnitMapping" m
                JOIN "Product" p ON p.id = m."productId"
                WHERE m.id = ANY(${uuidArrayParam(write.ids)})
                  AND p."ingredientId" IS NOT NULL`
          : null;
  if (!baseIngredientIds) return 0;
  const pickedProductCodes =
    write.table === "Product"
      ? sql`SELECT lower(p.shortcode) AS code FROM "Product" p
            WHERE p.id = ANY(${uuidArrayParam(write.ids)})`
      : write.table === "ProductUnitMapping"
        ? sql`SELECT lower(p.shortcode) AS code FROM "Product" p
              WHERE p.id = ANY(${uuidArrayParam(previousProductIds)})
                 OR p.id IN (SELECT m."productId" FROM "ProductUnitMapping" m
                             WHERE m.id = ANY(${uuidArrayParam(write.ids)}))`
        : sql`SELECT NULL::text AS code WHERE false`;
  const result = await getDb(db).execute<{ id: string }>(sql`
    WITH base AS MATERIALIZED (${baseIngredientIds}),
      codes AS MATERIALIZED (
        SELECT lower(i.shortcode) AS code FROM "Ingredient" i
        JOIN base ON base.id = i.id
        UNION
        SELECT lower(d.shortcode) AS code FROM "Ingredient" d
        JOIN base ON base.id = d."derivedFromIngredientId"
      ), picked_products AS MATERIALIZED (${pickedProductCodes})
    UPDATE "MealRecipe" mr
    SET "decisionTotalsComputedAt" = NULL
    -- Touch pending rows too. A second invalidation must supersede in-flight work.
    WHERE mr.decisions IS NOT NULL
      AND ${notDeleted("mr")}
      AND EXISTS (
        SELECT 1 FROM jsonb_each(mr.decisions) d
        WHERE ${
          broad
            ? sql`d.value ?| ARRAY['substituteIngredientId', 'productId']`
            : sql`lower(d.value ->> 'substituteIngredientId') IN (SELECT code FROM codes)
                 OR lower(d.value ->> 'productId') IN (SELECT code FROM picked_products)`
        }
      )
    RETURNING mr.id`);
  return result.rows.length;
};

/** Live stale occurrences after `afterId`, in id order. */
export const enumerateStaleMealRecipeDecisionTotals = async (
  db: Db,
  afterId: string | null,
  limit: number,
): Promise<string[]> => {
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT mr.id::text AS id
    FROM "MealRecipe" mr
    JOIN "Recipe" r ON r.id = mr."recipeId"
    WHERE mr.decisions IS NOT NULL
      AND ${decisionTotalsAreStale}
      AND ${notDeleted("mr")}
      AND ${notDeleted("r")}
      ${afterId ? sql`AND mr.id > ${afterId}::uuid` : sql``}
    ORDER BY mr.id
    LIMIT ${limit}`);
  return rows.map((row) => row.id);
};

/**
 * One computed occurrence, carrying the inputs it was computed from so
 * publication can refuse a result an edit or recipe refresh overtook.
 */
export type PreparedMealRecipeDecisionTotals = {
  id: string;
  decisions: RecipeDecisions | null;
  /** `Recipe.totalsPublishedAt` as Postgres text, so the guard compares at full precision. */
  rowVersion: string;
  recipeTotalsPublishedAt: string | null;
  totals: StoredRecipeTotals | null;
};

/** Compute decision-adjusted totals for stale occurrences in one engine call. */
export const prepareMealRecipeDecisionTotals = async (
  db: Db,
  costing: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
  ids: readonly string[],
): Promise<PreparedMealRecipeDecisionTotals[]> => {
  if (ids.length === 0) return [];
  const { rows } = await getDb(db).execute<{
    id: string;
    recipeId: RecipeId;
    decisions: RecipeDecisions | null;
    rowVersion: string;
    recipeTotalsPublishedAt: string | null;
  }>(sql`
    SELECT mr.id::text AS id, mr."recipeId" AS "recipeId", mr.decisions,
      -- Compare only across this prepare/publish pair. ctid also changes on
      -- repeated updates in one transaction. Neither value is stored.
      mr.xmin::text || '/' || mr.ctid::text AS "rowVersion",
      r."totalsPublishedAt"::text AS "recipeTotalsPublishedAt"
    FROM "MealRecipe" mr
    JOIN "Recipe" r ON r.id = mr."recipeId"
    WHERE mr.id = ANY(${uuidArrayParam(ids)})
      AND mr.decisions IS NOT NULL
      AND ${decisionTotalsAreStale}
      AND ${notDeleted("mr")}
      AND ${notDeleted("r")}`);
  const affecting = rows.filter((row) =>
    hasNutritionAffectingDecisions(row.decisions),
  );
  const computed = affecting.length
    ? await costing.computeTotalsWithDecisions(
        affecting.map((row) => ({
          recipeId: row.recipeId,
          // SAFETY: filtered by hasNutritionAffectingDecisions, which is false for null.
          decisions: row.decisions!,
        })),
      )
    : new Map();
  const totalsById = new Map(
    affecting.map((row, index) => [row.id, computed.get(index) ?? null]),
  );
  return rows.flatMap((row) => {
    const totals = totalsById.get(row.id) ?? null;
    // An absent engine result leaves the row eligible for a future catch-up.
    // The current catch-up still advances past this ID.
    if (totals == null && hasNutritionAffectingDecisions(row.decisions))
      return [];
    return [{ ...row, totals }];
  });
};

/**
 * Publish prepared decision totals without touching `MealRecipe.updatedAt`.
 * A row is stamped only while it is still stale with the same decisions and
 * its recipe's totals were not republished since preparation; an overtaken
 * row stays stale for the next drain.
 */
export const commitMealRecipeDecisionTotals = async (
  db: Database,
  prepared: readonly PreparedMealRecipeDecisionTotals[],
): Promise<number> => {
  if (prepared.length === 0) return 0;
  const values = sql.join(
    prepared.map(
      (entry) =>
        sql`(${entry.id}::uuid, ${JSON.stringify(entry.decisions)}::jsonb, ${
          entry.totals ? JSON.stringify(toStoredTotals(entry.totals)) : null
        }::jsonb, ${entry.recipeTotalsPublishedAt}::text, ${entry.rowVersion}::text)`,
    ),
    sql`, `,
  );
  const result = await getDb(db).execute<{ id: string }>(sql`
    WITH input(id, decisions, totals, "recipeTotalsPublishedAt", "rowVersion") AS (VALUES ${values})
    UPDATE "MealRecipe" mr
    SET "decisionTotals" = input.totals,
      "decisionTotalsComputedAt" = now() AT TIME ZONE 'UTC'
    FROM input, "Recipe" r
    WHERE mr.id = input.id
      AND r.id = mr."recipeId"
      AND ${decisionTotalsAreStale}
      AND ${notDeleted("mr")}
      AND ${notDeleted("r")}
      AND (mr.xmin::text || '/' || mr.ctid::text) = input."rowVersion"
      AND mr.decisions IS NOT DISTINCT FROM input.decisions
      AND r."totalsPublishedAt"::text IS NOT DISTINCT FROM input."recipeTotalsPublishedAt"
    RETURNING mr.id`);
  const ids = result.rows.map((row) => row.id);
  if (ids.length > 0)
    await recordChange(db, { kind: "projection", categories: ["meal"] });
  return ids.length;
};
