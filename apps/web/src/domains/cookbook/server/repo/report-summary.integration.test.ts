import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { householdDaysFromNow, householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { mealRecipe } from "~/server/db/schema";
import { makeCookbookExtraction } from "~/server/testing/repo.fixtures";

import { cookbookRecentRecipesSummary } from "./report-summary";

describe("a cookbook's recently cooked recipes", () => {
  const ctx = withTestDb();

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
