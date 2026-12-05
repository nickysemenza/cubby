import { foodSummary } from "@cubby/usda";
import { sql } from "drizzle-orm";
import { keyBy } from "es-toolkit";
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
import { getIngredientsByIDsLean } from "~/server/domains/ingredient/repo/search";
import { getRecipesByIDs } from "~/server/domains/recipe/repo/crud";
import { selectAllActiveRecipeIds } from "~/server/domains/recipe/repo/totals";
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
  const ingredients = await getIngredientsByIDsLean(
    db,
    await resolveAllPresent(db, "ingredient", collectIngredientIds(recipes)),
  );
  const products = ingredients.flatMap((i) => i.product.map((p) => p.id));
  const food = await reportRows(
    db,
    z.object({ shortcode: z.string(), food: foodSummary.nullable() }),
    sql`SELECT p.shortcode,s.food FROM "Product" p
 JOIN "ProductReadSnapshot" s ON s."entityId"=p.id WHERE p.shortcode=ANY(${textArrayParam(products)})`,
  );
  const byProduct = new Map(food.map((p) => [p.shortcode, p.food]));
  const ingredientsById: Record<string, RecipeCostingIngredient> =
    Object.fromEntries(
      ingredients.map((i) => [
        i.id,
        {
          ...i,
          product: i.product.map((p) => ({
            ...p,
            food: byProduct.get(p.id) ?? null,
          })),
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
