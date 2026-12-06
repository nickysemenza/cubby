import { testShortcode } from "@cubby/schemas/testing";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { describe, expect, it } from "vitest";

import {
  computeRecipeCosting,
  type RecipeCostingIngredient,
  type RecipeCostingInput,
  recipeWasmInput,
} from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { estimateIngredientShortfallCost } from "~/server/domains/recipe/service/availability.service";

import { collectCostingIngredientIds } from "./recipe-costing";

const now = new Date("2026-01-01T00:00:00.000Z");

describe("recipe-costing v2 wiring", () => {
  it("serializes v2 quantity, optional, usage, density_qualifier, alternate_ingredient_ids, and recipe_yield_equivalents into WASM costing", () => {
    const parentRecipeId = testShortcode("recipe", "v2-pancakes");
    const subRecipeId = testShortcode("recipe", "v2-sauce");
    const tomatoId = testShortcode("ingredient", "v2-tomatoes");
    const alternateId = testShortcode("ingredient", "v2-passata");
    const tomatoProductId = testShortcode("product", "v2-tomato-can");

    const subRecipe: RecipeCostingInput = {
      id: subRecipeId,
      yield: {
        value: 2,
        unit: "cup",
        raw: "Makes 2 cups (480 g)",
        equivalents: [
          { value: 2, unit: "cup", unitKind: "volume" },
          { value: 480, unit: "g", unitKind: "weight" },
        ],
      },
      sections: [
        {
          name: "Base",
          ingredients: [
            {
              id: "row-sub-1",
              type: "ingredient",
              recipe: null,
              ingredient: {
                id: tomatoId,
                name: "crushed tomatoes",
                createdAt: now,
                updatedAt: now,
              },
              amounts: [{ value: 2, unit: "can" }],
              rawLine: "2 (14.5 oz) cans crushed tomatoes",
              modifier: null,
              parserVersion: "2.0.0",
              optional: false,
              usage: "normal",
              form: null,
              densityQualifier: "crushed",
              itemsRelation: "alternate",
              options: [
                {
                  id: "00000000-0000-4000-8000-000000000010",
                  sortOrder: 0,
                  type: "ingredient",
                  ingredient: {
                    id: alternateId,
                    name: "passata",
                    createdAt: now,
                    updatedAt: now,
                  },
                  recipe: null,
                  amounts: [],
                  quantity: null,
                  modifier: null,
                },
              ],
              // Structured per_unit container size -> effective 29 oz
              quantity: {
                kind: "measured",
                value: {
                  equivalents: [
                    {
                      terms: [
                        {
                          measure: { unit: "can", value: 2 },
                          per_unit: { unit: "oz", value: 14.5 },
                        },
                      ],
                    },
                  ],
                },
              },
              parseQuality: {
                confidence: "high",
                fell_back: false,
                unparsed_digit: false,
                ambiguous_unit: false,
                compound_sum: false,
                container_size: true,
                alternate_items: false,
              },
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
      ],
    };

    const parentRecipe: RecipeCostingInput = {
      id: parentRecipeId,
      yield: { value: 4, unit: "serving" },
      sections: [
        {
          name: "Assembly",
          ingredients: [
            {
              id: "row-parent-1",
              type: "recipe",
              ingredient: null,
              recipe: {
                id: subRecipeId,
                name: "Tomato Sauce",
                yield: subRecipe.yield,
              },
              // References sub-recipe by weight (240 g = half of 480 g equivalent!),
              // even though primary yield is in volume ("2 cup").
              amounts: [{ value: 240, unit: "g" }],
              rawLine: "240 g Tomato Sauce",
              modifier: null,
              parserVersion: "2.0.0",
              optional: false,
              usage: "normal",
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
      ],
    };

    expect(collectCostingIngredientIds([subRecipe])).toEqual([
      tomatoId,
      alternateId,
    ]);

    const wasmSub = recipeWasmInput(subRecipe, getRecipeIngredientName);
    expect(wasmSub.recipe_yield).toEqual({ value: 2, unit: "cup" });
    expect(wasmSub.recipe_yield_equivalents).toEqual([
      { value: 2, unit: "cup" },
      { value: 480, unit: "g" },
    ]);
    expect(wasmSub.rows[0]).toMatchObject({
      optional: false,
      usage: "normal",
      density_qualifier: "crushed",
      options: [
        {
          kind: "ingredient",
          target_id: alternateId,
          name: "passata",
          amounts: [],
        },
      ],
      quantity: {
        kind: "measured",
        value: {
          equivalents: [
            {
              terms: [
                {
                  measure: { unit: "can", value: 2 },
                  per_unit: { unit: "oz", value: 14.5 },
                },
              ],
            },
          ],
        },
      },
    });

    // Product priced at $4 per 29 oz -> sub-recipe costs $4, parent uses 240g/480g = $2!
    const ingMap: Record<string, RecipeCostingIngredient> = {
      [tomatoId]: {
        id: tomatoId,
        name: "crushed tomatoes",
        naKinds: [],
        product: [
          {
            id: tomatoProductId,
            price: 4,
            unitMappings: [
              {
                id: "um-tomato-1",
                a: { value: 1, unit: "each" },
                b: { value: 29, unit: "oz" },
                source: "manual",
                sourceMetadata: { type: "product", productId: tomatoProductId },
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
      [alternateId]: {
        id: alternateId,
        name: "passata",
        naKinds: [],
        product: [],
      },
    };

    const result = computeRecipeCosting(
      [parentRecipe],
      ingMap,
      getRecipeIngredientName,
      { [subRecipeId]: subRecipe },
    );
    const costed = result.get(parentRecipeId);
    expect(costed?.totals.price).toBeCloseTo(2, 4);
  });

  it("picks the cheapest priced product for availability shortfall costing", () => {
    const butterId = testShortcode("ingredient", "v2-butter");
    const expensiveProductId = testShortcode("product", "v2-butter-expensive");
    const cheapProductId = testShortcode("product", "v2-butter-cheap");
    const expensiveMappings: UnitMapping[] = [
      {
        a: { value: 1, unit: "each" },
        b: { value: 1000, unit: "g" },
        source: "manual",
        sourceMetadata: { type: "product", productId: expensiveProductId },
      },
      {
        a: { value: 1, unit: "each" },
        b: { value: 12, unit: "dollar" },
        source: "manual",
        sourceMetadata: { type: "product", productId: expensiveProductId },
      },
    ];
    const cheapMappings: UnitMapping[] = [
      {
        a: { value: 1, unit: "each" },
        b: { value: 1000, unit: "g" },
        source: "manual",
        sourceMetadata: { type: "product", productId: cheapProductId },
      },
      {
        a: { value: 1, unit: "each" },
        b: { value: 5, unit: "dollar" },
        source: "manual",
        sourceMetadata: { type: "product", productId: cheapProductId },
      },
    ];
    const pricedMappings = new Map([
      [butterId, [expensiveMappings, cheapMappings]],
    ]);

    const cost = estimateIngredientShortfallCost(
      pricedMappings,
      butterId,
      "g",
      500,
    );
    expect(cost).toBeCloseTo(2.5, 4);
  });
});
