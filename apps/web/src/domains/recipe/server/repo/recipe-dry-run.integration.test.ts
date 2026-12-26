import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { toStoredTotals } from "@cubby/schemas/nutrition";
import { isEqual } from "es-toolkit";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { getRecipesForCosting, upsertRecipe } from "./crud";
import { RecipeCostingService } from "./recipe-costing";
import { selectActiveRecipeIdPage } from "./totals";

// One dry-run page shares one costing context: a recipe on the page that is
// also another's sub-recipe is not read again, and a page larger than one
// 50-recipe chunk reads ingredients once. Results match per-chunk costing.
describe("recipe.dryRunRecomputeTotals", () => {
  const ctx = withTestDb();

  it("reads one shared costing graph per page", async () => {
    const ingredients = await createIngredients(
      ctx.db,
      ["Synthetic flour", "Synthetic sugar", "Synthetic salt"],
      ctx.actor,
    );
    const base = await upsertRecipe(
      makeRecipeInput({
        name: "Synthetic base dough",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(ingredients[0]!.id, {
                amounts: [{ value: 2, unit: "cup" }],
              }),
            ],
          },
        ],
      }),
      ctx.db,
      ctx.actor,
    );
    for (let index = 0; index < 60; index++) {
      await upsertRecipe(
        makeRecipeInput({
          name: `Synthetic bake ${index}`,
          sections: [
            {
              name: "Main",
              ingredients: [
                {
                  type: "recipe",
                  recipeId: parseShortcodeFor("recipe", base.shortcode),
                  ingredientId: null,
                  amounts: [{ value: 1, unit: "batch" }],
                },
                ingredientRef(ingredients[1 + (index % 2)]!.id, {
                  amounts: [{ value: 1, unit: "tbsp" }],
                }),
              ],
            },
          ],
        }),
        ctx.db,
        ctx.actor,
      );
    }
    const costing = new RecipeCostingService(ctx.db, {
      findFoodsBatch: async (lookups) => lookups.map(() => null),
    });
    const { ids } = await selectActiveRecipeIdPage(ctx.db, { limit: 100 });

    // The per-chunk read and compute this page replaced, as the reference.
    const legacy = await withDatabaseOperationMetrics(async (metrics) => {
      const changed: string[] = [];
      for (let index = 0; index < ids.length; index += 50) {
        const recipes = await getRecipesForCosting(
          ctx.db,
          ids.slice(index, index + 50),
        );
        const totals = await costing.computeTotals(recipes);
        for (const row of recipes) {
          const computed = totals.get(row.id);
          if (
            computed &&
            !isEqual(row.storedTotals, toStoredTotals(computed.totals))
          )
            changed.push(row.id);
        }
      }
      return { changed, statements: metrics.queryCount };
    });
    const current = await withDatabaseOperationMetrics(async (metrics) => ({
      page: await costing.dryRunRecomputeTotals({ pageSize: 100 }),
      statements: metrics.queryCount,
    }));

    expect(current.page).toMatchObject({
      scanned: 61,
      total: 61,
      nextCursor: null,
      wouldChange: legacy.changed.length,
    });
    expect(legacy.changed.length).toBeGreaterThan(0);
    expect(current.page.changedRecipeIds).toEqual(legacy.changed);
    // One closure and ingredient read for the page; the shared base recipe is
    // already on the page, so the closure reads nothing more.
    expect(current.statements).toBeLessThan(legacy.statements);
    expect(current.statements).toBeLessThanOrEqual(20);

    // Once stored, the same figures are no change.
    await costing.recompute(ids);
    expect(
      await costing.dryRunRecomputeTotals({ pageSize: 100 }),
    ).toMatchObject({ scanned: 61, wouldChange: 0, changedRecipeIds: [] });
  });
});
