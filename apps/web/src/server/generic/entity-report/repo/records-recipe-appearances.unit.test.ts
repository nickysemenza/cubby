import { parseEntityId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";

import { productRecipeAppearancesReport } from "./records";

const PRODUCT_ID = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000111",
);
const INGREDIENT_ID = parseEntityId(
  "ingredient",
  "00000000-0000-4000-8000-000000000222",
);
const RECIPE_CODE = testShortcode("recipe", "RCP-9B2C");

describe("productRecipeAppearancesReport", () => {
  it("prepends an ingredient disclaimer note with the human name when usages exist", async () => {
    const blocks = await productRecipeAppearancesReport(
      fromPartial<Database>({}),
      PRODUCT_ID,
      {
        loadLinkedIngredient: async () => ({
          id: INGREDIENT_ID,
          name: "Kosher salt",
          aliases: [],
        }),
        getRecipeUsagesForIngredient: async () => [
          {
            id: "00000000-0000-4000-8000-000000000333",
            rawLine: "1 tsp kosher salt",
            item: "kosher salt",
            amounts: [],
            sectionName: null,
            lastCookedAt: null,
            modifier: null,
            recipe: {
              id: RECIPE_CODE,
              name: "Roast chicken",
            },
          },
        ],
      },
    );

    expect(blocks[0]).toEqual({
      kind: "note",
      tone: "muted",
      text: "Recipes using Kosher salt. The exact product may vary.",
    });
    expect(blocks[1]).toMatchObject({
      kind: "records",
      rows: [
        expect.objectContaining({
          entity: "recipe",
          id: RECIPE_CODE,
          title: "Roast chicken",
        }),
      ],
    });
  });

  it("omits the ingredient disclaimer note when the ingredient has no recipe usages", async () => {
    const blocks = await productRecipeAppearancesReport(
      fromPartial<Database>({}),
      PRODUCT_ID,
      {
        loadLinkedIngredient: async () => ({
          id: INGREDIENT_ID,
          name: "Kosher salt",
          aliases: [],
        }),
        getRecipeUsagesForIngredient: async () => [],
      },
    );

    expect(blocks).toEqual([
      {
        kind: "records",
        rows: [],
        empty: "Not used in any recipes yet.",
        actions: [],
        thumbnail: "small",
      },
    ]);
  });
});
