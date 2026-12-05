import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vitest";

import {
  importRecipeToFormPatch,
  recipeFormValuesToCreateInput,
} from "./adapters";
import {
  parsedIngredientToFormItem,
  parseIngredientLines,
} from "./ingredient-line-utils";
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
    expect(stringPatch.yield).toEqual({ value: 4, unit: "serving" });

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
});

describe("parsedIngredientToFormItem", () => {
  it("preserves upper_value as upperValue on ranged amounts", () => {
    const parsedLine = parseIngredientLines(["1 to 2 tbsp olive oil"])[0]!;
    const item = parsedIngredientToFormItem(parsedLine, {
      id: testShortcode("ingredient", "olive-oil"),
      name: "Olive oil",
      aliases: ["EVOO"],
    });

    expect(item.amounts).toEqual([{ value: 1, unit: "tbsp", upperValue: 2 }]);
    expect(item.aliases).toEqual(["EVOO"]);
  });
});
