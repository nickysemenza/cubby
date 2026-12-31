import type {
  CookbookId,
  IngredientId,
  RecipeId,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
/**
 * Recipe analytics and query operations.
 * Ingredient co-occurrence, tags, and other analytics.
 */
import type {
  IngredientCooccurrence,
  IngredientEdge,
  IngredientNode,
} from "@cubby/schemas/ingredient-cooccurrence";
import {
  type IngredientUsage,
  recipeSharePercent,
} from "@cubby/schemas/ingredient-usage";
import type { RecipePreviousCooksOut } from "@cubby/schemas/recipe";
import type {
  RecipeDepEdge,
  RecipeDependencyGraph,
  RecipeDepNode,
} from "@cubby/schemas/recipe-dependency-graph";
import { and, desc, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { mealTitleSql } from "~/domains/meal/server/repo/meal-title";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { cookbook, meal, mealRecipe, recipe } from "~/server/db/schema";

/**
 * Get ingredient co-occurrence data for building a network graph.
 * Returns ingredients as nodes and edges between ingredients that appear together in recipes.
 */
export const getIngredientCooccurrence = async (
  db: Database,
  minEdgeWeight: number = 2,
): Promise<IngredientCooccurrence> => {
  const dbClient = getDb(db);

  // Limit the graph source to recent recipes to bound the query.
  const recipes = await getRelationalDb(dbClient).query.recipe.findMany({
    where: {
      RAW: (table: PgTable) => relationalSql(table, notDeleted(recipe)),
    },
    orderBy: (table: PgTable) =>
      [desc(recipe.updatedAt)]
        .flat()
        .map((value) => relationalSql(table, value)),
    limit: 500,
    with: {
      sections: {
        // Exclude soft-deleted sections/usages so the cooccurrence counts don't
        // include ingredients that were removed from these (live) recipes.
        with: {
          ingredients: {
            // Only the nested ingredient's id/name is read below — never
            // a line-level column (rawLine, amounts). Drop all RSI columns so the
            // ~thousands of joined lines don't marshal the heavy rawLine/amounts
            // back through Hyperdrive; Drizzle still pulls the FK to hydrate the
            // relation.
            columns: {},
            with: {
              ingredient: {
                columns: {
                  id: true,
                  shortcode: true,
                  name: true,
                },
              },
            },
          },
        },
      },
    },
  });

  const ingredientRecipeCount = new Map<string, number>();
  const ingredientNames = new Map<string, string>();
  const ingredientShortcodes = new Map<string, string>();
  const recipeIngredients = new Map<string, Set<string>>();

  const collectRecipeIngredients = (r: (typeof recipes)[number]) => {
    const ingredientIds = new Set<string>();
    for (const section of r.sections) {
      for (const si of section.ingredients) {
        if (si.ingredient) {
          ingredientIds.add(si.ingredient.id);
          ingredientNames.set(si.ingredient.id, si.ingredient.name);
          ingredientShortcodes.set(si.ingredient.id, si.ingredient.shortcode);
        }
      }
    }

    for (const ingId of ingredientIds) {
      ingredientRecipeCount.set(
        ingId,
        (ingredientRecipeCount.get(ingId) ?? 0) + 1,
      );
    }

    if (ingredientIds.size > 0) {
      recipeIngredients.set(r.id, ingredientIds);
    }
  };
  for (const r of recipes) collectRecipeIngredients(r);

  const cooccurrence = new Map<
    string,
    {
      count: number;
      recipes: Array<{ id: string; shortcode: string; name: string }>;
    }
  >();

  const recipeNames = new Map<string, string>();
  const recipeShortcodes = new Map<string, string>();
  for (const r of recipes) {
    recipeNames.set(r.id, r.name);
    recipeShortcodes.set(r.id, r.shortcode);
  }

  const recordRecipeCooccurrence = (
    recipeId: string,
    ingredientIds: Set<string>,
  ) => {
    const ids = Array.from(ingredientIds);
    const recipeName = recipeNames.get(recipeId) ?? "Unknown";
    const recipeShortcode = recipeShortcodes.get(recipeId);
    if (!recipeShortcode) {
      throw new Error(
        `Recipe cooccurrence is missing shortcode for ${recipeId}`,
      );
    }
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const key = [ids[i], ids[j]]
          .sort((a, b) => String(a).localeCompare(String(b)))
          .join("|");
        const existing = cooccurrence.get(key) ?? { count: 0, recipes: [] };
        existing.count += 1;
        existing.recipes.push({
          id: recipeId,
          shortcode: recipeShortcode,
          name: recipeName,
        });
        cooccurrence.set(key, existing);
      }
    }
  };
  for (const [recipeId, ingredientIds] of recipeIngredients) {
    recordRecipeCooccurrence(recipeId, ingredientIds);
  }

  const ingredientsWithEdges = new Set<string>();
  const edges: IngredientEdge[] = [];

  function shortcodeForIngredientId(id: string) {
    const shortcode = ingredientShortcodes.get(id);
    if (!shortcode) {
      throw new Error(`Ingredient graph is missing shortcode for ${id}`);
    }
    return parseShortcodeFor("ingredient", shortcode);
  }

  const appendEdge = (
    key: string,
    data: typeof cooccurrence extends Map<string, infer T> ? T : never,
  ) => {
    if (data.count < minEdgeWeight) return;
    const [source, target] = key.split("|");
    if (!source || !target) {
      throw new Error(`Malformed ingredient edge key: ${key}`);
    }
    edges.push({
      source: shortcodeForIngredientId(source),
      target: shortcodeForIngredientId(target),
      weight: data.count,
      recipes: data.recipes.map((r) => ({
        id: parseShortcodeFor("recipe", r.shortcode),
        name: r.name,
      })),
    });
    ingredientsWithEdges.add(source);
    ingredientsWithEdges.add(target);
  };
  for (const [key, data] of cooccurrence) appendEdge(key, data);

  const nodes: IngredientNode[] = [];
  for (const id of ingredientsWithEdges) {
    nodes.push({
      id: shortcodeForIngredientId(id),
      name: ingredientNames.get(id) ?? "Unknown",
      recipeCount: ingredientRecipeCount.get(id) ?? 0,
    });
  }

  nodes.sort((a, b) => b.recipeCount - a.recipeCount);

  return { nodes, edges };
};

const getCookbookNameMap = async (
  db: Database,
): Promise<Map<CookbookId, { name: string; shortcode: string }>> => {
  const rows = await getDb(db)
    .select({
      id: cookbook.id,
      shortcode: cookbook.shortcode,
      name: cookbook.name,
    })
    .from(cookbook)
    .where(notDeleted(cookbook));
  return new Map(
    rows.map((c) => [c.id, { name: c.name, shortcode: c.shortcode }]),
  );
};

/**
 * Build the recipe-as-ingredient dependency graph. Each edge is parent → sub
 * ("uses / depends on"): a recipe with a line whose `subRecipeId` names
 * another recipe. Optionally scoped to one cookbook — sub-recipes that
 * fall outside that cookbook are still emitted as `external` nodes so their
 * inbound edge isn't dangling.
 */
export const getRecipeDependencyGraph = async (
  db: Database,
  cookbookId?: CookbookId,
): Promise<RecipeDependencyGraph> => {
  const dbClient = getDb(db);
  const cookbookNames = await getCookbookNameMap(db);
  const nameFor = (id: CookbookId | null) =>
    id ? (cookbookNames.get(id)?.name ?? null) : null;
  const shortcodeFor = (id: CookbookId | null) => {
    const shortcode = id ? cookbookNames.get(id)?.shortcode : undefined;
    return shortcode ? parseShortcodeFor("cookbook", shortcode) : null;
  };

  const recipes = await getRelationalDb(dbClient).query.recipe.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          cookbookId
            ? and(notDeleted(recipe), eq(recipe.cookbookId, cookbookId))
            : notDeleted(recipe),
        ),
    },
    columns: { id: true, shortcode: true, name: true, cookbookId: true },
    with: {
      sections: {
        // Exclude soft-deleted sections/usages so removed sub-recipe links
        // don't produce phantom edges (matches getIngredientCooccurrence).
        with: {
          ingredients: {
            // Only the sub-recipe link is read — drop the heavy RSI line
            // columns (rawLine, amounts) from the marshalled payload.
            columns: { subRecipeId: true },
          },
        },
      },
    },
  });

  const nodes = new Map<string, RecipeDepNode>();
  for (const r of recipes) {
    nodes.set(r.id, {
      id: parseShortcodeFor("recipe", r.shortcode),
      name: r.name,
      cookbookId: shortcodeFor(r.cookbookId),
      cookbookName: nameFor(r.cookbookId),
      external: false,
    });
  }

  const edges: Array<{ source: string; target: string }> = [];
  const externalSubIds = new Set<string>();
  for (const r of recipes) {
    const seen = new Set<string>();
    for (const section of r.sections) {
      for (const si of section.ingredients) {
        const subId = si.subRecipeId;
        if (!subId || seen.has(subId)) continue;
        seen.add(subId);
        edges.push({ source: r.id, target: subId });
        if (!nodes.has(subId)) externalSubIds.add(subId);
      }
    }
  }

  // Resolve names for sub-recipes outside the current scope (cookbook filter).
  if (externalSubIds.size > 0) {
    const externals = await dbClient
      .select({
        id: recipe.id,
        shortcode: recipe.shortcode,
        name: recipe.name,
        cookbookId: recipe.cookbookId,
      })
      .from(recipe)
      .where(
        and(
          notDeleted(recipe),
          inArray(
            recipe.id,
            [...externalSubIds].map((id) => parseEntityId("recipe", id)),
          ),
        ),
      );
    for (const e of externals) {
      nodes.set(e.id, {
        id: parseShortcodeFor("recipe", e.shortcode),
        name: e.name,
        cookbookId: shortcodeFor(e.cookbookId),
        cookbookName: nameFor(e.cookbookId),
        external: true,
      });
    }
  }

  // Drop edges whose target couldn't be resolved (e.g. soft-deleted sub-recipe).
  const resolved: RecipeDepEdge[] = edges.flatMap((e) => {
    const source = nodes.get(e.source)?.id;
    const target = nodes.get(e.target)?.id;
    return source && target ? [{ source, target }] : [];
  });
  return { nodes: [...nodes.values()], edges: resolved };
};

/**
 * Count how many distinct recipes use each ingredient, optionally scoped to
 * one cookbook. Excludes sub-recipe lines and soft-deleted ingredients. Rows
 * are sorted most-used first.
 */
export const getIngredientUsage = async (
  db: Database,
  cookbookId?: CookbookId,
): Promise<IngredientUsage> => {
  const dbClient = getDb(db);
  const recipes = await getRelationalDb(dbClient).query.recipe.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          cookbookId
            ? and(notDeleted(recipe), eq(recipe.cookbookId, cookbookId))
            : notDeleted(recipe),
        ),
    },
    columns: { id: true },
    with: {
      sections: {
        // Exclude soft-deleted sections/usages so usage counts don't include
        // ingredients removed from these live recipes (matches cooccurrence).
        with: {
          ingredients: {
            // Only si.ingredient is read — drop the heavy RSI line columns
            // (rawLine, amounts) from the marshalled payload.
            columns: {},
            with: {
              ingredient: {
                columns: {
                  id: true,
                  shortcode: true,
                  name: true,
                  aliases: true,
                  usuallyOnHand: true,
                  deletedAt: true,
                },
              },
            },
          },
        },
      },
    },
  });

  const recipeCount = new Map<IngredientId, number>();
  const ingredientsById = new Map<
    IngredientId,
    {
      shortcode: string;
      name: string;
      aliases: string[];
      usuallyOnHand: boolean;
    }
  >();
  for (const r of recipes) {
    const ids = new Set<IngredientId>();
    for (const section of r.sections) {
      for (const si of section.ingredients) {
        const ing = si.ingredient;
        // Live ingredients only — skip sub-recipe lines + deleted rows.
        if (ing && !ing.deletedAt) {
          ids.add(ing.id);
          ingredientsById.set(ing.id, {
            shortcode: ing.shortcode,
            name: ing.name,
            aliases: ing.aliases ?? [],
            usuallyOnHand: ing.usuallyOnHand,
          });
        }
      }
    }
    for (const id of ids) {
      recipeCount.set(id, (recipeCount.get(id) ?? 0) + 1);
    }
  }

  const rows = [...recipeCount.entries()]
    .map(([ingredientId, count]) => {
      const info = ingredientsById.get(ingredientId);
      return {
        ingredientId: parseShortcodeFor("ingredient", info?.shortcode ?? ""),
        name: info?.name ?? "Unknown",
        aliases: info?.aliases ?? [],
        usuallyOnHand: info?.usuallyOnHand ?? false,
        recipeCount: count,
        sharePercent: recipeSharePercent(count, recipes.length),
      };
    })
    .sort((a, b) => b.recipeCount - a.recipeCount);

  return { rows, totalRecipes: recipes.length };
};

/**
 * Get all unique tags used across recipes.
 * Used for tag autocomplete suggestions. Excludes soft-deleted recipes.
 */
export const getAllTags = async (db: Database): Promise<string[]> => {
  const dbClient = getDb(db);

  const recipesWithTags = await dbClient
    .select({ tags: recipe.tags })
    .from(recipe)
    .where(notDeleted(recipe));

  const tagSet = new Set<string>();
  for (const r of recipesWithTags) {
    if (r.tags) {
      for (const tag of r.tags) {
        tagSet.add(tag);
      }
    }
  }

  return Array.from(tagSet).sort();
};

/**
 * Recent genuine cooks for one recipe (past/today meals or occurrences with
 * recorded yield or cook notes), newest first.
 */
export const getRecipePreviousCooks = async (
  db: Database,
  recipeId: RecipeId,
  recipeCode: RecipeShortcode,
  limit = 5,
): Promise<RecipePreviousCooksOut> => {
  const dbClient = getDb(db);
  const today = householdLocalDate(new Date());
  const rows = await dbClient
    .select({
      mealRecipeId: mealRecipe.id,
      mealShortcode: meal.shortcode,
      mealName: mealTitleSql(),
      date: meal.date,
      scale: mealRecipe.scale,
      actualYieldGrams: mealRecipe.actualYieldGrams,
      estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
      yieldDetails: mealRecipe.yieldDetails,
      cookNote: mealRecipe.cookNote,
      sharedGrams: mealRecipe.sharedGrams,
      closedAt: mealRecipe.closedAt,
    })
    .from(mealRecipe)
    .innerJoin(meal, and(eq(mealRecipe.mealId, meal.id), notDeleted(meal)))
    .where(
      and(
        eq(mealRecipe.recipeId, recipeId),
        notDeleted(mealRecipe),
        or(
          lte(meal.date, today),
          isNotNull(mealRecipe.actualYieldGrams),
          isNotNull(mealRecipe.cookNote),
          isNotNull(mealRecipe.yieldDetails),
        ),
      ),
    )
    .orderBy(desc(meal.date), desc(mealRecipe.updatedAt))
    .limit(limit);

  return {
    recipeId: recipeCode,
    items: rows.map((row) => ({
      mealRecipeId: row.mealRecipeId,
      mealId: parseShortcodeFor("meal", row.mealShortcode),
      mealName: row.mealName,
      date: row.date,
      scale: row.scale,
      actualYieldGrams: row.actualYieldGrams,
      estimatedYieldGrams: row.estimatedYieldGrams,
      yieldDetails: row.yieldDetails,
      cookNote: row.cookNote,
      sharedGrams: row.sharedGrams,
      closedAt: row.closedAt,
    })),
  };
};
