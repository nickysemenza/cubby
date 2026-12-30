import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq, sql, type SQL } from "drizzle-orm";

import { currentProductConversionCoverageCondition } from "~/domains/product/server/repo/conversion-coverage";
import type { Database, DrizzleTransaction } from "~/server/db";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { productConversionCoverage } from "~/server/db/schema";
import { derivedSink } from "~/server/generic/derived/repo/compute";

/**
 * Set-based computation of `"IngredientReadSnapshot"` rows for a scoped set of
 * live Ingredient IDs.
 */
function computeIngredientReadSnapshotRowsSql(ingredientIdsSql: SQL): SQL {
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT i.id
      FROM "Ingredient" i
      WHERE ${notDeleted("i")}
        AND i.id IN (${ingredientIdsSql})
    ),
    recipe_links AS (
      SELECT DISTINCT
        rsi."ingredientId" AS ingredient_id,
        r.id AS recipe_id,
        r.shortcode,
        r.name,
        r."cookbookId"
      FROM scoped s
      JOIN "RecipeSectionIngredient" rsi
        ON rsi."ingredientId" = s.id AND ${notDeleted("rsi")}
      JOIN "RecipeSection" rs
        ON rs.id = rsi."recipeSectionId" AND ${notDeleted("rs")}
      JOIN "Recipe" r
        ON r.id = rs."recipeId" AND ${notDeleted("r")}
    ),
    recipe_agg AS (
      SELECT
        ingredient_id,
        count(*)::int AS "appearsInRecipesCount",
        count(*) FILTER (WHERE "cookbookId" IS NULL)::int AS "ownRecipeCount",
        jsonb_agg(
          jsonb_build_object('id', shortcode, 'name', name)
          ORDER BY name, shortcode
        ) AS "appearsInRecipesRefs"
      FROM recipe_links
      GROUP BY ingredient_id
    ),
    product_agg AS (
      SELECT
        p."ingredientId" AS ingredient_id,
        count(*)::int AS "liveProductCount",
        coalesce(
          bool_or(
            "ProductConversionCoverage"."productId" IS NOT NULL
            AND ${eq(productConversionCoverage.coverageTier, "complete")}
          ),
          false
        ) AS "hasCompleteProduct"
      FROM scoped s
      JOIN "Product" p
        ON p."ingredientId" = s.id AND ${notDeleted("p")}
      LEFT JOIN "ProductConversionCoverage"
        ON "ProductConversionCoverage"."productId" = p.id
        AND ${currentProductConversionCoverageCondition()}
      GROUP BY p."ingredientId"
    )
    SELECT
      s.id AS "ingredientId",
      coalesce(ra."appearsInRecipesCount", 0)::int AS "appearsInRecipesCount",
      coalesce(ra."appearsInRecipesRefs", '[]'::jsonb) AS "appearsInRecipesRefs",
      coalesce(ra."ownRecipeCount", 0)::int AS "ownRecipeCount",
      coalesce(pa."liveProductCount", 0)::int AS "liveProductCount",
      coalesce(pa."hasCompleteProduct", false) AS "hasCompleteProduct"
    FROM scoped s
    LEFT JOIN recipe_agg ra ON ra.ingredient_id = s.id
    LEFT JOIN product_agg pa ON pa.ingredient_id = s.id
  `;
}

export async function refreshIngredientReadSnapshots(
  db: Database | DrizzleTransaction,
  ingredientIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(ingredientIds)].map((id) =>
    parseEntityId("ingredient", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    DELETE FROM "IngredientReadSnapshot" irs
    WHERE irs."ingredientId" = ANY(${uuidArrayParam(uniqueIds)})
      AND NOT EXISTS (
        SELECT 1 FROM "Ingredient" i
        WHERE i.id = irs."ingredientId" AND ${notDeleted("i")}
      )
  `);

  await q.execute(sql`
    INSERT INTO "IngredientReadSnapshot" (
      "ingredientId",
      "appearsInRecipesCount",
      "appearsInRecipesRefs",
      "ownRecipeCount",
      "liveProductCount",
      "hasCompleteProduct",
      "updatedAt"
    )
    SELECT
      r."ingredientId",
      r."appearsInRecipesCount",
      r."appearsInRecipesRefs",
      r."ownRecipeCount",
      r."liveProductCount",
      r."hasCompleteProduct",
      now()
    FROM (${computeIngredientReadSnapshotRowsSql(sql`SELECT unnest(${uuidArrayParam(uniqueIds)})`)}) r
    ON CONFLICT ("ingredientId") DO UPDATE SET
      "appearsInRecipesCount" = EXCLUDED."appearsInRecipesCount",
      "appearsInRecipesRefs" = EXCLUDED."appearsInRecipesRefs",
      "ownRecipeCount" = EXCLUDED."ownRecipeCount",
      "liveProductCount" = EXCLUDED."liveProductCount",
      "hasCompleteProduct" = EXCLUDED."hasCompleteProduct",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
}

export const ingredientReadSnapshotSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: refreshIngredientReadSnapshots,
});

const DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT = 250;
const DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT_SQL = sql.raw(
  String(DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT),
);
const DIRTY_INGREDIENT_LIVE_OVERLAY_PROBE_LIMIT_SQL = sql.raw(
  String(DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT + 1),
);
const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const UUID_TEXT_REGEX_SQL = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
);

/**
 * Bounded set of Ingredient IDs invalidated by narrow pending child writes in
 * `"DerivedDirtyTarget"`, covering current foreign keys (including soft-deleted
 * rows) and pre-write `previous` foreign keys (reassignments and hard deletes).
 * Evaluated once per query as an uncorrelated InitPlan.
 */
// includes-deleted: soft-deleted child rows must still invalidate parent ingredient snapshot
const narrowDirtyChildIngredientIdsSql = (): SQL => sql`
  WITH child_targets AS MATERIALIZED (
    SELECT c.compute, t."entityId", t.previous
    FROM (VALUES
      ('table:Product'),
      ('product.conversionCoverage'),
      ('table:RecipeSectionIngredient'),
      ('table:RecipeSection'),
      ('table:Recipe')
    ) AS c(compute)
    CROSS JOIN LATERAL (
      SELECT d."entityId", d.previous
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = c.compute
        AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
      LIMIT ${DIRTY_INGREDIENT_LIVE_OVERLAY_PROBE_LIMIT_SQL}
    ) t
  ), narrow_dirty AS MATERIALIZED (
    SELECT ct.compute, ct."entityId", ct.previous
    FROM child_targets ct
    WHERE ct.compute IN (
      SELECT compute
      FROM child_targets
      GROUP BY compute
      HAVING count(*) <= ${DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT_SQL}
    )
  ), resolved_ids AS MATERIALIZED (
    (
      SELECT p."ingredientId" AS id
      FROM narrow_dirty d
      JOIN "Product" p ON p.id = d."entityId"
      WHERE d.compute IN ('table:Product', 'product.conversionCoverage')
        AND p."ingredientId" IS NOT NULL
      UNION
      SELECT rsi."ingredientId" AS id
      FROM narrow_dirty d
      JOIN "RecipeSectionIngredient" rsi ON rsi.id = d."entityId"
      WHERE d.compute = 'table:RecipeSectionIngredient'
        AND rsi."ingredientId" IS NOT NULL
      UNION
      SELECT rsi."ingredientId" AS id
      FROM narrow_dirty d
      JOIN "RecipeSectionIngredient" rsi ON rsi."recipeSectionId" = d."entityId"
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:RecipeSection')
        AND d.compute = 'table:RecipeSection'
        AND rsi."ingredientId" IS NOT NULL
      UNION
      SELECT rsi."ingredientId" AS id
      FROM narrow_dirty d
      JOIN "RecipeSection" rs ON rs."recipeId" = d."entityId"
      JOIN "RecipeSectionIngredient" rsi ON rsi."recipeSectionId" = rs.id
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:Recipe')
        AND d.compute = 'table:Recipe'
        AND rsi."ingredientId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'ingredientId' AS vals
        FROM narrow_dirty d
        WHERE d.compute IN ('table:Product', 'table:RecipeSectionIngredient')
          AND jsonb_typeof(d.previous->'ingredientId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
    )
    LIMIT ${DIRTY_INGREDIENT_LIVE_OVERLAY_PROBE_LIMIT_SQL}
  )
  SELECT id
  FROM resolved_ids
  WHERE (SELECT count(*) <= ${DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT_SQL} FROM resolved_ids)
`;

/**
 * Bounded per-row dirty predicate scoped to `ingredientIdSql`:
 * 1. Direct O(1) PK probe on `"DerivedDirtyTarget"` for `table:Ingredient` /
 *    `ingredient.readSnapshot` (never suppressed by child queue traffic).
 * 2. Uncorrelated InitPlan `ARRAY(...)` over `narrowDirtyChildIngredientIdsSql()`,
 *    covering narrow child mutations, reassignments, and hard deletes.
 * Broad/sweep markers and bulk child queues above
 * `DIRTY_INGREDIENT_LIVE_OVERLAY_LIMIT` intentionally serve the last good
 * stored snapshot while background drain/sweeps catch up.
 */
const ingredientSnapshotDirtySql = (ingredientIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute IN ('table:Ingredient', 'ingredient.readSnapshot')
      AND d."entityId" = ${ingredientIdSql}
  )
  OR ${ingredientIdSql} = ANY (ARRAY(${narrowDirtyChildIngredientIdsSql()}))
)`;

/**
 * Reads a column from `"IngredientReadSnapshot"` when materialized and clean,
 * falling back to `liveExpr` for dirty or un-materialized rows.
 */
export const ingredientSnapshotOrLiveSql = (
  ingredientIdSql: SQL,
  snapshotExpr: SQL,
  liveExpr: SQL,
): SQL => sql`CASE
  WHEN EXISTS (
    SELECT 1 FROM "IngredientReadSnapshot" irs WHERE irs."ingredientId" = ${ingredientIdSql}
  ) AND NOT ${ingredientSnapshotDirtySql(ingredientIdSql)}
  THEN (SELECT ${snapshotExpr} FROM "IngredientReadSnapshot" irs WHERE irs."ingredientId" = ${ingredientIdSql})
  ELSE (${liveExpr})
END`;
