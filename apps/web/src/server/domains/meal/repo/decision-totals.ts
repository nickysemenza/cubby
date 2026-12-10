/**
 * Persistence + invalidation for decision-adjusted `MealRecipe.decisionTotals`.
 *
 * A planned recipe whose `decisions` change cost or nutrition (substitutions,
 * exclusions, option picks, amount overrides, retained fractions) stores its
 * own unscaled totals so meal reads, list filters and data-quality checks never
 * run the costing engine per read. `decisionTotals` is non-null only while the
 * decisions affect totals; readers fall back to `Recipe.totals` otherwise.
 *
 * Staleness mirrors `Recipe.totals`: `decisionTotalsComputedAt IS NULL` with
 * `decisions` set marks a row for the derived catch-up drain
 * (`MealRecipe_decisionTotals_stale_idx`). Rows go stale when their decisions
 * change, when their recipe's totals change, and when a substitute ingredient
 * named in their decisions (or one of its Products) changes.
 */
import type { RecipeId } from "@cubby/schemas/identifiers";
import type {
  RecipeDecisions,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { sql } from "drizzle-orm";

import { hasNutritionAffectingDecisions } from "~/lib/recipe-decisions";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import { recordChange } from "~/server/generic/changes/repo/change";
import { requestDerivedForWrite } from "~/server/generic/derived/repo/rebuild";

type Db = RepositoryQueryInput;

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
 * Mark stored decision totals stale where a decision substitutes one of these
 * ingredients — directly, or through a written Product of that ingredient.
 * Decisions store ingredient shortcodes, so the match resolves the written ids
 * to shortcodes first. Returns how many rows went stale.
 */
export const markMealRecipeDecisionTotalsStaleForWrite = async (
  db: Db,
  write: {
    table: string;
    ids: readonly string[];
    previous?: Readonly<Record<string, readonly string[]>>;
  },
): Promise<number> => {
  const previousProductIds =
    write.table === "ProductUnitMapping"
      ? (write.previous?.productId ?? [])
      : [];
  if (write.ids.length === 0 && previousProductIds.length === 0) return 0;
  const baseIngredientIds =
    write.table === "Ingredient"
      ? sql`SELECT id FROM "Ingredient" WHERE id = ANY(${uuidArrayParam(write.ids)})`
      : write.table === "Product"
        ? sql`SELECT p."ingredientId" AS id FROM "Product" p
            WHERE p.id = ANY(${uuidArrayParam(write.ids)})
              AND p."ingredientId" IS NOT NULL`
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
  const result = await getDb(db).execute<{ id: string }>(sql`
    WITH base AS MATERIALIZED (${baseIngredientIds}),
      codes AS MATERIALIZED (
        SELECT lower(i.shortcode) AS code FROM "Ingredient" i
        JOIN base ON base.id = i.id
        UNION
        SELECT lower(d.shortcode) AS code FROM "Ingredient" d
        JOIN base ON base.id = d."derivedFromIngredientId"
      )
    UPDATE "MealRecipe" mr
    SET "decisionTotalsComputedAt" = NULL
    WHERE mr."decisionTotals" IS NOT NULL
      AND mr."decisionTotalsComputedAt" IS NOT NULL
      AND ${notDeleted("mr")}
      AND EXISTS (
        SELECT 1 FROM jsonb_each(mr.decisions) d
        JOIN codes ON codes.code = lower(d.value ->> 'substituteIngredientId')
      )
    RETURNING mr.id`);
  return result.rows.length;
};

/** Live stale occurrences after `afterId`, in id order, via the partial index. */
export const enumerateStaleMealRecipeDecisionTotals = async (
  db: Db,
  afterId: string | null,
  limit: number,
): Promise<string[]> => {
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT mr.id::text AS id
    FROM "MealRecipe" mr
    WHERE mr.decisions IS NOT NULL
      AND mr."decisionTotalsComputedAt" IS NULL
      AND ${notDeleted("mr")}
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
    recipeTotalsPublishedAt: string | null;
  }>(sql`
    SELECT mr.id::text AS id, mr."recipeId" AS "recipeId", mr.decisions,
      r."totalsPublishedAt"::text AS "recipeTotalsPublishedAt"
    FROM "MealRecipe" mr
    JOIN "Recipe" r ON r.id = mr."recipeId"
    WHERE mr.id = ANY(${uuidArrayParam(ids)})
      AND mr.decisions IS NOT NULL
      AND mr."decisionTotalsComputedAt" IS NULL
      AND ${notDeleted("mr")}`);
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
  return rows.map((row) => ({
    id: row.id,
    decisions: row.decisions,
    recipeTotalsPublishedAt: row.recipeTotalsPublishedAt,
    totals: totalsById.get(row.id) ?? null,
  }));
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
          entry.totals ? JSON.stringify(entry.totals) : null
        }::jsonb, ${entry.recipeTotalsPublishedAt}::text)`,
    ),
    sql`, `,
  );
  const result = await getDb(db).execute<{ id: string }>(sql`
    WITH input(id, decisions, totals, "recipeTotalsPublishedAt") AS (VALUES ${values})
    UPDATE "MealRecipe" mr
    SET "decisionTotals" = input.totals,
      "decisionTotalsComputedAt" = now() AT TIME ZONE 'UTC'
    FROM input, "Recipe" r
    WHERE mr.id = input.id
      AND r.id = mr."recipeId"
      AND mr."decisionTotalsComputedAt" IS NULL
      AND ${notDeleted("mr")}
      AND mr.decisions IS NOT DISTINCT FROM input.decisions
      AND r."totalsPublishedAt"::text IS NOT DISTINCT FROM input."recipeTotalsPublishedAt"
    RETURNING mr.id`);
  const ids = result.rows.map((row) => row.id);
  if (ids.length > 0) {
    await recordChange(db, { kind: "projection", categories: ["meal"] });
    // Meal quality and search read MealRecipe rows; refresh their records.
    await requestDerivedForWrite(db, {
      table: "MealRecipe",
      entity: "mealRecipe",
      ids,
      columns: ["decisionTotals", "decisionTotalsComputedAt"],
    });
  }
  return ids.length;
};
