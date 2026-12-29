import type {
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import { entityRefKey } from "@cubby/schemas/entity";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it, vi } from "vite-plus/test";

import { wasm } from "~/lib/wasm";
import type { Database } from "~/server/db";
import * as shortcodeResolver from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  type CookbookImportContext,
  indexCookbookRecipeSources,
  cookbookRecipeToRecipeInput as convertBookRecipe,
} from "./import-recipe-convert";

const cookbookRecipeToRecipeInput = (
  item: Parameters<typeof convertBookRecipe>[0],
  chapter: Parameters<typeof convertBookRecipe>[1],
  db: Database,
  context: CookbookImportContext,
  options: Parameters<typeof convertBookRecipe>[4] = {},
) =>
  convertBookRecipe(item, chapter, db, context, {
    deterministicLookups: {
      findRecipes: async () => [],
      findIngredients: async () =>
        Array.from(context.ingredientIdByName, ([name, shortcode]) => ({
          id: testEntityId("ingredient", name),
          shortcode,
          name,
          aliases: [],
        })),
    },
    ...options,
  });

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
      options: [{ type: "ingredient", ingredientId: yogurtCode }],
    });
  });

  it("auto-pairs a cookbook sub-recipe line with an existing pantry ingredient as Option 1", async () => {
    const subRecipeId =
      "00000000-0000-4000-8000-000000000111" as unknown as import("@cubby/schemas/identifiers").RecipeId;
    const subRecipeCode = testShortcode("recipe", "spice-blend-recipe");
    const pantrySpiceCode = testShortcode("ingredient", "spice-blend-pantry");

    const subRecipe = syntheticCookbookRecipe(["1 tbsp cumin seeds"]);
    subRecipe.id = "r-sub";
    subRecipe.title = "SPICE BLEND";
    subRecipe.name = "SPICE BLEND";

    const parent = syntheticCookbookRecipe(["1 tbsp SPICE BLEND"], {
      0: [
        {
          target_id: "r-sub",
          text: "SPICE BLEND",
          kind: "ingredient",
          method: "title",
        },
      ],
    });
    parent.sections[0]!.ingredients[0]!.parsed.items = [
      { name: "spice blend", canonical_name: "spice blend" },
    ];

    const extraction = {
      chapters: [{ title: "Spices", items: [subRecipe, parent] }],
    } as unknown as CookbookExtraction;

    const importCtx: CookbookImportContext = {
      titleToId: new Map([["spice blend", subRecipeId]]),
      extraction,
      ingredientIdByName: new Map([["spice blend", pantrySpiceCode]]),
    };

    const lookupSpy = vi
      .spyOn(shortcodeResolver, "lookupShortcodes")
      .mockResolvedValueOnce(
        new Map([[entityRefKey("recipe", subRecipeId), subRecipeCode]]),
      );

    try {
      const converted = await cookbookRecipeToRecipeInput(
        parent,
        "Spices",
        {} as Database,
        importCtx,
      );
      expect(converted.sections[0]?.ingredients?.[0]).toMatchObject({
        type: "recipe",
        recipeId: subRecipeCode,
        options: [{ type: "ingredient", ingredientId: pantrySpiceCode }],
      });
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it("uses the cookbook source ID even when normalized titles collide", async () => {
    const first = syntheticCookbookRecipe(["1 tsp cumin"]);
    first.id = "r-first";
    first.name = "Spice Blend";
    const second = syntheticCookbookRecipe(["1 tsp pepper"]);
    second.id = "r-second";
    second.name = " SPICE BLEND ";
    const parent = syntheticCookbookRecipe(["1 tbsp spice blend"], {
      0: [
        {
          target_id: second.id,
          text: "spice blend",
          kind: "ingredient",
          method: "title",
        },
      ],
    });
    const extraction = {
      chapters: [{ title: "Spices", items: [first, second, parent] }],
    } as unknown as CookbookExtraction;
    const firstId = testEntityId("recipe", "first-spice-blend");
    const secondId = testEntityId("recipe", "second-spice-blend");
    const secondCode = testShortcode("recipe", "second-spice-blend");
    const sourceToId = indexCookbookRecipeSources(extraction, [
      { id: secondId, name: second.name, sourceRecipeId: second.id },
      { id: firstId, name: first.name, sourceRecipeId: first.id },
    ]);
    expect(
      indexCookbookRecipeSources(extraction, [
        { id: firstId, name: first.name, sourceRecipeId: null },
      ]),
    ).toEqual(new Map());
    const lookupSpy = vi
      .spyOn(shortcodeResolver, "lookupShortcodes")
      .mockResolvedValueOnce(
        new Map([[entityRefKey("recipe", secondId), secondCode]]),
      );
    try {
      const result = await cookbookRecipeToRecipeInput(
        parent,
        "Spices",
        {} as Database,
        {
          sourceToId,
          extraction,
          ingredientIdByName: new Map(),
        },
      );
      expect(result.sections[0]?.ingredients?.[0]).toMatchObject({
        type: "recipe",
        recipeId: secondCode,
      });
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it("normalizes whitespace in cookbook recipe titles and routes raw lines through injected hybrid parser", async () => {
    const recipe = syntheticCookbookRecipe([
      "1+1 weird mystery flour",
      "1 tsp kosher salt",
    ]);
    recipe.name = "  Chocolate  Chip\n\tCookies  ";
    recipe.title = recipe.name;

    const extraction = {
      chapters: [{ title: "Cookies", items: [recipe] }],
    } as unknown as CookbookExtraction;

    const repairedCode = testShortcode("ingredient", "spelt-flour");
    const saltCode = testShortcode("ingredient", "kosher-salt");
    const importCtx: CookbookImportContext = {
      titleToId: new Map(),
      extraction,
      ingredientIdByName: new Map([
        ["spelt flour", repairedCode],
        ["kosher salt", saltCode],
      ]),
    };

    const parseLines = vi.fn(async (rawLines: readonly string[]) => {
      const passA = wasm.parse_ingredient_lines([...rawLines]);
      return passA.map((line, i) =>
        i === 0
          ? {
              ...line,
              items: [{ name: "spelt flour", canonical_name: "spelt flour" }],
              effective_amounts: [{ unit: "cup", value: 2 }],
              parse_notes: {
                ...line.parse_notes,
                confidence: "high" as const,
                fell_back: false,
                unparsed_digit: false,
              },
            }
          : line,
      );
    });

    const converted = await cookbookRecipeToRecipeInput(
      recipe,
      "Cookies",
      {} as Database,
      importCtx,
      { parseLines },
    );

    expect(converted.name).toBe("Chocolate Chip Cookies");
    expect(parseLines).toHaveBeenCalledTimes(1);
    expect(parseLines).toHaveBeenCalledWith([
      "1+1 weird mystery flour",
      "1 tsp kosher salt",
    ]);
    expect(converted.sections[0]?.ingredients?.[0]).toMatchObject({
      type: "ingredient",
      ingredientId: repairedCode,
      amounts: [{ value: 2, unit: "cup" }],
    });
    expect(converted.sections[0]?.ingredients?.[1]).toMatchObject({
      type: "ingredient",
      ingredientId: saltCode,
    });
  });

  describe("Tartine table rows, glued fractions, and ALL-CAPS titles", () => {
    const tartineLines = [
      "FLOUR | BAKER’S % | WEIGHT",
      "WATER (850 g) | BAKER’S %: 85%",
      "212 g/11/2 cups Kamut flour",
      "1 tsp kosher salt",
    ];

    const tartineContext = (recipe: CookbookRecipe): CookbookImportContext => ({
      titleToId: new Map(),
      extraction: {
        chapters: [{ title: "Breads", items: [recipe] }],
      } as unknown as CookbookExtraction,
      ingredientIdByName: new Map([
        ["water", testShortcode("ingredient", "water")],
        ["kamut flour", testShortcode("ingredient", "kamut-flour")],
        ["kosher salt", testShortcode("ingredient", "kosher-salt")],
        ["stale flour name", testShortcode("ingredient", "stale-flour")],
      ]),
    });

    const tartineRecipe = () => {
      const recipe = syntheticCookbookRecipe(tartineLines);
      recipe.name = "APPLE-WALNUT TEA CAKE";
      recipe.title = recipe.name;
      return recipe;
    };

    it("drops header rows and re-parses only the lines cleaning changed", async () => {
      const recipe = tartineRecipe();
      const converted = await cookbookRecipeToRecipeInput(
        recipe,
        "Breads",
        {} as Database,
        tartineContext(recipe),
      );

      expect(converted.name).toBe("Apple-Walnut Tea Cake");
      const lines = converted.sections[0]?.ingredients ?? [];
      expect(lines.map((line) => line.rawLine)).toEqual([
        "WATER (850 g)",
        "212 g/1 1/2 cups Kamut flour",
        "1 tsp kosher salt",
      ]);
      expect(lines[0]).toMatchObject({
        ingredientId: testShortcode("ingredient", "water"),
        amounts: [{ value: 850, unit: "g" }],
      });
      expect(lines[1]).toMatchObject({
        ingredientId: testShortcode("ingredient", "kamut-flour"),
        amounts: [
          { value: 212, unit: "g" },
          { value: 1.5, unit: "cup" },
        ],
      });
      // An untouched line keeps its stored snapshot.
      expect(lines[2]).toMatchObject({
        ingredientId: testShortcode("ingredient", "stale-flour"),
        parserVersion: "1.9.0",
      });
    });

    it("re-parses a worker-cleaned line whose stored parse read the glued text", async () => {
      const recipe = syntheticCookbookRecipe(["212 g/1 1/2 cups Kamut flour"]);
      const line = recipe.sections[0]!.ingredients[0]!;
      line.parsed = { ...line.parsed, raw: "212 g/11/2 cups Kamut flour" };

      const converted = await cookbookRecipeToRecipeInput(
        recipe,
        "Breads",
        {} as Database,
        tartineContext(recipe),
      );

      expect(converted.sections[0]?.ingredients?.[0]).toMatchObject({
        rawLine: "212 g/1 1/2 cups Kamut flour",
        ingredientId: testShortcode("ingredient", "kamut-flour"),
        amounts: [
          { value: 212, unit: "g" },
          { value: 1.5, unit: "cup" },
        ],
      });
    });

    it("feeds only cleaned lines to the batch parser when reparseIngredients is set", async () => {
      const recipe = tartineRecipe();
      const parseLines = vi.fn((rawLines: readonly string[]) =>
        wasm.parse_ingredient_lines([...rawLines]),
      );
      const converted = await cookbookRecipeToRecipeInput(
        recipe,
        "Breads",
        {} as Database,
        tartineContext(recipe),
        { reparseIngredients: true, parseLines },
      );

      expect(parseLines).toHaveBeenCalledWith([
        "WATER (850 g)",
        "212 g/1 1/2 cups Kamut flour",
        "1 tsp kosher salt",
      ]);
      expect(converted.name).toBe("Apple-Walnut Tea Cake");
      expect(
        converted.sections[0]?.ingredients?.map((line) => line.ingredientId),
      ).toEqual([
        testShortcode("ingredient", "water"),
        testShortcode("ingredient", "kamut-flour"),
        testShortcode("ingredient", "kosher-salt"),
      ]);
    });
  });
});
