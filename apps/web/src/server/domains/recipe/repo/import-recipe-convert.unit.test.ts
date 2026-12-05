import type {
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vitest";

import type { Database } from "~/server/db";

import {
  type CookbookImportContext,
  cookbookRecipeToRecipeInput,
} from "./import-recipe-convert";

function syntheticCookbookRecipe(raw: string): CookbookRecipe {
  return {
    id: "r1",
    name: "Synthetic Loaf",
    meta: {
      description: [],
      recipe_yield: "1 loaf",
      times: {},
      equipment: [],
    },
    notes: [],
    photos: [],
    sections: [
      {
        name: null,
        ingredients: [
          {
            raw,
            // Stale snapshot that a newer WASM parser improves upon.
            parsed: {
              name: "stale flour name",
              amounts: [{ unit: "cup", value: 99 }],
              modifier: "stale modifier",
              usage: "normal",
              parse_notes: {
                confidence: "low",
                fell_back: true,
                unparsed_digit: false,
              },
            },
          },
        ],
        steps: [{ text: "Bake until golden." }],
      },
    ],
  } as unknown as CookbookRecipe;
}

describe("cookbookRecipeToRecipeInput", () => {
  it("re-parses raw ingredient lines via WASM when reparseIngredients is true", async () => {
    const recipe = syntheticCookbookRecipe(
      "1-2 cups (120 g) bread flour, sifted",
    );
    const extraction = {
      chapters: [{ title: "Breads", items: [recipe] }],
    } as unknown as CookbookExtraction;

    const freshCode = testShortcode("ingredient", "bread-flour");
    const staleCode = testShortcode("ingredient", "stale-flour");
    const importCtx: CookbookImportContext = {
      titleToId: new Map(),
      extraction,
      ingredientIdByName: new Map([
        ["bread flour", freshCode],
        ["stale flour name", staleCode],
      ]),
    };

    const initial = await cookbookRecipeToRecipeInput(
      recipe,
      "Breads",
      {} as Database,
      importCtx,
    );
    expect(initial.sections[0]?.ingredients?.[0]).toMatchObject({
      type: "ingredient",
      ingredientId: staleCode,
      amounts: [{ value: 99, unit: "cup" }],
      modifier: "stale modifier",
    });

    const reparsed = await cookbookRecipeToRecipeInput(
      recipe,
      "Breads",
      {} as Database,
      importCtx,
      { reparseIngredients: true },
    );
    expect(reparsed.sections[0]?.ingredients?.[0]).toMatchObject({
      type: "ingredient",
      ingredientId: freshCode,
      rawLine: "1-2 cups (120 g) bread flour, sifted",
      modifier: "sifted",
    });
    expect(reparsed.sections[0]?.ingredients?.[0]?.amounts).toEqual([
      { value: 1, unit: "cup", upperValue: 2 },
      { value: 120, unit: "g" },
    ]);
  });
});
