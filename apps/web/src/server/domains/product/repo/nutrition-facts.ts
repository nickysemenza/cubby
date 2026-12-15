import {
  type IngredientId,
  parseShortcodeFor,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { NutritionProvenance } from "@cubby/schemas/nutrition";
import { foodSummary } from "@cubby/usda";
import { and, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  calculateFoodAmount,
  type FoodAmountSource,
  productServingGrams,
} from "~/lib/meal-food-nutrition";
import { productNutritionProvenance } from "~/lib/nutrition-provenance";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product, productUnitMappings } from "~/server/db/schema";
import { mapProductUnitMappings } from "~/server/domains/product/repo/mappers";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { wasmServerFormat } from "~/server/wasm";

/**
 * Live products with what calorie math needs, read from the database alone:
 * the USDA food is the stored `product.food` value, so search documents can be
 * built without the USDA service.
 */
export async function loadStoredNutritionProducts(
  db: Database,
  wanted:
    | { productIds: readonly ProductId[] }
    | { ingredientIds: readonly IngredientId[] },
) {
  const rows = await getDb(db)
    .select({
      rowId: product.id,
      shortcode: product.shortcode,
      ingredientRowId: product.ingredientId,
      price: product.price,
      labelNutrition: product.labelNutrition,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        "productIds" in wanted
          ? inArray(product.id, [...wanted.productIds])
          : inArray(product.ingredientId, [...wanted.ingredientIds]),
      ),
    );
  const ids = rows.map((row) => row.rowId);
  if (ids.length === 0) return [];
  const [stored, mappings] = await Promise.all([
    loadStoredDerived(db, "product", ids, ["food"]),
    getDb(db)
      .select()
      .from(productUnitMappings)
      .where(
        and(
          inArray(productUnitMappings.productId, ids),
          notDeleted(productUnitMappings),
        ),
      ),
  ]);
  const mappingsByProduct = groupBy(mappings, (row) => row.productId);
  return rows.map(({ shortcode, ...row }) => {
    const id = parseShortcodeFor("product", shortcode);
    return {
      ...row,
      id,
      food: foodSummary
        .nullable()
        .parse(stored.get(row.rowId)?.get("food")?.value ?? null),
      unitMappings: mapProductUnitMappings(
        id,
        mappingsByProduct[row.rowId] ?? [],
      ),
    };
  });
}

export const kcalFact = (kcal: number, per: string) =>
  `${wasmServerFormat.format_number(Math.round(kcal))} kcal/${per}`;

export const provenanceFact = (provenance: NutritionProvenance): string =>
  provenance.source === "label"
    ? "package label"
    : `USDA ${provenance.detail ?? ""}`.trim();

/** Calories in 100 g, or null when the source does not state them. */
export function kcalPer100g(source: FoodAmountSource): number | null {
  const { kcal } = calculateFoodAmount({ value: 100, unit: "g" }, source).totals
    .nutrition;
  return kcal.status === "complete" ? kcal.lower : null;
}

/** "1 serving = 30 g · 120 kcal/serving · 400 kcal/100 g · package label". */
export function productNutritionFact(
  row: Awaited<ReturnType<typeof loadStoredNutritionProducts>>[number],
): string | null {
  const provenance = productNutritionProvenance(row);
  if (!provenance) return null;
  const servingGrams = productServingGrams(row);
  const per100 = kcalPer100g({ kind: "product", product: row });
  return [
    ...(servingGrams == null
      ? []
      : [
          `1 serving = ${wasmServerFormat.format_number(servingGrams)} g`,
          ...(per100 == null
            ? []
            : [kcalFact((per100 * servingGrams) / 100, "serving")]),
        ]),
    ...(per100 == null ? [] : [kcalFact(per100, "100 g")]),
    provenanceFact(provenance),
  ].join(" · ");
}
