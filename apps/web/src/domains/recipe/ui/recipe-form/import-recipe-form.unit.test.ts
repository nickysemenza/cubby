import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { trackedItemName } from "~/lib/parse-drift";
import { wasm } from "~/lib/wasm";

import { buildImportRecipeParseReport } from "../parse-report";
import {
  importRecipeToFormPatch,
  recipeFormValuesToCreateInput,
  recipeFormValuesToUpdateInput,
  recipeToFormValues,
} from "./adapters";
import {
  compoundSplitItems,
  parsedIngredientToFormItem,
  parseIngredientLines,
  resolvedIngredientFormItem,
} from "./ingredient-line-utils";
import { extractCanonicalUrlFromHtml } from "./recipe-form-utils";
import { formSchema, type RecipeFormValues } from "./types";

describe("importRecipeToFormPatch", () => {
  it("preserves meta times, equipment, page, and notes and handles undefined recipe_yield", () => {
    const imported: ImportRecipe = {
      url: "https://example.test/synthetic-stew",
      servings: 6,
      meta: {
        title: "Synthetic Stew",
        description: "Rich weeknight stew.",
        times: {
          prep: "15 min",
          prep_minutes: 15,
          cook: "45 min",
          cook_minutes: 45,
          total: "1 hr",
          total_minutes: 60,
        },
        equipment: ["Dutch oven", "Wooden spoon"],
        notes: ["Keeps well for 3 days.", "Freezes cleanly."],
        page: "42",
      },
      sections: [
        {
          name: "Base",
          ingredients: ["2-3 cups broth"],
          instructions: ["Simmer gently."],
        },
      ],
    };

    const patch = importRecipeToFormPatch(imported, {
      name: "",
      meta: { url: "https://example.test/synthetic-stew" },
      notes: null,
    });

    expect(patch.name).toBe("Synthetic Stew");
    expect(patch.servings).toBe(6);
    expect(patch.yield).toBeNull();
    expect(patch.meta).toEqual({
      url: "https://example.test/synthetic-stew",
      times: {
        active: null,
        total: "1 hr",
        prep: "15 min",
        cook: "45 min",
        activeMinutes: null,
        totalMinutes: 60,
        prepMinutes: 15,
        cookMinutes: 45,
      },
      equipment: ["Dutch oven", "Wooden spoon"],
      page: "42",
    });
    expect(patch.notes).toBe(
      "Rich weeknight stew.\n\n- Keeps well for 3 days.\n- Freezes cleanly.",
    );

    const parsedLine = parseIngredientLines(["2-3 cups broth"])[0]!;
    const formItem = parsedIngredientToFormItem(parsedLine, {
      id: testShortcode("ingredient", "broth"),
      name: "Broth",
      aliases: [],
    });

    const formValues: RecipeFormValues = formSchema.parse({
      name: patch.name,
      cookbookId: null,
      meta: patch.meta,
      yield: patch.yield,
      servings: patch.servings,
      tags: [],
      notes: patch.notes,
      sections: [
        {
          name: patch.sections[0]!.name,
          ingredients: [formItem],
          instructions: patch.sections[0]!.instructions,
        },
      ],
    });

    const createInput = recipeFormValuesToCreateInput(formValues, {});
    expect(createInput.meta).toEqual(patch.meta);
    expect(createInput.notes).toBe(patch.notes);
    expect(createInput.servings).toBe(6);
    expect(createInput.sections[0]?.ingredients?.[0]?.amounts).toEqual([
      { value: 2, unit: "cup", upperValue: 3 },
    ]);
  });

  it("extracts servings from a string recipe_yield and handles null recipe_yield without throwing", () => {
    const withStringYield: ImportRecipe = {
      meta: {
        title: "Synthetic Soup",
        recipe_yield: "4 servings",
      },
      sections: [{ ingredients: [], instructions: [] }],
    };

    const stringPatch = importRecipeToFormPatch(withStringYield, {
      name: "",
      meta: null,
      notes: null,
    });
    expect(stringPatch.servings).toBe(4);
    expect(stringPatch.yield).toMatchObject({ value: 4, unit: "serving" });

    const withNullYield = {
      meta: {
        title: "Synthetic Salad",
        recipe_yield: null,
      },
      servings: 2,
      sections: [{ ingredients: [], instructions: [] }],
    } as unknown as ImportRecipe;

    const nullPatch = importRecipeToFormPatch(withNullYield, {
      name: "",
      meta: null,
      notes: null,
    });
    expect(nullPatch.servings).toBe(2);
    expect(nullPatch.yield).toBeNull();
  });

  it("keeps the imported serving range and accepts a separate serving override", () => {
    const recipe: ImportRecipe = {
      meta: {
        title: "Synthetic Soup",
        recipe_yield: "Serves 4–6",
      },
      sections: [{ ingredients: [], instructions: [] }],
    };
    const current = { name: "", meta: null, notes: null };
    const inherited = importRecipeToFormPatch(recipe, current);
    expect(inherited.servings).toBeNull();
    expect(inherited.yield).toMatchObject({
      value: 4,
      upperValue: 6,
      servings: { min: 4, max: 6 },
    });
    const authored = importRecipeToFormPatch(
      { ...recipe, servings: 4 },
      current,
    );
    expect(authored.servings).toBe(4);
    expect(authored.yield).toEqual(inherited.yield);
  });
});

describe("parsedIngredientToFormItem", () => {
  it("preserves upper_value as upperValue on ranged amounts and carries v2 parser metadata", () => {
    const parsedLine = parseIngredientLines(["1 to 2 tbsp olive oil"])[0]!;
    const item = parsedIngredientToFormItem(parsedLine, {
      id: testShortcode("ingredient", "olive-oil"),
      name: "Olive oil",
      aliases: ["EVOO"],
    });

    expect(item.amounts).toEqual([{ value: 1, unit: "tbsp", upperValue: 2 }]);
    expect(item.aliases).toEqual(["EVOO"]);
    expect(item.parserVersion).toBe(wasm.parser_version());
    expect(item.usage).toBe("normal");
    expect(item.itemsRelation).toBe("single");
    expect(item.quantity).toMatchObject({ kind: "measured" });
    expect(item.parseQuality).toMatchObject({
      confidence: "high",
      fell_back: false,
      unparsed_digit: false,
    });
  });

  it("resolves alternate options and persists every v2 ingredient field on create", async () => {
    const flourId = testShortcode("ingredient", "flour");
    const sourCreamId = testShortcode("ingredient", "sour-cream");
    const yogurtId = testShortcode("ingredient", "plain-yogurt");

    const parsedGroup = parseIngredientLines([
      "1 cup sifted all-purpose flour, optional",
      "1/2 cup sour cream or plain yogurt",
    ]);

    const nameToMatch = new Map([
      [
        "all-purpose flour",
        { id: flourId, name: "All-purpose flour", aliases: [] },
      ],
      ["sour cream", { id: sourCreamId, name: "Sour cream", aliases: [] }],
      ["plain yogurt", { id: yogurtId, name: "Plain yogurt", aliases: [] }],
    ]);

    const items = parsedGroup.map((item) =>
      resolvedIngredientFormItem(item, nameToMatch),
    );

    const formValues: RecipeFormValues = formSchema.parse({
      name: "Synthetic V2 Cake",
      cookbookId: null,
      meta: null,
      yield: null,
      servings: 4,
      tags: [],
      notes: null,
      sections: [
        {
          name: null,
          ingredients: items,
          instructions: [{ instruction: "Mix together." }],
        },
      ],
    });

    const createInput = recipeFormValuesToCreateInput(formValues, {});
    const [flour, dairy] = createInput.sections[0]!.ingredients!;

    expect(flour).toMatchObject({
      type: "ingredient",
      ingredientId: flourId,
      parserVersion: wasm.parser_version(),
      optional: true,
      usage: "normal",
      densityQualifier: "sifted",
      itemsRelation: "single",
      options: [],
    });
    expect(flour!.quantity).toMatchObject({ kind: "measured" });
    expect(flour!.parseQuality).toMatchObject({ confidence: "high" });

    expect(dairy).toMatchObject({
      type: "ingredient",
      ingredientId: sourCreamId,
      parserVersion: wasm.parser_version(),
      itemsRelation: "alternate",
      options: [{ type: "ingredient", ingredientId: yogurtId }],
    });
  });

  it("preserves stored v2 ingredient metadata across recipeToFormValues and recipeFormValuesToUpdateInput", () => {
    const sectionId = "11111111-1111-4111-8111-111111111111";
    const lineId = "22222222-2222-4222-8222-222222222222";
    const recipeId = testShortcode("recipe", "existing-v2");
    const primaryId = testShortcode("ingredient", "butter");
    const altId = testShortcode("ingredient", "margarine");

    const storedV2 = {
      rawLine: "2 tbsp melted unsalted butter or margarine, optional",
      modifier: "melted",
      parserVersion: "2.0.0",
      optional: true,
      usage: "normal" as const,
      form: "unsalted",
      densityQualifier: "melted" as const,
      itemsRelation: "alternate" as const,
      options: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          sortOrder: 0,
          type: "ingredient" as const,
          ingredient: {
            id: altId,
            name: "Margarine",
            aliases: [],
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
          recipe: null,
          amounts: [],
          quantity: null,
          modifier: null,
        },
      ],
      quantity: {
        kind: "measured" as const,
        value: {
          equivalents: [{ terms: [{ measure: { value: 2, unit: "tbsp" } }] }],
        },
      },
      parseQuality: {
        confidence: "high" as const,
        fell_back: false,
        unparsed_digit: false,
        ambiguous_unit: false,
        compound_sum: false,
        container_size: false,
        alternate_items: true,
      },
    };

    const existing = {
      id: recipeId,
      name: "Synthetic Existing Recipe",
      meta: null,
      yield: null,
      servings: 4,
      tags: [],
      notes: null,
      fields: {
        source: {
          result: { kind: "missing" },
          current: { assignment: null },
        },
        servings: {
          result: {
            kind: "present",
            decision: { outcome: { kind: "value", value: 4 } },
          },
          current: { assignment: { kind: "value", value: 4 } },
        },
        tags: {
          result: {
            kind: "present",
            decision: { outcome: { kind: "value", value: [] } },
          },
          current: { assignment: { kind: "value", value: [] } },
        },
      },
      sections: [
        {
          id: sectionId,
          name: null,
          ingredients: [
            {
              id: lineId,
              type: "ingredient",
              ingredient: { id: primaryId, name: "Butter", aliases: [] },
              recipe: null,
              amounts: [{ value: 2, unit: "tbsp" }],
              ...storedV2,
            },
          ],
          instructions: [{ instruction: "Melt gently." }],
        },
      ],
    } as unknown as DetailRecordOf<"recipe">;

    const initialForm = formSchema.parse(recipeToFormValues(existing));
    expect(
      recipeFormValuesToUpdateInput(initialForm, existing, {}, false),
    ).toBeNull();

    const named = {
      ...existing,
      sections: existing.sections.map((section) => ({
        ...section,
        name: "Base",
      })),
    };
    const blankName = {
      ...initialForm,
      sections: [{ ...initialForm.sections[0]!, name: " " }],
    };
    expect(formSchema.safeParse(blankName).success).toBe(true);
    expect(
      recipeFormValuesToUpdateInput(blankName, named, {}, false)?.data.sections,
    ).toEqual([{ id: sectionId, name: null }]);
    expect(
      formSchema.safeParse({
        ...blankName,
        sections: [{ ...blankName.sections[0]!, name: "A" }],
      }).success,
    ).toBe(false);

    const otherSectionId = "44444444-4444-4444-8444-444444444444";
    const otherSection = {
      ...existing.sections[0]!,
      id: otherSectionId,
      name: null,
      ingredients: [],
      instructions: [],
    };
    const twoSections = {
      ...existing,
      sections: [...existing.sections, otherSection],
    };
    const reordered = {
      ...initialForm,
      sections: [otherSection, initialForm.sections[0]!],
    };
    expect(
      recipeFormValuesToUpdateInput(reordered, twoSections, {}, false)?.data
        .sections,
    ).toEqual([{ id: otherSectionId }, { id: sectionId }]);
    expect(
      recipeFormValuesToUpdateInput(initialForm, twoSections, {}, false)?.data
        .sections,
    ).toEqual([{ id: sectionId }]);
    const cleared = {
      ...initialForm,
      sections: [
        { ...initialForm.sections[0]!, ingredients: [], instructions: [] },
      ],
    };
    expect(
      recipeFormValuesToUpdateInput(cleared, existing, {}, false)?.data
        .sections,
    ).toEqual([{ id: sectionId, ingredients: [], instructions: [] }]);

    const editedForm: RecipeFormValues = {
      ...initialForm,
      sections: [
        {
          ...initialForm.sections[0]!,
          ingredients: [
            {
              ...initialForm.sections[0]!.ingredients[0]!,
              amounts: [{ value: 3, unit: "tbsp" }],
            },
          ],
        },
      ],
    };

    const update = recipeFormValuesToUpdateInput(
      editedForm,
      existing,
      {},
      false,
    );
    const { options: _readOptions, ...storedV2Scalars } = storedV2;
    const updatedLine = update?.data.sections?.[0]?.ingredients?.[0];
    expect(updatedLine).toMatchObject({
      id: lineId,
      type: "ingredient",
      ingredientId: primaryId,
      amounts: [{ value: 3, unit: "tbsp" }],
      ...storedV2Scalars,
      options: [
        {
          type: "ingredient",
          ingredientId: altId,
          quantity: null,
          modifier: null,
        },
      ],
    });
    expect(updatedLine?.options?.[0]).not.toHaveProperty("id");
  });

  it("maps defaultSubstituteIngredient across recipeToFormValues, create, and update diffing", () => {
    const recipeId = testShortcode("recipe", "sub-default");
    const subId = testShortcode("ingredient", "store-blend");
    const nextSubId = testShortcode("ingredient", "store-blend-2");

    const existing = {
      id: recipeId,
      name: "Synthetic Spice Blend",
      meta: null,
      yield: null,
      servings: null,
      tags: [],
      notes: null,
      defaultSubstituteIngredientId: subId,
      defaultSubstituteIngredientName: "Store spice blend",
      fields: {
        source: { result: { kind: "missing" }, current: { assignment: null } },
        servings: {
          result: { kind: "missing" },
          current: { assignment: null },
        },
        tags: {
          result: {
            kind: "present",
            decision: { outcome: { kind: "value", value: [] } },
          },
          current: { assignment: { kind: "value", value: [] } },
        },
      },
      sections: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          name: null,
          ingredients: [],
          instructions: [],
        },
      ],
    } as unknown as DetailRecordOf<"recipe">;

    const initialForm = formSchema.parse(recipeToFormValues(existing));
    expect(initialForm.defaultSubstituteIngredient).toEqual({
      id: subId,
      name: "Store spice blend",
    });
    expect(
      recipeFormValuesToUpdateInput(initialForm, existing, {}, false),
    ).toBeNull();

    const createInput = recipeFormValuesToCreateInput(initialForm, {});
    expect(createInput.defaultSubstituteIngredientId).toBe(subId);

    const changed = recipeFormValuesToUpdateInput(
      {
        ...initialForm,
        defaultSubstituteIngredient: { id: nextSubId, name: "Store blend 2" },
      },
      existing,
      {},
      false,
    );
    expect(changed?.data.defaultSubstituteIngredientId).toBe(nextSubId);

    const cleared = recipeFormValuesToUpdateInput(
      { ...initialForm, defaultSubstituteIngredient: null },
      existing,
      {},
      false,
    );
    expect(cleared?.data.defaultSubstituteIngredientId).toBeNull();
  });
});

describe("compound ingredient split", () => {
  const line = (raw: string) => ({ raw, parsed: wasm.parse_ingredient(raw) });

  it("splits an amount-less compound line into one item per row", () => {
    const input = line("salt and freshly ground black pepper");
    const children = compoundSplitItems(input);
    expect(
      children.map((child) => [child.raw, child.parsed.items[0]?.name]),
    ).toEqual([
      ["salt and freshly ground black pepper", "salt"],
      ["salt and freshly ground black pepper", "black pepper"],
    ]);
    // A split child tracks its own item, so it never reads as parser drift.
    const fresh = input.parsed;
    expect(trackedItemName(fresh, ["Black pepper"])).toBe("black pepper");
    expect(trackedItemName(fresh, ["salt and pepper"])).toBe("salt");
  });

  it("leaves shared quantities and single items whole", () => {
    expect(compoundSplitItems(line("1 tsp salt and pepper"))).toEqual([]);
    expect(compoundSplitItems(line("half and half"))).toEqual([]);
    expect(compoundSplitItems(line("2 cups flour"))).toEqual([]);
  });
});

it("copies the preview's stored cookbook reading and preserves its range", () => {
  const recipe: ImportRecipe = {
    url: "https://example.test/stew",
    servings: 2,
    meta: { title: "Synthetic Stew" },
    sections: [
      { name: "Base", ingredients: ["1 cup stock"], instructions: [] },
    ],
  };
  const report = buildImportRecipeParseReport(recipe, [
    [
      {
        raw: "1 cup stock",
        parsed: {
          name: "stored vegetable stock",
          amounts: [{ unit: "cup", value: 2, upper_value: 3 }],
          modifier: "stored preparation",
        },
      },
    ],
  ]);
  expect(report).toContain("name:     stored vegetable stock");
  expect(report).toContain("modifier: stored preparation");
  const amountLine = report
    .split("\n")
    .find((line) => line.startsWith("amounts:"));
  expect(JSON.parse(amountLine!.slice("amounts:".length))).toEqual([
    { unit: "cup", value: 2, upperValue: 3 },
  ]);
});

describe("extractCanonicalUrlFromHtml", () => {
  it("uses exact attribute and rel tokens", () => {
    expect(
      extractCanonicalUrlFromHtml(
        `<link rel="non-canonical" href="https://example.test/other">
       <link data-rel="canonical" rel="alternate" href="https://example.test/alternate">
       <link rel="stylesheet canonical" data-href="https://example.test/wrong"
             title='href="https://example.test/quoted"' href="https://example.test/right">`,
      ),
    ).toBe("https://example.test/right");
  });

  it("extracts canonical link regardless of attribute order and decodes &amp;", () => {
    expect(
      extractCanonicalUrlFromHtml(
        `<html><head><link href="https://example.test/recipes/soup?a=1&amp;b=2" rel="canonical"></head></html>`,
      ),
    ).toBe("https://example.test/recipes/soup?a=1&b=2");
  });

  it("falls back to og:url when canonical is absent or relative and ignores non-http schemes", () => {
    expect(
      extractCanonicalUrlFromHtml(
        `<html><head><link rel="canonical" href="/relative-path"><meta property='og:url' content='https://example.test/recipes/curry'></head></html>`,
      ),
    ).toBe("https://example.test/recipes/curry");

    expect(
      extractCanonicalUrlFromHtml(
        `<html><head><link rel="canonical" href="javascript:alert(1)"></head></html>`,
      ),
    ).toBeNull();
  });
});

describe("empty meta.equipment normalization", () => {
  it("normalizes meta to null when equipment is an empty array and no other meta fields exist", () => {
    const patch = importRecipeToFormPatch(
      {
        meta: {
          title: "Synthetic Flatbread",
          equipment: [],
        },
        sections: [{ ingredients: [], instructions: [] }],
      },
      { name: "", meta: null, notes: null },
    );
    expect(patch.meta).toBeNull();

    const createInput = recipeFormValuesToCreateInput(
      formSchema.parse({
        name: "Synthetic Flatbread",
        cookbookId: null,
        meta: { url: null, equipment: [] },
        yield: null,
        servings: null,
        tags: [],
        notes: null,
        sections: [{ name: null, ingredients: [], instructions: [] }],
      }),
      {},
    );
    expect(createInput.meta).toBeNull();
  });
});
