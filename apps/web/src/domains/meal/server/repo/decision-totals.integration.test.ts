import {
  buildNutrition,
  NUTRITION_TOTALS_CALCULATION_VERSION,
  toStoredTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { mealRecipe, product } from "~/server/db/schema";
import { derivedSink } from "~/server/generic/derived/repo/compute";
import {
  mergeCapturedWrites,
  readCapturedWrites,
} from "~/server/generic/derived/repo/write-capture";
import { catchUpDerivedPage } from "~/server/generic/derived/service/catch-up";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

import {
  commitMealRecipeDecisionTotals,
  enumerateStaleMealRecipeDecisionTotals,
  markMealRecipeDecisionTotalsStaleForWrite,
  MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
  prepareMealRecipeDecisionTotals,
} from "./decision-totals";

const publishedAt = new Date("2026-01-01T00:00:00Z");
const computed = withMacros({
  calculationVersion: NUTRITION_TOTALS_CALCULATION_VERSION,
  cost: {
    status: "complete",
    lower: 6,
    upper: null,
    coverage: { covered: 1, total: 1 },
  },
  nutrition: buildNutrition(() => ({
    status: "unavailable",
    reason: "no_data",
  })),
});

describe("meal recipe decision totals catch-up", () => {
  const ctx = withTestDb();

  it("invalidates substitutes for both ingredient links captured when a product moves", async () => {
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Fixture recipe",
    });
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-01-01",
    });
    const oldIngredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Original fixture ingredient",
    });
    const newIngredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "New fixture ingredient",
    });
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Moved fixture product",
      ingredientId: oldIngredient.id,
    });
    const published = await Promise.all(
      [oldIngredient, newIngredient].map((ingredient) =>
        insertAndReturn(ctx.db, mealRecipe, {
          mealId: meal.id,
          recipeId: recipe.id,
          scale: 1,
          decisions: {
            line: { substituteIngredientId: ingredient.shortcode },
          },
          decisionTotals: toStoredTotals(computed),
          decisionTotalsComputedAt: publishedAt,
        }),
      ),
    );

    await unwrapDb(ctx.db)
      .update(product)
      .set({ ingredientId: newIngredient.id })
      .where(eq(product.id, item.id));
    const captured = (await readCapturedWrites(ctx.db, 200)).filter(
      (row) => row.table === "Product" && (row.ids?.includes(item.id) ?? false),
    );
    const [write] = mergeCapturedWrites(captured).writes;
    expect(write?.previous?.ingredientId).toContain(oldIngredient.id);
    if (!write) throw new Error("Product move was not captured");
    expect(await markMealRecipeDecisionTotalsStaleForWrite(ctx.db, write)).toBe(
      2,
    );
    expect(
      await enumerateStaleMealRecipeDecisionTotals(ctx.db, null, 20),
    ).toEqual(published.map((entry) => entry.id).sort());

    const prepare = () =>
      prepareMealRecipeDecisionTotals(
        ctx.db,
        {
          computeTotalsWithDecisions: async (entries) =>
            new Map(entries.map((_, index) => [index, computed])),
        },
        published.map((entry) => entry.id),
      );
    const outdated = await prepare();
    expect(await markMealRecipeDecisionTotalsStaleForWrite(ctx.db, write)).toBe(
      2,
    );
    expect(await commitMealRecipeDecisionTotals(ctx.db, outdated)).toBe(0);
    expect(await commitMealRecipeDecisionTotals(ctx.db, await prepare())).toBe(
      2,
    );
    expect(
      await markMealRecipeDecisionTotalsStaleForWrite(
        ctx.db,
        { table: "Product", ids: [] },
        true,
      ),
    ).toBe(2);
  });

  it("publishes a legacy calculation once and leaves a missing result for the next catch-up", async () => {
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Fixture recipe",
    });
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-01-01",
    });
    const occurrence = (
      decisions: RecipeDecisions,
      decisionTotals: ReturnType<typeof toStoredTotals> | null,
    ) =>
      insertAndReturn(ctx.db, mealRecipe, {
        mealId: meal.id,
        recipeId: recipe.id,
        scale: 1,
        decisions,
        decisionTotals,
        decisionTotalsComputedAt: publishedAt,
      });
    const legacy = await occurrence(
      { changed: { excluded: false } },
      { ...toStoredTotals(computed), calculationVersion: 1 },
    );
    const missing = await occurrence({ missing: { optionIndex: 0 } }, null);
    await occurrence({ default: { subRecipeMode: "expand" } }, null);

    const claim: DirectPageClaim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: (work) => withTransactionDatabase(ctx.db, work),
    };
    const costing = {
      computeTotalsWithDecisions: vi.fn(
        async (entries: { decisions: RecipeDecisions }[]) =>
          new Map(
            entries.map(({ decisions }, i) => [
              i,
              decisions.changed ? computed : null,
            ]),
          ),
      ),
    };
    const publish = vi.fn(commitMealRecipeDecisionTotals);
    const computes = {
      [MEAL_RECIPE_DECISION_TOTALS_COMPUTE]: derivedSink({
        prepare: (db, ids) => prepareMealRecipeDecisionTotals(db, costing, ids),
        publish: (db, _ids, entries) => publish(db, entries),
      }),
    };
    const page = await catchUpDerivedPage(
      ctx.db,
      computes,
      { phase: "meal_recipe_decision_totals" },
      claim,
    );
    const commit = page.publish;
    if (!commit)
      throw new Error("Decision catch-up did not prepare publication");
    await claim.fenced(commit);
    await claim.fenced(commit);
    expect(await publish.mock.results[0]?.value).toBe(1);
    expect(await publish.mock.results[1]?.value).toBe(0);
    expect(
      await enumerateStaleMealRecipeDecisionTotals(ctx.db, null, 20),
    ).toEqual([missing.id]);
    expect(page.cursor).toMatchObject({ phase: "search" });
    await catchUpDerivedPage(ctx.db, computes, page.cursor, claim);
    expect(costing.computeTotalsWithDecisions).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[1][0]?.id).toBe(legacy.id);
  });
});
