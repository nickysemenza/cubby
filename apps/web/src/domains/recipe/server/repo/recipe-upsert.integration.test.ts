import type { RecipeCreateInput } from "@cubby/schemas/entity-contracts/recipe";
import { buildNutrition } from "@cubby/schemas/nutrition";
import { asc, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { withMoneyLock } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
  makeCookbookExtraction,
} from "~/server/testing/repo.fixtures";

import {
  getRecipesForCosting,
  readRecipeById,
  upsertRecipe,
  upsertCookbookRecipe,
} from "./crud";
import { upsertImportRecipe } from "./import-recipe-convert";
import { RecipeCostingService } from "./recipe-costing";
import { commitRecipeTotals } from "./totals";

describe("upsertRecipe", () => {
  const ctx = withTestDb();

  let testIngredients: { id: string; name: string }[] = [];
  beforeEach(async () => {
    testIngredients = await createIngredients(
      ctx.db,
      ["Test Ingredient 1", "Test Ingredient 2", "Test Ingredient 3"],
      ctx.actor,
    );
  });

  const getMockRecipeInput = (): RecipeCreateInput =>
    makeRecipeInput({
      name: "Test Recipe Direct",
      url: "https://example.com/recipe",
      sections: [
        {
          instructions: [
            { instruction: "Mix ingredients" },
            { instruction: "Bake for 30 minutes" },
          ],
          ingredients: [
            ingredientRef(testIngredients[0]!.id, {
              amounts: [{ value: 2, unit: "cups" }],
            }),
            ingredientRef(testIngredients[1]!.id, {
              amounts: [{ value: 1, unit: "cup" }],
            }),
          ],
        },
      ],
    });

  it("rejects duplicate cookbook source IDs and preserves both stored recipes", async () => {
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic cookbook",
      rawJson: makeCookbookExtraction(),
      sourceLabel: "synthetic.epub",
    });
    const db = getDb(ctx.db);
    for (const name of ["Stored Soup", "Stored Stew"]) {
      await insertFieldsFixture(ctx.db, "recipe", {
        name,
        cookbookId: book.id,
        cookbookSourceRecipeId: "repeated-source-id",
      });
    }
    await expect(
      upsertCookbookRecipe(
        getMockRecipeInput(),
        {
          id: book.id,
          name: "Synthetic cookbook",
          sourceRecipeId: "repeated-source-id",
        },
        ctx.db,
        ctx.actor,
      ),
    ).rejects.toThrow("More than one live recipe matches");
    const rows = await db
      .select({ name: recipe.name })
      .from(recipe)
      .where(eq(recipe.cookbookId, book.id))
      .orderBy(asc(recipe.name));
    expect(rows).toEqual([{ name: "Stored Soup" }, { name: "Stored Stew" }]);
  });

  it("serializes concurrent cookbook upserts carrying sourceRecipeId against title-only locks", async () => {
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic Lock Cookbook",
      rawJson: makeCookbookExtraction(),
      sourceLabel: "synthetic-lock.epub",
    });
    const title = "Synthetic Shared Lock Tart";
    const legacy = await insertFieldsFixture(ctx.db, "recipe", {
      name: title,
      cookbookId: book.id,
      cookbookSourceRecipeId: null,
    });

    // Hold the title advisory lock inside a concurrent title-only transaction
    // while a sourceRecipeId + legacyRecipeId upsert starts; both must acquire
    // the shared title lock so the second caller waits and updates the same row.
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const titleLock = `cookbook-recipe:${book.id}:title:synthetic shared lock tart`;
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${titleLock}::text, 0))`,
          );
          markWinnerReady();
          await releaseSignal;
          return legacy.id;
        }),
      loser: () =>
        upsertCookbookRecipe(
          makeRecipeInput({
            name: title,
            sections: [
              {
                name: "Base",
                ingredients: [
                  ingredientRef(testIngredients[0]!.id, {
                    amounts: [{ value: 1, unit: "cup" }],
                  }),
                ],
                instructions: [{ instruction: "Bake until golden" }],
              },
            ],
          }),
          {
            id: book.id,
            name: "Synthetic Lock Cookbook",
            sourceRecipeId: "src-lock-1",
            legacyRecipeId: legacy.id,
          },
          ctx.db,
          ctx.actor,
        ),
    });

    expect(loser.id).toBe(winner);
    const rows = await getDb(ctx.db)
      .select({
        id: recipe.id,
        cookbookSourceRecipeId: recipe.cookbookSourceRecipeId,
      })
      .from(recipe)
      .where(eq(recipe.cookbookId, book.id));
    expect(rows).toEqual([
      { id: legacy.id, cookbookSourceRecipeId: "src-lock-1" },
    ]);
  });

  it("can be called multiple times without conflicts", async () => {
    const firstRun = await upsertRecipe(
      getMockRecipeInput(),
      ctx.db,
      ctx.actor,
    );
    const secondRun = await upsertRecipe(
      getMockRecipeInput(),
      ctx.db,
      ctx.actor,
    );
    const thirdRun = await upsertRecipe(
      getMockRecipeInput(),
      ctx.db,
      ctx.actor,
    );

    expect(secondRun.id).toBe(firstRun.id);
    expect(thirdRun.id).toBe(firstRun.id);

    const allRecipes = await getDb(ctx.db)
      .select()
      .from(recipe)
      .where(eq(recipe.name, "Test Recipe Direct"));

    expect(allRecipes).toHaveLength(1);
    // Relation counts carry reference metadata but remain numbers during page-fact hydration.
    expect(await readRecipeById(ctx.db, firstRun.id)).toMatchObject({
      id: firstRun.shortcode,
      name: "Test Recipe Direct",
    });
  });

  it("recovers from a concurrent create race instead of 500ing", async () => {
    // Cross-request race, deterministically forced (the createRecipe arm of
    // runWithConflictRecovery): a "winner" txn inserts the same-named recipe and
    // holds its lock open while our upsert runs. Our upsert's SELECT misses
    // (winner uncommitted), createRecipe's INSERT blocks on the lock; once the
    // winner commits, that INSERT raises a unique violation that aborts
    // createRecipe's own txn. runWithConflictRecovery must then re-SELECT the
    // committed winner and update it, not 500.
    const name = "Race Recipe";

    const { winner: winnerId, loser: result } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const row = await insertPayloadWithIdentity(tx, recipe, "recipe", {
            name,
            shortcode: "RCP-7K9M",
            sourceType: "Website",
            sourceUrl: "https://example.com/winner",
            sourceLabel: null,
          });
          markWinnerReady();
          await releaseSignal; // hold the txn (and its lock) open
          return row.id;
        }),
      loser: () =>
        upsertRecipe(
          makeRecipeInput({ name, url: "https://example.com/loser" }),
          ctx.db,
          ctx.actor,
        ),
    });

    // The upsert recovered onto the winner's row — no throw, no duplicate.
    expect(result.id).toBe(winnerId);
    const allRecipes = await getDb(ctx.db)
      .select()
      .from(recipe)
      .where(eq(recipe.name, name));
    expect(allRecipes).toHaveLength(1);
  });

  it("preserves section order, empty arrays, and ingredient provenance", async () => {
    const input = makeRecipeInput({
      name: "Provenance Recipe",
      sections: [
        {
          name: "Batter",
          ingredients: [
            ingredientRef(testIngredients[0]!.id, {
              amounts: [{ value: 2, unit: "cups" }],
              rawLine: "2 cups flour, sifted",
              modifier: "sifted",
            }),
          ],
        },
        {
          name: "Bake",
          instructions: [{ instruction: "Bake until set" }],
        },
      ],
    });

    const { id } = await upsertRecipe(input, ctx.db, ctx.actor);
    const sections = await getRelationalDb(ctx.db).query.recipeSection.findMany(
      {
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(recipeSection.recipeId, id)),
        },
        orderBy: (table: PgTable) =>
          [[asc(recipeSection.sortOrder)]]
            .flat()
            .map((value) => relationalSql(table, value)),
        with: { ingredients: true },
      },
    );

    expect(sections.map((s) => s.name)).toEqual(["Batter", "Bake"]);
    expect(sections[0]!.instructions).toEqual([]);
    expect(sections[1]!.instructions).toEqual([{ text: "Bake until set" }]);
    expect(sections[1]!.ingredients).toEqual([]);

    const [row] = await getDb(ctx.db)
      .select()
      .from(recipeSectionIngredient)
      .where(eq(recipeSectionIngredient.recipeSectionId, sections[0]!.id));

    expect(row?.rawLine).toBe("2 cups flour, sifted");
    expect(row?.modifier).toBe("sifted");
    expect(row?.sortOrder).toBe(0);
  });

  it("never deadlocks a plain import with a fenced one of the same page", async () => {
    const page = {
      meta: { title: "Synthetic Contended Soup" },
      url: "https://recipes.example.test/soup",
      sections: [{ ingredients: [], instructions: ["Simmer"] }],
    };
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withMoneyLock(ctx.db, async (tx) => {
          markWinnerReady();
          await releaseSignal;
          return upsertImportRecipe(page, tx, ctx.actor, {
            beforeWrite: async () => undefined,
          });
        }),
      loser: () => upsertImportRecipe(page, ctx.db, ctx.actor),
    });
    expect(loser.id).toBe(winner.id);
  });

  it("pages dryRunRecomputeTotals across active recipes via keyset cursor and rejects bad cursors", async () => {
    const created = await Promise.all(
      ["Dry Run Alpha", "Dry Run Beta", "Dry Run Gamma"].map((name) =>
        upsertRecipe(
          makeRecipeInput({
            name,
            sections: [
              {
                name: "Main",
                ingredients: [
                  ingredientRef(testIngredients[0]!.id, {
                    amounts: [{ value: 1, unit: "cup" }],
                  }),
                ],
              },
            ],
          }),
          ctx.db,
          ctx.actor,
        ),
      ),
    );

    const costingGraphs = await getRecipesForCosting(
      ctx.db,
      created.map((r) => r.id),
    );
    expect(costingGraphs).toHaveLength(3);

    const costing = new RecipeCostingService(ctx.db, {
      findFoodsBatch: async (lookups) => lookups.map(() => null),
    });
    const page1 = await costing.dryRunRecomputeTotals({ pageSize: 2 });
    expect(page1.total).toBe(3);
    expect(page1.scanned).toBe(2);
    expect(page1.pageSize).toBe(2);
    expect(page1.nextCursor).toBeTypeOf("string");

    const page2 = await costing.dryRunRecomputeTotals({
      cursor: page1.nextCursor ?? undefined,
      pageSize: 2,
    });
    expect(page2.total).toBe(3);
    expect(page2.scanned).toBe(1);
    expect(page2.nextCursor).toBeNull();
    expect(page1.wouldChange + page2.wouldChange).toBe(3);
    expect(
      new Set([...page1.changedRecipeIds, ...page2.changedRecipeIds]),
    ).toEqual(new Set(created.map((r) => r.shortcode)));

    await expect(
      costing.dryRunRecomputeTotals({ cursor: "rcp_dry_run_not_valid" }),
    ).rejects.toMatchObject({ reason: "INVALID_LIST_INPUT" });
  });

  it("keeps the base publication out of a decision preview's drift comparison", async () => {
    const created = await upsertRecipe(getMockRecipeInput(), ctx.db, ctx.actor);
    const [graph] = await getRecipesForCosting(ctx.db, [created.id]);
    const line = graph?.sections[0]?.ingredients[0];
    if (!line) throw new Error("Fixture recipe is missing its ingredient");
    await commitRecipeTotals(ctx.db, {
      updates: [
        {
          id: created.id,
          totals: {
            cost: {
              status: "complete",
              lower: 42,
              upper: null,
              coverage: { covered: 1, total: 1 },
            },
            nutrition: buildNutrition(() => ({
              status: "unavailable",
              reason: "no_data",
            })),
          },
        },
      ],
      freshOnlyIds: [],
    });

    const costing = new RecipeCostingService(ctx.db, {
      findFoodsBatch: async (lookups) => lookups.map(() => null),
    });
    const base = await costing.explainRecipe(created.id);
    const preview = await costing.explainRecipe(created.id, {
      [line.id]: { excluded: true },
    });

    expect(base.persisted.totals?.cost).toMatchObject({ lower: 42 });
    expect(base.drift.cost).toBe(true);
    expect(preview.persisted.totals).toBeNull();
    expect(preview.drift.cost).toBe(false);
    expect(Object.values(preview.drift.nutrition)).not.toContain(true);
  });
});
