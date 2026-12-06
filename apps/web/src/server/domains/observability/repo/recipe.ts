import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { foodSummary } from "@cubby/usda";
import { and, inArray, sql } from "drizzle-orm";
import { groupBy, keyBy } from "es-toolkit";
import { z } from "zod";

import {
  computeRecipeCosting,
  type RecipeCostingIngredient,
} from "~/lib/recipe-costing";
import {
  collectIngredientIds,
  getRecipeIngredientName,
} from "~/lib/recipe-graph";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient, product, productUnitMappings } from "~/server/db/schema";
import { loadCategorySummaries } from "~/server/domains/product-category/repo/product-category";
import { mapProductUnitMappings } from "~/server/domains/product/repo/mappers";
import { storedEffectivePrice } from "~/server/domains/product/repo/pricing";
import { getRecipesByIDs } from "~/server/domains/recipe/repo/crud";
import { selectAllActiveRecipeIds } from "~/server/domains/recipe/repo/totals";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { reportRows } from "./query";

/** Only retained food publications enter the same unit and costing engine as Recipe detail. */
export async function readRecipeWaterfall(db: Database) {
  const result = {
    totalLines: 0,
    linkedIngredient: 0,
    linkedProduct: 0,
    hasNutrition: 0,
    hasUnitConversion: 0,
    hasUsablePrice: 0,
  };
  const recipes = await getRecipesByIDs(db, await selectAllActiveRecipeIds(db));
  if (!recipes.length) return result;
  const ingredientIds = await resolveAllPresent(
    db,
    "ingredient",
    collectIngredientIds(recipes),
  );
  if (!ingredientIds.length) return result;

  // Read only the calculation columns that `computeRecipeCosting` consumes so
  // large household catalogs never pull full Product/AI/taxonomy projections.
  const ingredientRows = await getDb(db)
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      name: ingredient.name,
      naKinds: ingredient.naKinds,
    })
    .from(ingredient)
    .where(and(notDeleted(ingredient), inArray(ingredient.id, ingredientIds)));
  const productRows = await getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      ingredientId: product.ingredientId,
      categoryId: product.categoryId,
      price: product.price,
      labelNutrition: product.labelNutrition,
      fdc_id: product.fdc_id,
    })
    .from(product)
    .where(
      and(notDeleted(product), inArray(product.ingredientId, ingredientIds)),
    );
  const productIds = productRows.map((p) => p.id);
  const productCodes = productRows.map((p) => p.shortcode);
  const categories = productIds.length
    ? await loadCategorySummaries(db)
    : new Map();
  const stored = productIds.length
    ? await loadStoredDerived(db, "product", productIds, ["price"])
    : new Map();
  const unitMappingRows = productIds.length
    ? await getDb(db)
        .select()
        .from(productUnitMappings)
        .where(
          and(
            notDeleted(productUnitMappings),
            inArray(productUnitMappings.productId, productIds),
          ),
        )
    : [];
  const unitMappingsByProduct = groupBy(unitMappingRows, (m) => m.productId);
  const food = productCodes.length
    ? await reportRows(
        db,
        z.object({ shortcode: z.string(), food: foodSummary.nullable() }),
        sql`SELECT p.shortcode,s.food FROM "Product" p
 JOIN "ProductReadSnapshot" s ON s."entityId"=p.id WHERE p.shortcode=ANY(${textArrayParam(productCodes)})`,
      )
    : [];
  const gtins = productIds.length
    ? await reportRows(
        db,
        z.object({ entityId: z.string(), gtin: z.string() }),
        sql`SELECT DISTINCT ON (pei."entityId") pei."entityId"::text AS "entityId", pei."externalId" AS gtin
 FROM "EntityExternalId" pei
 WHERE pei."entityId" = ANY(${textArrayParam(productIds)}::uuid[])
  AND pei.source = ${"gtin"}
  AND ${notDeleted("pei")}
 ORDER BY pei."entityId", pei."isPrimary" DESC, pei."createdAt", pei.id`,
      )
    : [];
  const byProductFood = new Map(food.map((p) => [p.shortcode, p.food]));
  const byProductGtin = new Map(gtins.map((g) => [g.entityId, g.gtin]));
  const productsByIngredient = groupBy(
    productRows,
    (p): string => p.ingredientId ?? "",
  );
  const ingredientsById: Record<string, RecipeCostingIngredient> =
    Object.fromEntries(
      ingredientRows.map((ing) => [
        ing.shortcode,
        {
          id: parseShortcodeFor("ingredient", ing.shortcode),
          name: ing.name,
          naKinds: ing.naKinds,
          product: (productsByIngredient[ing.id] ?? []).map((p) => {
            const productShortcode = parseShortcodeFor("product", p.shortcode);
            const category = p.categoryId
              ? (categories.get(p.categoryId) ?? null)
              : null;
            return {
              id: productShortcode,
              price: storedEffectivePrice(stored, {
                id: p.id,
                price: p.price,
                category,
              }),
              unitMappings: mapProductUnitMappings(
                productShortcode,
                unitMappingsByProduct[p.id] ?? [],
              ),
              food: byProductFood.get(p.shortcode) ?? null,
              labelNutrition: p.labelNutrition,
              fdc_id: p.fdc_id,
              primaryGtin: byProductGtin.get(p.id) ?? null,
            };
          }),
        },
      ]),
    );
  const costings = computeRecipeCosting(
    recipes,
    ingredientsById,
    getRecipeIngredientName,
    keyBy(recipes, (r) => r.id),
  );
  for (const costing of costings.values())
    for (const row of costing.rows) {
      result.totalLines++;
      if (row.type !== "ingredient") continue;
      const ingredient = ingredientsById[row.ingredient.id];
      if (!ingredient) continue;
      result.linkedIngredient++;
      if (!ingredient.product.length) continue;
      result.linkedProduct++;
      if (!row.totalsMissing.nutrients) result.hasNutrition++;
      if (!row.totalsMissing.weight) result.hasUnitConversion++;
      if (!row.totalsMissing.price) result.hasUsablePrice++;
    }
  return result;
}
