import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import {
  buildNutrition,
  withMacros,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { recipeServingsForRead } from "@cubby/schemas/recipe-shared";
import { testShortcode } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import { servingBasisFixture } from "~/domains/recipe/ui/recipe-read.fixtures";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { scaleEstimate } from "~/lib/nutrition-estimates";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import {
  recipeServingBoundsForRead,
  resolveRecipeServingBounds,
} from "~/lib/recipe-servings";

import {
  buildRecipeKicker,
  getRecipeNutritionBasis,
  getServingBasis,
  recipeMacroSegments,
} from "./recipe-utils";
import { formatYield } from "./recipe-yield";

it("ranges inherited servings but preserves a stored serving count at the same minimum", () => {
  const recipeYield = {
    value: 4,
    unit: "servings",
    upperValue: 6,
    raw: "Serves 4–6",
  };
  const explicit = servingBasisFixture({ servings: 4, yield: recipeYield });
  const inherited = {
    ...explicit,
    fields: {
      servings: {
        ...explicit.fields.servings,
        current: {
          ...explicit.fields.servings.current,
          assignment: { kind: "inherit" as const },
        },
      },
    },
  };
  expect(recipeServingBoundsForRead(explicit)).toEqual({ lower: 4 });
  expect(
    resolveRecipeServingBounds({ servings: 4, yield: recipeYield }),
  ).toEqual({ lower: 4 });
  expect(recipeServingBoundsForRead(inherited)).toEqual({ lower: 4, upper: 6 });
  const basis = getRecipeNutritionBasis(inherited, "serving", 2);
  expect(
    scaleEstimate(
      {
        status: "complete",
        lower: 2400,
        upper: null,
        coverage: { covered: 1, total: 1 },
      },
      basis.factor,
      basis.upperFactor,
    ),
  ).toMatchObject({ status: "complete", lower: 200, upper: 300 });
  expect(
    buildRecipeKicker({ yield: recipeYield, servings: { lower: 4, upper: 6 } }),
  ).toEqual(["Makes 4–6 servings"]);
});

it("reads the serving envelope without recomputing a fallback from yield", () => {
  const inherited = {
    yield: { value: 10, unit: "servings" },
    fields: {
      servings: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: 4 },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  } satisfies Parameters<typeof recipeServingsForRead>[0];
  expect(recipeServingsForRead(inherited)).toBe(4);
  expect(
    recipeServingsForRead({
      fields: {
        servings: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape.servings,
          null,
        ),
      },

      yield: { value: 2.5, unit: "servings" },
    }),
  ).toBeNull();
  expect(getServingBasis(inherited)).toEqual({ divisor: 4, noun: "serving" });
});

it("reads the linked name from an ingredient or sub-recipe line", () => {
  expect(
    getRecipeIngredientName({
      type: "ingredient",
      ingredient: {
        id: testShortcode("ingredient", "ING-2345"),
        name: "flour-i",
      },
    }),
  ).toBe("flour-i");
  expect(
    getRecipeIngredientName({
      type: "recipe",
      recipe: { id: testShortcode("recipe", "RCP-2345"), name: "flour-r" },
    }),
  ).toBe("flour-r");
});

it("nutrition basis requires a serving count and preserves one serving", () => {
  expect(
    getRecipeNutritionBasis(
      servingBasisFixture({ yield: { value: 300, unit: "g" } }),
      "serving",
    ),
  ).toMatchObject({ basis: "whole", factor: 1, hasServing: false });
  expect(
    getRecipeNutritionBasis(
      {
        fields: {
          servings: fieldValueFixture(
            entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape
              .servings,
            1,
          ),
        },
        yield: { value: 300, unit: "g" },
      },
      "serving",
    ),
  ).toMatchObject({ basis: "serving", factor: 1, label: "per serving" });
  expect(
    getRecipeNutritionBasis(
      servingBasisFixture({ yield: { value: 4, unit: "servings" } }),
      "serving",
    ),
  ).toMatchObject({ basis: "serving", factor: 0.25 });
  expect(
    getRecipeNutritionBasis(
      {
        fields: {
          servings: fieldValueFixture(
            entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape
              .servings,
            4,
          ),
        },
      },
      "whole",
    ),
  ).toMatchObject({
    basis: "whole",
    factor: 1,
  });
});

it("keeps per-serving nutrition independent of fractional display rounding", () => {
  const recipeScale = 0.3333;
  const basis = getRecipeNutritionBasis(
    {
      fields: {
        servings: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape.servings,
          2,
        ),
      },
    },
    "serving",
    recipeScale,
  );
  expect(150 * recipeScale * basis.factor).toBeCloseTo(75);
});

it("formatYield drops the bare-count 'whole' unit", () => {
  expect(formatYield({ value: 18, unit: "whole" })).toEqual("18");
  expect(formatYield({ value: 12, unit: "servings" })).toEqual("12 servings");
});

it("getServingBasis prefers servings and labels yield units", () => {
  expect(getServingBasis(servingBasisFixture({ servings: 4 }))).toEqual({
    divisor: 4,
    noun: "serving",
  });
  expect(
    getServingBasis(
      servingBasisFixture({ yield: { value: 12, unit: "churros" } }),
    ),
  ).toEqual({ divisor: 12, noun: "churro" });
  expect(
    getServingBasis(
      servingBasisFixture({ yield: { value: 2, unit: "whole" } }),
    ),
  ).toEqual({ divisor: 2, noun: "each" });
  expect(
    getServingBasis(servingBasisFixture({ yield: { value: 1, unit: "loaf" } })),
  ).toBe(null);
});

it("shows partial macro figures with one coverage segment", () => {
  const partial = (lower: number): MeasureEstimate => ({
    status: "partial",
    lower,
    upper: null,
    coverage: {
      covered: 1,
      total: 1,
      alternativesCovered: 13,
      alternativesTotal: 33,
    },
  });
  const estimates = withMacros({
    cost: partial(4),
    nutrition: buildNutrition((key) => {
      const amounts = { kcal: 146, protein: 4, fat: 10, carbs: 12 };
      return key in amounts
        ? partial(amounts[key as keyof typeof amounts])
        : { status: "unavailable", reason: "no_data" };
    }),
  });
  expect(
    recipeMacroSegments(
      {
        estimates,
        price: 4,
        nutrients: {},
        weight: 0,
        totalIngredients: 1,
        missingByType: { price: [], weight: [], nutrients: [] },
        diagnostics: [],
      },
      { divisor: 2, noun: "serving" },
      { includeCost: false },
    ),
  ).toEqual({
    basisLabel: "per serving",
    parts: ["73+ kcal", "2+ g P", "5+ g F", "6+ g C", "coverage 13/33"],
  });
});
