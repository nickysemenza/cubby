import type {
  CookbookExtraction,
  CookbookRecipe,
} from "@cubby/schemas/cookbook";
import type { RawRecipeOutput } from "@cubby/schemas/recipe-raw-read";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  type CookbookImportContext,
  cookbookRecipeToRecipeInput,
} from "~/domains/recipe/server/repo/import-recipe-convert";
import type { Database } from "~/server/db";

import {
  cookbookRecipeSignature,
  recipeOutSignature,
} from "./recipe-signature";

function syntheticCookbookRecipe(
  overrides: {
    recipeYield?: string | null;
    description?: string[];
    notes?: Array<{ label?: string | null; text: string }>;
    sections?: Array<{
      name?: string | null;
      ingredients: string[];
      steps: string[];
    }>;
  } = {},
): CookbookRecipe {
  const sections = overrides.sections ?? [
    {
      name: "  Base Sauce  ",
      ingredients: [
        "1 1/2 teaspoons (6g) toasted spice blend, divided",
        "4 medium cloves garlic, roughly chopped",
      ],
      steps: ["Simmer gently for 15 minutes.", "Season to taste."],
    },
    {
      name: "A", // 1-char name sanitizes to null
      ingredients: ["1 cup broth"],
      steps: ["Combine and serve."],
    },
  ];
  return {
    id: "synth-r1",
    kind: "recipe",
    title: "Synthetic Stew",
    name: "Synthetic Stew",
    meta: {
      description: overrides.description ?? ["A synthetic test stew headnote."],
      recipe_yield:
        overrides.recipeYield !== undefined
          ? overrides.recipeYield
          : "Makes 1 pot (about 6 cups), serves 4 to 6",
      times: { prep: "15 minutes", prep_minutes: 15 },
      equipment: ["Dutch oven"],
      page: "42",
    },
    notes: (
      overrides.notes ?? [
        { label: "Make Ahead", text: "Keeps 3 days refrigerated." },
        { label: null, text: "Adjust seasoning before serving." },
      ]
    ).map((note, idx) => ({ ...note, line: 50 + idx, refs: [] })),
    photos: [],
    span: { start: 0, end: 100, doc_path: "ch1.xhtml" },
    sections: sections.map((section) => ({
      name: section.name ?? null,
      ingredients: section.ingredients.map((raw, idx) => ({
        raw,
        line: idx + 1,
        confidence: "high",
        parsed: {
          parser_version: "2.0.0",
          raw,
          items: [{ name: `item ${idx}`, canonical_name: `item ${idx}` }],
          items_relation: "single",
          quantity: { kind: "none" },
          usage: "normal",
          parse_notes: { confidence: "high" },
        },
      })),
      steps: section.steps.map((text, idx) => ({
        text,
        line: 20 + idx,
        refs: [],
      })),
    })),
  } as unknown as CookbookRecipe;
}

/**
 * Project a converted `RecipeCreateInput` into the `RawRecipeOutput` fields
 * `recipeOutSignature` reads back from the DB, verifying exact round-trip
 * parity between `cookbookRecipeSignature` and `recipeOutSignature`.
 */
async function convertToStoredRecipeOut(
  item: CookbookRecipe,
  chapter: string | null,
): Promise<RawRecipeOutput> {
  const ingredientIdByName = new Map(
    item.sections.flatMap((section) =>
      section.ingredients.map((line, idx) => [
        line.parsed.items[0]?.name ?? `item ${idx}`,
        testShortcode("ingredient", `synth-ing-${section.name ?? "u"}-${idx}`),
      ]),
    ),
  );
  const extraction = {
    chapters: [{ title: chapter, items: [item] }],
  } as unknown as CookbookExtraction;
  const ctx: CookbookImportContext = {
    titleToId: new Map(),
    extraction,
    ingredientIdByName,
  };
  const input = await cookbookRecipeToRecipeInput(
    item,
    chapter,
    {} as Database,
    ctx,
    {
      deterministicLookups: {
        findRecipes: async () => [],
        findIngredients: async () =>
          Array.from(ingredientIdByName, ([name, shortcode]) => ({
            id: testEntityId("ingredient", name),
            shortcode,
            name,
            aliases: [],
          })),
      },
    },
  );
  return {
    yield: input.yield ?? null,
    servings: input.servings ?? null,
    tags: input.tags ?? [],
    notes: input.notes ?? null,
    sections: input.sections.map((section) => ({
      name: section.name ?? null,
      ingredients: (section.ingredients ?? []).map((ing) => ({
        rawLine: ing.rawLine ?? null,
      })),
      instructions: (section.instructions ?? []).map((inst) => ({
        instruction: inst.instruction,
      })),
    })),
  } as unknown as RawRecipeOutput;
}

describe("recipe-signature", () => {
  it("matches cookbookRecipeSignature and recipeOutSignature for v2 yields with raw, equivalents, and servings", async () => {
    const item = syntheticCookbookRecipe({
      recipeYield: "Makes 1 loaf (800 g), serves 8",
    });
    const stored = await convertToStoredRecipeOut(item, "Breads");

    // Stored yield carries full v2 metadata (raw, equivalents, servings).
    expect(stored.yield).toMatchObject({
      value: 1,
      unit: "loaf",
      raw: "Makes 1 loaf (800 g), serves 8",
      servings: { min: 8 },
    });
    expect(cookbookRecipeSignature(item, "Breads")).toBe(
      recipeOutSignature(stored),
    );
  });

  it("matches for range yields, servings-only yields, and null yields", async () => {
    for (const recipeYield of [
      "Makes 4 to 6 cups",
      "Serves 4 to 6",
      "About 2 dozen cookies",
      null,
    ]) {
      const item = syntheticCookbookRecipe({ recipeYield });
      const stored = await convertToStoredRecipeOut(item, null);
      expect(cookbookRecipeSignature(item, null)).toBe(
        recipeOutSignature(stored),
      );
    }
  });

  it("detects real source changes across yield, chapter tags, notes, ingredients, and steps", async () => {
    const base = syntheticCookbookRecipe({
      recipeYield: "Makes 2 cups",
    });
    const stored = await convertToStoredRecipeOut(base, "Sauces");
    const storedSig = recipeOutSignature(stored);

    expect(cookbookRecipeSignature(base, "Sauces")).toBe(storedSig);
    expect(
      cookbookRecipeSignature(
        syntheticCookbookRecipe({ recipeYield: "Makes 3 cups" }),
        "Sauces",
      ),
    ).not.toBe(storedSig);
    expect(cookbookRecipeSignature(base, "Condiments")).not.toBe(storedSig);
    expect(
      cookbookRecipeSignature(
        syntheticCookbookRecipe({
          recipeYield: "Makes 2 cups",
          description: ["Edited headnote."],
        }),
        "Sauces",
      ),
    ).not.toBe(storedSig);
    expect(
      cookbookRecipeSignature(
        syntheticCookbookRecipe({
          recipeYield: "Makes 2 cups",
          sections: [
            {
              name: "  Base Sauce  ",
              ingredients: [
                "2 teaspoons toasted spice blend",
                "4 medium cloves garlic, roughly chopped",
              ],
              steps: ["Simmer gently for 15 minutes.", "Season to taste."],
            },
            {
              name: "A",
              ingredients: ["1 cup broth"],
              steps: ["Combine and serve."],
            },
          ],
        }),
        "Sauces",
      ),
    ).not.toBe(storedSig);
    expect(
      cookbookRecipeSignature(
        syntheticCookbookRecipe({
          recipeYield: "Makes 2 cups",
          sections: [
            {
              name: "  Base Sauce  ",
              ingredients: [
                "1 1/2 teaspoons (6g) toasted spice blend, divided",
                "4 medium cloves garlic, roughly chopped",
              ],
              steps: ["Simmer gently for 20 minutes.", "Season to taste."],
            },
            {
              name: "A",
              ingredients: ["1 cup broth"],
              steps: ["Combine and serve."],
            },
          ],
        }),
        "Sauces",
      ),
    ).not.toBe(storedSig);
  });
});
