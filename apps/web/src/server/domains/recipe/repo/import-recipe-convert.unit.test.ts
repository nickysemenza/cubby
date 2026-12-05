import type {
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vitest";

import { wasm } from "~/lib/wasm";
import type { Database } from "~/server/db";

import {
  type CookbookImportContext,
  cookbookRecipeToRecipeInput,
} from "./import-recipe-convert";

function syntheticCookbookRecipe(
  rawLines: string[],
  refsByIndex: Record<
    number,
    Array<{
      target_id: string;
      text: string;
      kind: "ingredient";
      method: "title";
    }>
  > = {},
): CookbookRecipe {
  return {
    id: "r1",
    kind: "recipe",
    title: "Synthetic Loaf",
    name: "Synthetic Loaf",
    meta: {
      description: [],
      recipe_yield: "Makes 1 loaf (800 g), serves 8",
      times: {},
      equipment: [],
    },
    notes: [],
    photos: [],
    span: { start: 0, end: 10, doc_path: "ch1.xhtml" },
    sections: [
      {
        name: null,
        ingredients: rawLines.map((raw, i) => ({
          raw,
          line: i + 1,
          confidence: "low",
          ...(refsByIndex[i] ? { refs: refsByIndex[i] } : {}),
          // Stale v2 snapshot that a newer WASM parser improves upon.
          parsed: {
            parser_version: "1.9.0",
            raw,
            items: [
              {
                name: "stale flour name",
                canonical_name: "stale flour name",
              },
            ],
            items_relation: "single",
            quantity: {
              kind: "measured",
              value: {
                equivalents: [
                  { terms: [{ measure: { unit: "cup", value: 99 } }] },
                ],
              },
            },
            modifier: "stale modifier",
            optional: false,
            usage: "normal",
            parse_notes: {
              confidence: "low",
              fell_back: true,
              unparsed_digit: false,
            },
          },
        })),
        steps: [{ text: "Bake until golden.", line: 10, refs: [] }],
      },
    ],
  } as unknown as CookbookRecipe;
}

describe("cookbookRecipeToRecipeInput", () => {
  it("persists v2 RecipeSectionIngredient fields, alternates, and yield, and re-parses when reparseIngredients is true", async () => {
    const recipe = syntheticCookbookRecipe([
      "1-2 cups (120 g) bread flour, sifted",
      "1 cup buttermilk or plain yogurt",
    ]);
    const extraction = {
      chapters: [{ title: "Breads", items: [recipe] }],
    } as unknown as CookbookExtraction;

    const freshCode = testShortcode("ingredient", "bread-flour");
    const staleCode = testShortcode("ingredient", "stale-flour");
    const buttermilkCode = testShortcode("ingredient", "buttermilk");
    const yogurtCode = testShortcode("ingredient", "plain-yogurt");
    const importCtx: CookbookImportContext = {
      titleToId: new Map(),
      extraction,
      ingredientIdByName: new Map([
        ["bread flour", freshCode],
        ["stale flour name", staleCode],
        ["buttermilk", buttermilkCode],
        ["plain yogurt", yogurtCode],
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
      parserVersion: "1.9.0",
      optional: false,
      usage: "normal",
      itemsRelation: "single",
    });
    expect(initial.yield).toMatchObject({
      value: 1,
      unit: "loaf",
      raw: "Makes 1 loaf (800 g), serves 8",
      servings: { min: 8 },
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
      parserVersion: wasm.parser_version(),
      densityQualifier: "sifted",
      itemsRelation: "single",
      usage: "normal",
    });
    expect(reparsed.sections[0]?.ingredients?.[0]?.amounts).toEqual([
      { value: 1, unit: "cup", upperValue: 2 },
      { value: 120, unit: "g" },
    ]);
    expect(reparsed.sections[0]?.ingredients?.[1]).toMatchObject({
      type: "ingredient",
      ingredientId: buttermilkCode,
      itemsRelation: "alternate",
      alternateIngredientIds: [yogurtCode],
    });
  });
});
