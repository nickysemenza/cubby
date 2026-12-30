import type { CookbookRecipe } from "@cubby/schemas/cookbook";
import type { RawRecipeOutput } from "@cubby/schemas/recipe-raw-read";
import { testShortcode } from "@cubby/schemas/testing";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { describe, expect, it } from "vite-plus/test";

import { comparisonPricePositions } from "~/domains/product/comparison-price-positions";

import { normalizeImportYield } from "./import-recipe-normalizer";
import { tryFormatAmount } from "./quantity-presentation-core";
import {
  convertAmountToPrice,
  safeConvertAmount,
  toWAmount,
} from "./recipe-costing";
import {
  costRecipe,
  cups,
  each,
  g,
  ingredientWith,
  makeEntry,
  makeProduct,
  normalizeIngredientMap,
} from "./recipe-costing.fixtures";
import {
  type DecisionRecipeGraph,
  resolveRecipeDecisions,
} from "./recipe-decisions";
import {
  cookbookRecipeSignature,
  recipeOutSignature,
} from "./recipe-signature";
import { deriveRecipeTotalsGaps, suggestionFor } from "./recipe-totals-gaps";
import { formatUnitPrice } from "./unit-price-format";

describe("single-amount costing ranges", () => {
  it("converts and formats the bounds of both persisted and engine amounts", () => {
    const amount = { value: 2, unit: "each", upperValue: 3 };
    const mappings = [manualUnitMapping(each(1), { value: 2, unit: "dollar" })];
    const expected = { value: 4, unit: "$", upper_value: 6 };
    const persisted = convertAmountToPrice(amount, mappings)._unsafeUnwrap();
    const engine = safeConvertAmount(
      toWAmount(amount),
      mappings,
      "money",
    )._unsafeUnwrap();

    expect(tryFormatAmount(persisted)).toBe("$4 - $6");
    expect(persisted).toEqual(expected);
    expect(engine).toEqual(persisted);
  });
});

describe("recipe decision graph", () => {
  it("resolves the passed root when the closure carries an older graph with that ID", () => {
    const rootId = testShortcode("recipe", "recipe");
    const ingredient = {
      id: testShortcode("ingredient", "sauce"),
      name: "Sauce",
    };
    const graph = (lineId: string): DecisionRecipeGraph => ({
      id: rootId,
      sections: [
        {
          ingredients: [
            { id: lineId, type: "ingredient", ingredient, amounts: [cups(1)] },
          ],
        },
      ],
    });

    const result = resolveRecipeDecisions(graph("current-line"), {
      [rootId]: graph("old-line"),
    });
    expect([...result.resolvedByPath.keys()]).toEqual(["current-line"]);
    expect(result.resolvedByPath.get("current-line")?.targetId).toBe(
      ingredient.id,
    );
  });
});

const cookbookItem = (recipeYield: string): CookbookRecipe => ({
  kind: "recipe",
  id: "recipe",
  title: "Sauce",
  name: "Sauce",
  meta: { description: [], equipment: [], recipe_yield: recipeYield },
  sections: [],
  notes: [],
  photos: [],
  span: { start: 0, end: 1, doc_path: "chapter.xhtml" },
});

describe("cookbook yield signatures", () => {
  it.each([
    ["Makes 4 to 6 cups", "Makes 4 to 8 cups"],
    ["Makes 1 loaf (800 g)", "Makes 1 loaf (900 g)"],
    ["Makes 1 loaf, serves 4 to 6", "Makes 1 loaf, serves 4 to 8"],
  ])("detects a yield edit from %s to %s", (initial, edited) => {
    const normalized = normalizeImportYield(initial);
    const stored = {
      yield: normalized.yield,
      servings: normalized.servingsFromYield,
      tags: [],
      notes: null,
      sections: [],
    } as unknown as RawRecipeOutput;
    const storedSignature = recipeOutSignature(stored);

    expect(cookbookRecipeSignature(cookbookItem(initial))).toBe(
      storedSignature,
    );
    expect(cookbookRecipeSignature(cookbookItem(edited))).not.toBe(
      storedSignature,
    );
  });
});

describe("recipe totals gap units", () => {
  it("uses the volume price blocker even when a count weight blocker comes first", () => {
    const ingredient = ingredientWith("sauce", "Sauce", [
      makeProduct("sauce", {
        fdc: 1234,
        mappings: [
          { a: each(1), b: { value: 2, unit: "dollar" } },
          { a: cups(1), b: g(200) },
        ],
      }),
    ]);
    const ingredients = { sauce: ingredient };
    const countRow = makeEntry("sauce", "Sauce", [each(1)]);
    const volumeRow = {
      ...makeEntry("sauce", "Sauce", [cups(1)]),
      id: "volume",
    };
    const costing = costRecipe([countRow, volumeRow], ingredients);
    expect(costing.rows.map((row) => row.totalsMissing)).toMatchObject([
      { price: false, weight: true },
      { price: true, weight: false },
    ]);

    const gaps = deriveRecipeTotalsGaps(
      costing,
      normalizeIngredientMap(ingredients),
    );
    expect(gaps).toMatchObject([
      {
        kind: "add-purchase-mapping",
        lineKind: "volume",
        lineUnit: "cup",
        missing: { price: true, weight: true },
      },
    ]);
    expect(suggestionFor(gaps[0]!).lead).toContain("$4.00 for 1 qt");
  });
});

describe("unit price comparisons", () => {
  it("distinguishes small unit prices that differ by more than one percent", () => {
    const low = { price: 0.000012, unit: "g" };
    const high = { price: 0.000014, unit: "g" };
    const positions = comparisonPricePositions([
      { id: "low", unitPrice: low },
      { id: "high", unitPrice: high },
    ]);

    expect([...positions.unitPrice]).toEqual([
      ["low", "Low"],
      ["high", "High"],
    ]);
    expect(formatUnitPrice(low.price)).toBe("$0.000012");
    expect(formatUnitPrice(high.price)).toBe("$0.000014");
  });

  it("keeps the nonzero threshold below the comparable precision floor", () => {
    expect(formatUnitPrice(0.000004)).toBe("<$0.00001");
    expect(formatUnitPrice(0)).toBe("$0");
  });
});
