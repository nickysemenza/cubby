import {
  parseShortcodeFor,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { foodSummary } from "@cubby/schemas/usda-food";
import { and, asc, gt, sql } from "drizzle-orm";
import { chunk, keyBy, uniq } from "es-toolkit";
import { z } from "zod";

import { getCostingIngredientsByIDsLean } from "~/domains/ingredient/server/repo/ingredient-with-food";
import {
  getRecipesForCosting,
  getSubRecipeClosure,
} from "~/domains/recipe/server/repo/crud";
import {
  computeRecipeCosting,
  type RecipeCostingInput,
  type RecipeCostingIngredient,
} from "~/lib/recipe-costing";
import {
  collectSubRecipeIds,
  collectIngredientIds,
  getRecipeIngredientName,
} from "~/lib/recipe-graph";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe } from "~/server/db/schema";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { reportRows } from "./query";

const PAGE_SIZE = 96;
/** Cost only the requested roots, with the same graph as recipe detail.
 * Read stored food only. A coverage check never contacts a provider. */
export async function readRecipeWaterfall(
  db: Database,
  after?: RecipeShortcode,
) {
  const page = await getDb(db)
    .select({ id: recipe.id, code: recipe.shortcode })
    .from(recipe)
    .where(
      and(notDeleted(recipe), after ? gt(recipe.shortcode, after) : undefined),
    )
    .orderBy(asc(recipe.shortcode))
    .limit(PAGE_SIZE + 1);
  const nextAfter =
    page.length > PAGE_SIZE
      ? parseShortcodeFor("recipe", page[PAGE_SIZE - 1]!.code)
      : null;
  const recipes = await getRecipesForCosting(
    db,
    page.slice(0, PAGE_SIZE).map((r) => r.id),
  );
  const known = new Map(recipes.map((r) => [r.id, r]));
  const closure = await getSubRecipeClosure(db, recipes, known);
  const allRecipes = [...recipes, ...Object.values(closure)];
  const ids = collectIngredientIds(allRecipes);
  const load = async (codes: typeof ids) =>
    getCostingIngredientsByIDsLean(
      db,
      await resolveAllPresent(db, "ingredient", codes),
    );
  const ingredients = await load(ids);
  const parents = uniq(
    ingredients.flatMap((i) =>
      i.derivedFromIngredientId && !ids.includes(i.derivedFromIngredientId)
        ? [i.derivedFromIngredientId]
        : [],
    ),
  );
  if (parents.length) ingredients.push(...(await load(parents)));
  const productCodes = ingredients.flatMap((i) => i.product.map((p) => p.id));
  const food = productCodes.length
    ? await reportRows(
        db,
        z.object({ shortcode: z.string(), food: foodSummary.nullable() }),
        sql`SELECT p.shortcode,s.food FROM "Product" p
 JOIN "ProductReadSnapshot" s ON s."entityId"=p.id WHERE p.shortcode=ANY(${textArrayParam(productCodes)})`,
      )
    : [];

  const stored = new Map(food.map((p) => [p.shortcode, p.food]));
  const ingredientsById = keyBy(
    ingredients.map((i) => ({
      ...i,
      product: i.product.map((p) => ({
        ...p,
        price: p.pricing.effectivePrice,
        food: stored.get(p.id) ?? null,
      })),
    })),
    (i) => i.id,
  );
  const result = emptyRecipeCoverageCounts();

  for (const costing of costWaterfallRecipes(
    recipes,
    ingredientsById,
    allRecipes,
  ))
    for (const row of costing.rows) {
      result.totalLines++;
      if (row.type !== "ingredient") continue;
      const ing = ingredientsById[row.ingredient.id];
      if (!ing) continue;
      result.linkedIngredient++;
      if (!ing.product.length) continue;
      result.linkedProduct++;
      if (!row.totalsMissing.nutrients) result.hasNutrition++;
      if (!row.totalsMissing.weight) result.hasUnitConversion++;
      if (!row.totalsMissing.price) result.hasUsablePrice++;
    }
  return { counts: result, nextAfter };
}

/** Fresh mutable counter bag for recipe coverage accumulation and skipped pages. */
export const emptyRecipeCoverageCounts = () => ({
  totalLines: 0,
  linkedIngredient: 0,
  linkedProduct: 0,
  hasNutrition: 0,
  hasUnitConversion: 0,
  hasUsablePrice: 0,
});

// Keep the catalog out of a single WASM allocation. Include dependencies in
// each calculation, but count their lines only when they are roots.
export function* costWaterfallRecipes(
  recipes: RecipeCostingInput[],
  ingredients: Record<string, RecipeCostingIngredient>,
  allRecipes: RecipeCostingInput[],
) {
  const byId = keyBy(allRecipes, (r) => r.id);
  for (const roots of chunk(recipes, 32)) {
    const closure = new Set(roots);
    for (const recipe of closure) {
      for (const id of collectSubRecipeIds([recipe])) {
        const child = byId[id];
        if (child) closure.add(child);
      }
    }
    const graph = [...closure];
    const inputs: Record<string, RecipeCostingIngredient> = {};
    for (const id of collectIngredientIds(graph)) {
      const entry = ingredients[id];
      if (!entry) continue;
      inputs[id] = entry;
      const parent = entry.derivedFromIngredientId;
      if (parent && ingredients[parent]) inputs[parent] = ingredients[parent];
    }
    yield* computeRecipeCosting(
      roots,
      inputs,
      getRecipeIngredientName,
      keyBy(graph, (r) => r.id),
    ).values();
  }
}
