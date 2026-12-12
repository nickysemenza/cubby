import { type ProductId, productShortcode } from "@cubby/schemas/identifiers";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { ingredient } from "~/server/db/retained-tables";
import { product } from "~/server/db/schema";
import { loadIngredientQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";
import { getProductDisplays } from "~/server/lib/product-display";

import {
  comparableUnitPrice,
  type SiblingPriceVerdict,
  type SiblingUnitPrice,
  siblingPriceVerdict,
} from "./food-mapping-signals";

const INGREDIENT_QUALITY_RULES_VERSION = 2;

type IngredientQualityRecord = Awaited<
  ReturnType<typeof loadIngredientQualityRecords>
>[number];
const observed = qualityCheck.observed<IngredientQualityRecord>;
const when = qualityCheck.when<IngredientQualityRecord>;
const ingredientColumn = (column: string) =>
  sql`"Ingredient".${sql.identifier(column)}`;

export const ingredientChecks = defineStoredEntityChecks({
  entity: "ingredient",
  table: ingredient,
  rulesVersion: INGREDIENT_QUALITY_RULES_VERSION,
  load: loadIngredientQualityRecords,
  checks: {
    ingredient_display_image: qualityCheck.hasImage,
    ingredient_product: when(
      (record) =>
        record.recipeId === null &&
        !(
          record.derivedFromIngredientId !== null &&
          record.nutritionMode === "conserved"
        ) &&
        record.usedByOwnRecipe,
      observed((record) => record.hasProduct),
    ),
    ingredient_recipe_deleted: when(
      (record) => record.recipeId !== null,
      observed((record) => record.hasLiveRecipe),
    ),
    // A prepared dip or lemonade box linked to fresh garlic or lemon juice
    // shows up as a >5x $/g spread against its siblings.
    ingredient_product_price_outlier: when(
      (record) => record.siblingPrice !== "insufficient",
      observed((record) => record.siblingPrice === "consistent"),
    ),
  },
});

async function loadIngredientQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const [rows, siblingPrices] = await Promise.all([
    loadIngredientRows(db, ids),
    loadSiblingPriceVerdicts(db, ids),
  ]);
  return rows.map((row) => ({
    ...row,
    siblingPrice: siblingPrices.get(row.id) ?? "insufficient",
  }));
}

/**
 * One page of live linked Products, their stored mappings and batched pricing,
 * quoted per gram (or per milliliter) through one WASM display batch.
 */
async function loadSiblingPriceVerdicts(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, SiblingPriceVerdict>> {
  const products = await unwrapDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      ingredientId: product.ingredientId,
      price: product.price,
      labelNutrition: product.labelNutrition,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`${product.ingredientId} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
  const byIngredient = new Map<string, typeof products>();
  for (const row of products) {
    if (row.ingredientId === null) continue;
    byIngredient.set(row.ingredientId, [
      ...(byIngredient.get(row.ingredientId) ?? []),
      row,
    ]);
  }
  // Only an Ingredient with two or more Products has siblings to compare.
  const candidates = [...byIngredient.values()]
    .filter((siblings) => siblings.length >= 2)
    .flat();
  if (candidates.length === 0) return new Map();
  const productIds: ProductId[] = candidates.map((row) => row.id);
  const { loadProductPricing, getProductUnitMappingsByProductIds } =
    await loadIngredientQualityCheckHooks();
  const [pricing, mappingsById] = await Promise.all([
    loadProductPricing(db, candidates),
    getProductUnitMappingsByProductIds(db, productIds),
  ]);
  const priced = candidates.flatMap((row) => {
    const price = pricing.get(row.id)?.effectivePrice ?? null;
    const unitMappings = mappingsById[row.id] ?? [];
    return price !== null && price > 0 && unitMappings.length > 0
      ? [{ row, price, unitMappings }]
      : [];
  });
  const quotes = getProductDisplays(
    priced.map(({ row, price, unitMappings }) => ({
      id: productShortcode.parse(row.shortcode),
      unitMappings,
      food: null,
      labelNutrition: row.labelNutrition,
      price,
    })),
  );
  const pricesByIngredient = new Map<string, SiblingUnitPrice[]>();
  priced.forEach(({ row }, index) => {
    const quote = quotes[index];
    const unitPrice = quote && comparableUnitPrice(row.id, quote.unitPrice);
    if (!unitPrice || row.ingredientId === null) return;
    pricesByIngredient.set(row.ingredientId, [
      ...(pricesByIngredient.get(row.ingredientId) ?? []),
      unitPrice,
    ]);
  });
  return new Map(
    [...pricesByIngredient].map(([ingredientId, prices]) => [
      ingredientId,
      siblingPriceVerdict(prices),
    ]),
  );
}

async function loadIngredientRows(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  return unwrapDb(db)
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      recipeId: ingredient.recipeId,
      derivedFromIngredientId: ingredient.derivedFromIngredientId,
      nutritionMode: ingredient.nutritionMode,
      usedByOwnRecipe: sql<boolean>`EXISTS (
        SELECT 1 FROM "RecipeSectionIngredient" dq_ingredient_line
        JOIN "RecipeSection" dq_ingredient_section
          ON dq_ingredient_section."id" = dq_ingredient_line."recipeSectionId"
          AND ${notDeleted("dq_ingredient_section")}
        JOIN "Recipe" dq_ingredient_recipe
          ON dq_ingredient_recipe."id" = dq_ingredient_section."recipeId"
          AND ${notDeleted("dq_ingredient_recipe")}
          AND dq_ingredient_recipe."cookbookId" IS NULL
        WHERE dq_ingredient_line."ingredientId" = ${ingredientColumn("id")}
          AND ${notDeleted("dq_ingredient_line")}
      )`,
      hasProduct: sql<boolean>`EXISTS (
        SELECT 1 FROM "Product" dq_ingredient_product
        WHERE dq_ingredient_product."ingredientId" = ${ingredientColumn("id")}
          AND ${notDeleted("dq_ingredient_product")}
      )`,
      hasLiveRecipe: sql<boolean>`EXISTS (
        SELECT 1 FROM "Recipe" dq_ingredient_recipe
        WHERE dq_ingredient_recipe."id" = ${ingredientColumn("recipeId")}
          AND ${notDeleted("dq_ingredient_recipe")}
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "ingredient",
        ingredientColumn("id"),
      )}`,
    })
    .from(ingredient)
    .where(
      and(
        notDeleted(ingredient),
        sql`${ingredient.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
