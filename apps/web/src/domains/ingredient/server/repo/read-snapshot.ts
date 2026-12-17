import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq, sql, type SQL } from "drizzle-orm";

import { currentProductConversionCoverageCondition } from "~/domains/product/server/repo/conversion-coverage";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { productConversionCoverage } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

const INGREDIENT_SNAPSHOT_DIRTY_COMPUTES = sql`
  'sweep:ingredient.readSnapshot', 'ingredient.readSnapshot',
  'product.conversionCoverage',
  'table:Ingredient', 'table:Product',
  'table:RecipeSectionIngredient', 'table:RecipeSectionIngredientOption',
  'table:RecipeSection', 'table:Recipe'
`;

/**
 * Set-based computation of `"IngredientReadSnapshot"` rows for a scoped set of
 * live Ingredient IDs (or all live Ingredients when `ingredientIdsSql` is omitted).
 */
function computeIngredientReadSnapshotRowsSql(ingredientIdsSql?: SQL): SQL {
  const scopeFilter = ingredientIdsSql
    ? sql`AND i.id IN (${ingredientIdsSql})`
    : sql``;
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT i.id
      FROM "Ingredient" i
      WHERE ${notDeleted("i")}
        ${scopeFilter}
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
        coalesce(
          jsonb_agg(
            jsonb_build_object('id', shortcode, 'name', name)
            ORDER BY name, shortcode
          ),
          '[]'::jsonb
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
  publish: async (tx, ids) => {
    await refreshIngredientReadSnapshots(tx, ids);
  },
});

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const DERIVED_DELETE_OP_SQL = sqlEnumConstant(derivedWriteOpSchema, "delete");

// includes-deleted: newly soft-deleted child rows must still mark parent ingredient snapshots dirty
const ingredientSnapshotDirtySql = (ingredientIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute = 'sweep:ingredient.readSnapshot'
      OR (
        d."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
        AND d.compute IN (${INGREDIENT_SNAPSHOT_DIRTY_COMPUTES})
      )
      OR (
        d.compute IN ('table:Ingredient', 'ingredient.readSnapshot')
        AND d."entityId" = ${ingredientIdSql}
      )
      OR (
        d.compute IN ('table:Product', 'product.conversionCoverage')
        AND (
          -- includes-deleted: soft-deleted product still dirties its ingredient snapshot
          EXISTS (
            SELECT 1 FROM "Product" p
            WHERE p.id = d."entityId" AND p."ingredientId" = ${ingredientIdSql}
          )
          OR coalesce(d.previous->'ingredientId', '[]'::jsonb) ? (${ingredientIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:RecipeSectionIngredient'
        AND (
          EXISTS (
            SELECT 1 FROM "RecipeSectionIngredient" rsi
            WHERE rsi.id = d."entityId" AND rsi."ingredientId" = ${ingredientIdSql}
          )
          OR coalesce(d.previous->'ingredientId', '[]'::jsonb) ? (${ingredientIdSql})::text
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:RecipeSection'
        AND (
          EXISTS (
            SELECT 1 FROM "RecipeSectionIngredient" rsi
            WHERE rsi."recipeSectionId" = d."entityId" AND rsi."ingredientId" = ${ingredientIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
      OR (
        d.compute = 'table:Recipe'
        AND (
          EXISTS (
            SELECT 1 FROM "RecipeSection" rs
            JOIN "RecipeSectionIngredient" rsi ON rsi."recipeSectionId" = rs.id
            WHERE rs."recipeId" = d."entityId" AND rsi."ingredientId" = ${ingredientIdSql}
          )
          OR d.op = ${DERIVED_DELETE_OP_SQL}
        )
      )
  )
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
