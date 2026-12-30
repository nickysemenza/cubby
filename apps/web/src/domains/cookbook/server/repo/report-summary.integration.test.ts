import { cookbookRunReportSchema } from "@cubby/schemas/cookbook";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { householdDaysFromNow, householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { mealRecipe } from "~/server/db/schema";
import { makeCookbookExtraction } from "~/server/testing/repo.fixtures";

import { prepareCookbookReprocessing } from "./cookbook";
import { cookbookExtractionReport } from "./report-cookbook";
import { cookbookRecentRecipesSummary } from "./report-summary";

const sourceRecipe = (id: string, name: string) => ({
  id,
  kind: "recipe" as const,
  title: name,
  name,
  meta: { description: [], times: {}, equipment: [] },
  notes: [],
  photos: [],
  span: { start: 0, end: 10, doc_path: "ch1.xhtml" },
  sections: [],
});

describe("a cookbook's recently cooked recipes", () => {
  const ctx = withTestDb();

  it("distinguishes unknown historical pricing coverage from confirmed unpriced calls", async () => {
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic cookbook with historical report",
      rawJson: makeCookbookExtraction(),
      sourceLabel: "synthetic.epub",
      report: cookbookRunReportSchema.parse({
        run_id: "synthetic",
        started_at: "2026-01-01T00:00:00Z",
        finished_at: "2026-01-01T00:00:01Z",
        wall_ms: 1_000,
        incomplete: false,
        cancelled: false,
        total_cost_usd: 0,
        cost_complete: false,
        calls: [{ model: "synthetic", cost_usd: 0 }],
        crosscheck: { nav_titles: 0, matched: 0, missing: [], phantom: [] },
      }),
    });
    const blocks = await cookbookExtractionReport(ctx.db, book.id);
    expect(blocks).toContainEqual({
      kind: "note",
      text: "The stored report does not establish complete charged pricing coverage.",
    });
    const stats = blocks.find((block) => block.kind === "stats");
    expect(
      stats?.figures.find((figure) => figure.label === "Charged cost"),
    ).toMatchObject({ text: expect.stringContaining("coverage unknown") });
  });

  it("holds ambiguous stored recipes outside the reprocess and extra lists", async () => {
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic cookbook",
      rawJson: makeCookbookExtraction([
        sourceRecipe("legacy-a", "Legacy Soup"),
        sourceRecipe("legacy-b", " LEGACY SOUP "),
        sourceRecipe("duplicate", "Duplicate Soup"),
        sourceRecipe("safe", "Stored Stew"),
        sourceRecipe("extra", "Unimported Pie"),
      ]),
      sourceLabel: "synthetic.epub",
    });
    for (const [name, sourceId] of [
      ["Legacy Soup", null],
      ["Duplicate Soup", "duplicate"],
      ["Duplicate Soup Alternate", "duplicate"],
      ["Stored Stew", "safe"],
    ] as const) {
      await insertFieldsFixture(ctx.db, "recipe", {
        name,
        cookbookId: book.id,
        cookbookSourceRecipeId: sourceId,
      });
    }
    const selection = await prepareCookbookReprocessing(ctx.db, book.id);
    expect(selection.recipes.map(({ recipe }) => recipe.id)).toEqual(["safe"]);
    expect(selection.importableExtras).toEqual(["Unimported Pie"]);
    expect(selection.importContext.sourceToId?.has("duplicate")).toBe(false);
  });

  it("rejects duplicate extraction recipe IDs before selecting stored recipes for reprocessing", async () => {
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic cookbook",
      rawJson: makeCookbookExtraction([
        sourceRecipe("same-source", "First Soup"),
        sourceRecipe("same-source", "Second Soup"),
      ]),
      sourceLabel: "synthetic.epub",
    });
    await insertFieldsFixture(ctx.db, "recipe", {
      name: "Stored Soup",
      cookbookId: book.id,
      cookbookSourceRecipeId: "same-source",
    });
    await expect(prepareCookbookReprocessing(ctx.db, book.id)).rejects.toThrow(
      'duplicate recipe ID "same-source"',
    );
  });

  it("counts today's cooking, not planned or leftover meals", async () => {
    const today = householdLocalDate();
    const later = householdDaysFromNow(2);
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic cookbook",
      rawJson: makeCookbookExtraction(),
      sourceLabel: "synthetic.epub",
    });
    const serve = async (
      name: string,
      meals: { date: string; mealKind: "cooked" | "leftovers" }[],
    ) => {
      const recipe = await insertFieldsFixture(ctx.db, "recipe", {
        name,
        cookbookId: book.id,
      });
      for (const fields of meals) {
        const meal = await insertFieldsFixture(ctx.db, "meal", fields);
        await insertAndReturn(ctx.db, mealRecipe, {
          mealId: meal.id,
          recipeId: recipe.id,
          scale: 1,
        });
      }
    };
    await serve("Cooked soup", [
      { date: today, mealKind: "cooked" },
      { date: later, mealKind: "cooked" },
    ]);
    await serve("Planned stew", [{ date: later, mealKind: "cooked" }]);
    await serve("Leftover pie", [{ date: today, mealKind: "leftovers" }]);

    const [block] = await cookbookRecentRecipesSummary(ctx.db, book.shortcode);
    expect(block).toMatchObject({
      totalCount: 1,
      rows: [
        {
          title: "Cooked soup",
          trailing: "1 meal",
          time: { kind: "date", value: today },
        },
      ],
    });
  });
});
