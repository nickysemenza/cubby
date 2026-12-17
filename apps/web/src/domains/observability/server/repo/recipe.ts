import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  RecipeLineOptionOut,
  RecipeSectionLineRead,
} from "@cubby/schemas/recipe";
import { foodSummary } from "@cubby/schemas/usda-food";
import { and, asc, inArray, sql } from "drizzle-orm";
import { chunk, groupBy, keyBy, uniq } from "es-toolkit";
import { z } from "zod";

import { loadCategorySummaries } from "~/domains/product-category/server/repo/product-category";
import { mapProductUnitMappings } from "~/domains/product/server/repo/mappers";
import { storedEffectivePrice } from "~/domains/product/server/repo/pricing";
import {
  computeRecipeCosting,
  type RecipeCostingIngredient,
  type RecipeCostingInput,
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
import {
  ingredient,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";

import { reportRows } from "./query";

const costingRecipeColumns = {
  id: recipe.id,
  shortcode: recipe.shortcode,
  name: recipe.name,
  yield: recipe.yield,
  defaultSubstituteIngredientId: recipe.defaultSubstituteIngredientId,
};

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

  // Load only the calculation columns that `computeRecipeCosting` consumes,
  // skipping instructions, cookbooks, display images, and full Product/AI projections.
  const recipeRows = await getDb(db)
    .select(costingRecipeColumns)
    .from(recipe)
    .where(notDeleted(recipe));
  if (!recipeRows.length) return result;

  const recipeIds = recipeRows.map((r) => r.id);
  const sectionRows = await getDb(db)
    .select({
      id: recipeSection.id,
      recipeId: recipeSection.recipeId,
      name: recipeSection.name,
      sortOrder: recipeSection.sortOrder,
    })
    .from(recipeSection)
    .where(
      and(
        notDeleted(recipeSection),
        inArray(recipeSection.recipeId, recipeIds),
      ),
    )
    .orderBy(asc(recipeSection.sortOrder), asc(recipeSection.id));

  const sectionIds = sectionRows.map((s) => s.id);
  const lineRows = sectionIds.length
    ? await getDb(db)
        .select({
          id: recipeSectionIngredient.id,
          recipeSectionId: recipeSectionIngredient.recipeSectionId,
          ingredientId: recipeSectionIngredient.ingredientId,
          subRecipeId: recipeSectionIngredient.subRecipeId,
          amounts: recipeSectionIngredient.amounts,
          rawLine: recipeSectionIngredient.rawLine,
          modifier: recipeSectionIngredient.modifier,
          parserVersion: recipeSectionIngredient.parserVersion,
          optional: recipeSectionIngredient.optional,
          usage: recipeSectionIngredient.usage,
          form: recipeSectionIngredient.form,
          densityQualifier: recipeSectionIngredient.densityQualifier,
          itemsRelation: recipeSectionIngredient.itemsRelation,
          quantity: recipeSectionIngredient.quantity,
          parseQuality: recipeSectionIngredient.parseQuality,
          createdAt: recipeSectionIngredient.createdAt,
          updatedAt: recipeSectionIngredient.updatedAt,
        })
        .from(recipeSectionIngredient)
        .where(
          and(
            notDeleted(recipeSectionIngredient),
            inArray(recipeSectionIngredient.recipeSectionId, sectionIds),
          ),
        )
        .orderBy(
          asc(recipeSectionIngredient.sortOrder),
          asc(recipeSectionIngredient.id),
        )
    : [];

  const lineIds = lineRows.map((l) => l.id);
  const optionRows = lineIds.length
    ? await getDb(db)
        .select({
          id: recipeSectionIngredientOption.id,
          recipeSectionIngredientId:
            recipeSectionIngredientOption.recipeSectionIngredientId,
          sortOrder: recipeSectionIngredientOption.sortOrder,
          ingredientId: recipeSectionIngredientOption.ingredientId,
          subRecipeId: recipeSectionIngredientOption.subRecipeId,
          amounts: recipeSectionIngredientOption.amounts,
          quantity: recipeSectionIngredientOption.quantity,
          modifier: recipeSectionIngredientOption.modifier,
        })
        .from(recipeSectionIngredientOption)
        .where(
          and(
            notDeleted(recipeSectionIngredientOption),
            inArray(
              recipeSectionIngredientOption.recipeSectionIngredientId,
              lineIds,
            ),
          ),
        )
        .orderBy(
          asc(recipeSectionIngredientOption.sortOrder),
          asc(recipeSectionIngredientOption.id),
        )
    : [];

  // A deleted sub-recipe still resolves, so its lines stay sub-recipe lines.
  const recipeIdSet = new Set(recipeIds);
  const deletedSubRecipeIds = uniq(
    [...lineRows, ...optionRows].flatMap((row) =>
      row.subRecipeId && !recipeIdSet.has(row.subRecipeId)
        ? [row.subRecipeId]
        : [],
    ),
  );
  const deletedSubRecipeRows = deletedSubRecipeIds.length
    ? await getDb(db)
        .select(costingRecipeColumns)
        .from(recipe)
        .where(inArray(recipe.id, deletedSubRecipeIds))
    : [];

  const ingredientIdSet = new Set(
    [...lineRows, ...optionRows].flatMap((row) =>
      row.ingredientId ? [row.ingredientId] : [],
    ),
  );
  for (const r of [...recipeRows, ...deletedSubRecipeRows]) {
    if (r.defaultSubstituteIngredientId) {
      ingredientIdSet.add(r.defaultSubstituteIngredientId);
    }
  }
  const ingredientIds = [...ingredientIdSet];

  // Sub-recipe-only recipes name no Ingredient; their lines still count.
  const ingredientRows = ingredientIds.length
    ? await getDb(db)
        .select({
          id: ingredient.id,
          shortcode: ingredient.shortcode,
          name: ingredient.name,
          aliases: ingredient.aliases,
          naKinds: ingredient.naKinds,
          createdAt: ingredient.createdAt,
          updatedAt: ingredient.updatedAt,
        })
        .from(ingredient)
        .where(
          and(notDeleted(ingredient), inArray(ingredient.id, ingredientIds)),
        )
    : [];

  const productRows = ingredientIds.length
    ? await getDb(db)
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
          and(
            notDeleted(product),
            inArray(product.ingredientId, ingredientIds),
          ),
        )
    : [];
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

  const recipeById = new Map(
    [...recipeRows, ...deletedSubRecipeRows].map((r) => [r.id, r]),
  );
  const ingredientById = new Map(ingredientRows.map((i) => [i.id, i]));
  const sectionsByRecipe = groupBy(sectionRows, (s) => s.recipeId);
  const linesBySection = groupBy(lineRows, (l) => l.recipeSectionId);
  const optionsByLine = groupBy(optionRows, (o) => o.recipeSectionIngredientId);

  const recipes: RecipeCostingInput[] = recipeRows.map((r) => {
    const sub = r.defaultSubstituteIngredientId
      ? ingredientById.get(r.defaultSubstituteIngredientId)
      : undefined;
    return {
      id: parseShortcodeFor("recipe", r.shortcode),
      yield: r.yield,
      defaultSubstituteIngredientId: sub
        ? parseShortcodeFor("ingredient", sub.shortcode)
        : null,
      defaultSubstituteIngredientName: sub?.name ?? null,
      sections: (sectionsByRecipe[r.id] ?? []).map((s) => ({
        name: s.name,
        ingredients: (
          linesBySection[s.id] ?? []
        ).flatMap<RecipeSectionLineRead>((l) => {
          const options = (
            optionsByLine[l.id] ?? []
          ).flatMap<RecipeLineOptionOut>((o) => {
            if (o.subRecipeId) {
              const oSubRecipe = recipeById.get(o.subRecipeId);
              if (!oSubRecipe) return [];
              const oSub = oSubRecipe.defaultSubstituteIngredientId
                ? ingredientById.get(oSubRecipe.defaultSubstituteIngredientId)
                : undefined;
              return [
                {
                  id: o.id,
                  sortOrder: o.sortOrder,
                  amounts: o.amounts,
                  quantity: o.quantity,
                  modifier: o.modifier,
                  type: "recipe",
                  recipe: {
                    id: parseShortcodeFor("recipe", oSubRecipe.shortcode),
                    name: oSubRecipe.name,
                    yield: oSubRecipe.yield,
                    defaultSubstituteIngredientId: oSub
                      ? parseShortcodeFor("ingredient", oSub.shortcode)
                      : null,
                  },
                  ingredient: null,
                },
              ];
            }
            const oIng = o.ingredientId
              ? ingredientById.get(o.ingredientId)
              : undefined;
            if (!oIng) return [];
            return [
              {
                id: o.id,
                sortOrder: o.sortOrder,
                amounts: o.amounts,
                quantity: o.quantity,
                modifier: o.modifier,
                type: "ingredient",
                ingredient: {
                  id: parseShortcodeFor("ingredient", oIng.shortcode),
                  name: oIng.name,
                  aliases: oIng.aliases,
                  createdAt: oIng.createdAt,
                  updatedAt: oIng.updatedAt,
                },
                recipe: null,
              },
            ];
          });
          const shared = {
            id: l.id,
            amounts: l.amounts,
            options,
            rawLine: l.rawLine,
            modifier: l.modifier,
            parserVersion: l.parserVersion,
            optional: l.optional,
            usage: l.usage,
            form: l.form,
            densityQualifier: l.densityQualifier,
            itemsRelation: l.itemsRelation,
            quantity: l.quantity,
            parseQuality: l.parseQuality,
            createdAt: l.createdAt,
            updatedAt: l.updatedAt,
          };
          if (l.subRecipeId) {
            const subRecipe = recipeById.get(l.subRecipeId);
            if (!subRecipe) return [];
            return [
              {
                ...shared,
                type: "recipe",
                recipe: {
                  id: parseShortcodeFor("recipe", subRecipe.shortcode),
                  name: subRecipe.name,
                  yield: subRecipe.yield,
                },
                ingredient: null,
              },
            ];
          }
          const ing = l.ingredientId
            ? ingredientById.get(l.ingredientId)
            : undefined;
          if (!ing) return [];
          return [
            {
              ...shared,
              type: "ingredient",
              recipe: null,
              ingredient: {
                id: parseShortcodeFor("ingredient", ing.shortcode),
                name: ing.name,
                aliases: ing.aliases,
                createdAt: ing.createdAt,
                updatedAt: ing.updatedAt,
              },
            },
          ];
        }),
      })),
    };
  });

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
  for (const costing of costWaterfallRecipes(recipes, ingredientsById))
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
  return result;
}

// Keep the catalog out of a single WASM allocation. Include dependencies in
// each calculation, but count their lines only when they are roots.
export function* costWaterfallRecipes(
  recipes: RecipeCostingInput[],
  ingredients: Record<string, RecipeCostingIngredient>,
) {
  const byId = keyBy(recipes, (r) => r.id);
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
      if (entry) inputs[id] = entry;
    }
    yield* computeRecipeCosting(
      roots,
      inputs,
      getRecipeIngredientName,
      keyBy(graph, (r) => r.id),
    ).values();
  }
}
