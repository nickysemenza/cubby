import { recipeDecisions } from "@cubby/schemas/recipe-shared";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  computeRecipeCosting,
  computeRecipeCostingList,
  type RecipeCostingIngredient,
  type RecipeCostingInput,
  toWAmount,
} from "~/lib/recipe-costing";
import {
  applySubRecipeDecision,
  collectDecisionSubstituteIds,
  collectSubRecipeLinePaths,
  type DecisionRecipeGraph,
  hasNutritionAffectingDecisions,
  joinLinePath,
  newRecipeProductChoices,
  pruneDefaultDecisions,
  recipeProductChoiceFits,
  resolveLineChoice,
  toWLineOption,
  toWRecipeDecisions,
  withoutRecipeProductChoices,
} from "~/lib/recipe-decisions";
import {
  getRecipeIngredientName,
  recipeLinkSignature,
} from "~/lib/recipe-graph";
import { expandRecipeNeeds } from "~/server/lib/recipe-availability";

const now = new Date("2026-01-01T00:00:00.000Z");

describe("recipe-decisions pure helpers", () => {
  it("saves, clears and copies product decisions by exact line path", () => {
    const productId = testShortcode("product", "selected");
    const path = "sauce/paste";
    const decisions = recipeDecisions.parse({
      [path]: { productId, excluded: false },
      "sibling/paste": { optionIndex: 1 },
    });
    expect(hasNutritionAffectingDecisions({ [path]: { productId } })).toBe(
      true,
    );
    expect(toWRecipeDecisions(decisions)[path]?.product_id).toBe(productId);
    expect(newRecipeProductChoices(decisions)).toEqual([[path, productId]]);
    expect(newRecipeProductChoices(decisions, decisions)).toEqual([]);
    expect(withoutRecipeProductChoices(decisions)).toEqual({
      [path]: { excluded: false },
      "sibling/paste": { optionIndex: 1 },
    });
    expect(
      applySubRecipeDecision(decisions, [], path, { optionIndex: 1 }, "single"),
    ).toEqual({
      [path]: { optionIndex: 1, excluded: false },
      "sibling/paste": { optionIndex: 1 },
    });
  });

  it("validates membership against the resolved alternative on the actual line", () => {
    const primary = testShortcode("ingredient", "primary");
    const alternate = testShortcode("ingredient", "alternate");
    const row = {
      id: "line",
      type: "ingredient" as const,
      ingredient: { id: primary, name: "Primary" },
      amounts: [{ value: 100, unit: "g" }],
      options: [
        {
          type: "ingredient" as const,
          ingredient: { id: alternate, name: "Alternative" },
        },
      ],
    };
    const resolved = resolveLineChoice(
      row,
      "line",
      {},
      { line: { optionIndex: 1 } },
    );
    expect(recipeProductChoiceFits(resolved, alternate)).toBe(true);
    expect(recipeProductChoiceFits(resolved, primary)).toBe(false);
    expect(recipeProductChoiceFits(resolved, undefined)).toBe(false);
    expect(
      recipeProductChoiceFits({ ...resolved, excluded: true }, alternate),
    ).toBe(false);
    expect(recipeProductChoiceFits(undefined, alternate)).toBe(false);
  });

  it("joins paths cleanly without leading or trailing slashes", () => {
    expect(joinLinePath("", "row-1")).toBe("row-1");
    expect(joinLinePath("row-sauce", "row-spice")).toBe("row-sauce/row-spice");
    expect(joinLinePath("row-sauce", "")).toBe("row-sauce");
  });

  it("detects option/exclude/on_hand/substitute/override decisions that can affect totals", () => {
    expect(hasNutritionAffectingDecisions(undefined)).toBe(false);
    expect(hasNutritionAffectingDecisions({})).toBe(false);
    expect(
      hasNutritionAffectingDecisions({
        "row-sauce": { subRecipeMode: "on_hand" },
      }),
    ).toBe(true);
    expect(
      hasNutritionAffectingDecisions({
        "row-sauce": { optionIndex: 1 },
      }),
    ).toBe(true);
    expect(
      hasNutritionAffectingDecisions({
        "row-sauce": { optionIndex: 0 },
      }),
    ).toBe(true);
    expect(
      hasNutritionAffectingDecisions({
        "row-garnish": { excluded: true },
      }),
    ).toBe(true);
    expect(
      hasNutritionAffectingDecisions({
        "row-sub": {
          substituteIngredientId: testShortcode("ingredient", "dec-sub"),
        },
      }),
    ).toBe(true);
    expect(
      hasNutritionAffectingDecisions({
        "row-amt": { amountsOverride: [{ value: 50, unit: "g" }] },
      }),
    ).toBe(true);
  });

  it("prunes default fields while preserving explicit optionIndex 0 and excluded: false", () => {
    const subId = testShortcode("ingredient", "dec-prune-sub");
    const pruned = pruneDefaultDecisions({
      "row-default": { subRecipeMode: "expand" },
      "row-opt-in": { excluded: false, subRecipeMode: "expand" },
      "row-keep-zero": { optionIndex: 0, excluded: false },
      "row-on-hand": { subRecipeMode: "on_hand" },
      "row-sub": { substituteIngredientId: subId },
    });
    expect(pruned).toEqual({
      "row-opt-in": { excluded: false },
      "row-keep-zero": { optionIndex: 0, excluded: false },
      "row-on-hand": { subRecipeMode: "on_hand" },
      "row-sub": { substituteIngredientId: subId },
    });
    expect(collectDecisionSubstituteIds(pruned)).toEqual([subId]);
  });

  it("converts decisions to snake_case wire shape with substitute names", () => {
    const subId = testShortcode("ingredient", "dec-wire-sub");
    const w = toWRecipeDecisions(
      {
        "r-1": {
          optionIndex: 1,
          subRecipeMode: "on_hand",
          amountsOverride: [{ value: 2, unit: "tbsp", upperValue: 3 }],
        },
        "r-2": {
          excluded: true,
          substituteIngredientId: subId,
        },
      },
      { [subId]: "smoked paprika" },
    );
    expect(w).toEqual({
      "r-1": {
        option_index: 1,
        sub_recipe_mode: "on_hand",
        amounts_override: [{ value: 2, unit: "tbsp", upper_value: 3 }],
      },
      "r-2": {
        excluded: true,
        substitute_ingredient_id: subId,
        substitute_ingredient_name: "smoked paprika",
      },
    });
  });

  it("mirrors 3-layer precedence and collects transitive sub-recipe occurrences", () => {
    const rootId = testShortcode("recipe", "dec-root");
    const sauceId = testShortcode("recipe", "dec-sauce");
    const spiceId = testShortcode("recipe", "dec-spice");
    const jarId = testShortcode("ingredient", "dec-spice-jar");
    const seedId = testShortcode("ingredient", "dec-spice-seed");

    const spiceRecipe: DecisionRecipeGraph = {
      id: spiceId,
      defaultSubstituteIngredientId: jarId,
      defaultSubstituteIngredientName: "jarred spice",
      sections: [
        {
          ingredients: [
            {
              id: "r-seed",
              type: "ingredient",
              ingredient: { id: seedId, name: "whole seeds" },
              amounts: [{ value: 100, unit: "g" }],
            },
          ],
        },
      ],
    };
    const sauceRecipe: DecisionRecipeGraph = {
      id: sauceId,
      sections: [
        {
          ingredients: [
            {
              id: "r-spice-in-sauce",
              type: "recipe",
              recipe: { id: spiceId, name: "Spice Mix" },
              amounts: [{ value: 10, unit: "g" }],
              options: [
                {
                  type: "ingredient",
                  ingredient: { id: jarId, name: "store-bought spice" },
                  amounts: [{ value: 8, unit: "g" }],
                },
              ],
            },
          ],
        },
      ],
    };
    const rootRecipe: DecisionRecipeGraph = {
      id: rootId,
      sections: [
        {
          ingredients: [
            {
              id: "r-sauce",
              type: "recipe",
              recipe: { id: sauceId, name: "Sauce" },
              amounts: [{ value: 1, unit: "batch" }],
            },
            {
              id: "r-spice-direct",
              type: "recipe",
              recipe: { id: spiceId, name: "Spice Mix" },
              amounts: [{ value: 5, unit: "g" }],
              options: [
                {
                  type: "ingredient",
                  ingredient: { id: jarId, name: "store-bought spice" },
                  amounts: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const recipeMap = {
      [sauceId]: sauceRecipe,
      [spiceId]: spiceRecipe,
    };

    const paths = collectSubRecipeLinePaths(rootRecipe, recipeMap, spiceId);
    expect(paths).toEqual(["r-sauce/r-spice-in-sauce", "r-spice-direct"]);

    // Layer 2: RecipeDefault picks Option 1 matching jarId with its custom 8 g amount.
    const nestedRow = sauceRecipe.sections[0]!.ingredients[0]!;
    const defaultResolved = resolveLineChoice(
      nestedRow,
      "r-sauce/r-spice-in-sauce",
      recipeMap,
      {},
    );
    expect(defaultResolved.decisionSource).toBe("recipe_default");
    expect(defaultResolved.activeOptionIndex).toBe(1);
    expect(defaultResolved.targetId).toBe(jarId);
    expect(defaultResolved.amounts).toEqual([{ value: 8, unit: "g" }]);

    // Apply scope="all" to force homemade (optionIndex: 0) on both occurrences, then override single path.
    const allHomemade = applySubRecipeDecision(
      {},
      paths,
      "r-spice-direct",
      { optionIndex: 0 },
      "all",
    );
    expect(allHomemade).toEqual({
      "r-sauce/r-spice-in-sauce": { optionIndex: 0 },
      "r-spice-direct": { optionIndex: 0 },
    });

    const singleOverride = applySubRecipeDecision(
      allHomemade,
      paths,
      "r-spice-direct",
      { optionIndex: 1 },
      "single",
    );
    expect(singleOverride).toEqual({
      "r-sauce/r-spice-in-sauce": { optionIndex: 0 },
      "r-spice-direct": { optionIndex: 1 },
    });

    // Layer 1: explicit decision overrides recipe_default on the nested path.
    const explicitResolved = resolveLineChoice(
      nestedRow,
      "r-sauce/r-spice-in-sauce",
      recipeMap,
      allHomemade,
    );
    expect(explicitResolved.decisionSource).toBe("decision");
    expect(explicitResolved.activeOptionIndex).toBe(0);
    expect(explicitResolved.targetId).toBe(spiceId);

    // Layer 3: primary fallback when neither explicit decision nor recipe default applies.
    const sauceRow = rootRecipe.sections[0]!.ingredients[0]!;
    const primaryResolved = resolveLineChoice(
      sauceRow,
      "r-sauce",
      recipeMap,
      {},
    );
    expect(primaryResolved.decisionSource).toBe("primary");
    expect(primaryResolved.activeOptionIndex).toBe(0);
    expect(primaryResolved.targetId).toBe(sauceId);
  });

  it("includes defaultSubstituteIngredientId in recipeLinkSignature", () => {
    const rId = testShortcode("recipe", "dec-sig");
    const subId = testShortcode("ingredient", "dec-sig-sub");
    const base = { id: rId, sections: [{ ingredients: [] }] };
    const withSub = { ...base, defaultSubstituteIngredientId: subId };
    expect(recipeLinkSignature([base])).not.toBe(
      recipeLinkSignature([withSub]),
    );
  });
});

describe("WASM boundary round-trip for RecipeDecisions", () => {
  it("switches options transitively and keeps duplicate roots isolated via computeRecipeCostingList", () => {
    const rootId = testShortcode("recipe", "wasm-root");
    const spiceId = testShortcode("recipe", "wasm-spice");
    const seedId = testShortcode("ingredient", "wasm-seed");
    const jarId = testShortcode("ingredient", "wasm-jar");
    const seedProdId = testShortcode("product", "wasm-seed-prod");
    const jarProdId = testShortcode("product", "wasm-jar-prod");

    const spiceRecipe: RecipeCostingInput = {
      id: spiceId,
      yield: { value: 100, unit: "g" },
      sections: [
        {
          name: null,
          ingredients: [
            {
              id: "r-seed",
              type: "ingredient",
              recipe: null,
              ingredient: {
                id: seedId,
                name: "whole seeds",
                createdAt: now,
                updatedAt: now,
              },
              amounts: [{ value: 100, unit: "g" }],
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
      ],
    };

    const rootRecipe: RecipeCostingInput = {
      id: rootId,
      yield: { value: 2, unit: "serving" },
      sections: [
        {
          name: null,
          ingredients: [
            {
              id: "r-spice",
              type: "recipe",
              ingredient: null,
              recipe: {
                id: spiceId,
                name: "Spice Mix",
                yield: spiceRecipe.yield,
              },
              amounts: [{ value: 100, unit: "g" }],
              options: [
                {
                  id: "00000000-0000-4000-8000-000000000099",
                  sortOrder: 0,
                  type: "ingredient",
                  ingredient: {
                    id: jarId,
                    name: "jarred spice",
                    createdAt: now,
                    updatedAt: now,
                  },
                  recipe: null,
                  amounts: [{ value: 100, unit: "g" }],
                  quantity: null,
                  modifier: null,
                },
              ],
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
      ],
    };

    const ingMap: Record<string, RecipeCostingIngredient> = {
      [seedId]: {
        id: seedId,
        name: "whole seeds",
        naKinds: [],
        product: [
          {
            id: seedProdId,
            price: null,
            measuredPrices: [],
            unitMappings: [
              {
                id: "um-seed",
                a: { value: 100, unit: "g" },
                b: { value: 10, unit: "dollar" },
                source: "manual",
                sourceMetadata: { type: "product", productId: seedProdId },
                createdAt: now,
                updatedAt: now,
              },
            ],
            food: null,
            labelNutrition: null,
            fdc_id: null,
            primaryGtin: null,
          },
        ],
      },
      [jarId]: {
        id: jarId,
        name: "jarred spice",
        naKinds: [],
        product: [
          {
            id: jarProdId,
            price: null,
            measuredPrices: [],
            unitMappings: [
              {
                id: "um-jar",
                a: { value: 100, unit: "g" },
                b: { value: 2, unit: "dollar" },
                source: "manual",
                sourceMetadata: { type: "product", productId: jarProdId },
                createdAt: now,
                updatedAt: now,
              },
            ],
            food: null,
            labelNutrition: null,
            fdc_id: null,
            primaryGtin: null,
          },
        ],
      },
    };

    const list = computeRecipeCostingList(
      [rootRecipe, rootRecipe],
      ingMap,
      getRecipeIngredientName,
      { [spiceId]: spiceRecipe },
      { rootDecisions: [{}, { "r-spice": { optionIndex: 1 } }] },
    );
    expect(list[0]?.totals.price).toBeCloseTo(10, 4);
    expect(list[1]?.totals.price).toBeCloseTo(2, 4);

    // Single-root convenience wrapper with decisions + on_hand check
    const onHandCosting = computeRecipeCosting(
      [rootRecipe],
      ingMap,
      getRecipeIngredientName,
      { [spiceId]: spiceRecipe },
      { decisions: { "r-spice": { subRecipeMode: "on_hand" } } },
    ).get(rootId);
    expect(onHandCosting?.totals.price).toBeCloseTo(10, 4);

    // Needs WASM round-trip: on_hand drops child needs while emitting decision node
    const opt = rootRecipe.sections[0]!.ingredients[0]!.options![0]!;
    const needs = expandRecipeNeeds({
      lines: [
        {
          recipe_id: rootId,
          scale: 1,
          line_index: 0,
          decisions: toWRecipeDecisions({
            "r-spice": { subRecipeMode: "on_hand" },
          }),
        },
      ],
      recipes: [
        {
          id: rootId,
          name: "Root",
          rows: [
            {
              id: "r-spice",
              kind: "recipe",
              target_id: spiceId,
              name: "Spice Mix",
              amounts: [toWAmount({ value: 100, unit: "g" })],
              options: [toWLineOption(opt)],
            },
          ],
        },
        {
          id: spiceId,
          name: "Spice Mix",
          recipe_yield: toWAmount({ value: 100, unit: "g" }),
          rows: [
            {
              id: "r-seed",
              kind: "ingredient",
              target_id: seedId,
              name: "whole seeds",
              amounts: [toWAmount({ value: 100, unit: "g" })],
            },
          ],
        },
      ],
    });
    expect(needs.needs).toHaveLength(0);
    expect(needs.blocked).toHaveLength(0);
    expect(needs.decision_nodes).toHaveLength(1);
    expect(needs.decision_nodes?.[0]?.sub_recipe_mode).toBe("on_hand");
  });
});
