import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import {
  buildNutrition,
  withMacros,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { recipeTopLevel, type SectionIngredient } from "@cubby/schemas/recipe";
import { testCompleteDataQuality, testShortcode } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import { servingBasisFixture } from "~/domains/recipe/ui/recipe-read.fixtures";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { scaleEstimate } from "~/lib/nutrition-estimates";
import {
  recipeServingBoundsForRead,
  resolveRecipeServingBounds,
} from "~/lib/recipe-servings";

import {
  buildRecipeKicker,
  getEffectiveServings,
  getIngredientName,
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
  expect(
    getEffectiveServings({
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
    }),
  ).toBe(4);
  expect(
    getEffectiveServings({
      fields: {
        servings: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
            "servings"
          ],
          null,
        ),
      },

      yield: { value: 2.5, unit: "servings" },
    }),
  ).toBeNull();
  expect(
    getServingBasis({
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
    }),
  ).toEqual({ divisor: 4, noun: "serving" });
});

it("recipe utils", () => {
  const recipe: RecipeOut = entityReadFixture(
    entityFieldEnvelopeSchemas.recipe.detail,
    {
      fields: {
        images: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape["images"],
          [],
        ),
        dataQuality: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
            "dataQuality"
          ],
          testCompleteDataQuality(),
        ),
      },
      sections: [
        {
          ingredients: [],
          instructions: [],
          id: "00000000-0000-4000-8000-000000000001",
          name: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          ingredients: [
            {
              id: "00000000-0000-4000-8000-000000000002",
              type: "ingredient",
              createdAt: new Date(),
              updatedAt: new Date(),
              recipe: null,
              ingredient: {
                id: testShortcode("ingredient", "ING-2345"),
                name: "flour-i",
                createdAt: new Date(),
                updatedAt: new Date(),
              },
              amounts: [],
            },
            {
              id: "00000000-0000-4000-8000-000000000003",
              type: "recipe",
              createdAt: new Date(),
              updatedAt: new Date(),
              ingredient: null,
              recipe: entityReadFixture(recipeTopLevel, {
                id: testShortcode("recipe", "RCP-2345"),
                name: "flour-r",
                createdAt: new Date(),
                updatedAt: new Date(),
                meta: null,
                forkedFromRecipeId: null,
                forkedFromRecipeName: null,
              }),
              amounts: [],
            },
          ],
          instructions: [{ instruction: "Mix ingredients" }],
          id: "00000000-0000-4000-8000-000000000004",
          name: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      id: testShortcode("recipe", "RCP-2346"),
      name: "",
      meta: null,

      createdAt: new Date(),
      updatedAt: new Date(),
      forkedFromRecipeId: null,
      forkedFromRecipeName: null,
    },
  );
  let si: SectionIngredient | undefined = recipe.sections[1]?.ingredients[0];
  expect(si).toBeDefined();
  if (!si) return;
  expect(getIngredientName(si)).toEqual("flour-i");
  si = recipe.sections[1]?.ingredients[1];
  expect(si).toBeDefined();
  if (!si) return;
  expect(getIngredientName(si)).toEqual("flour-r");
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
            entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
              "servings"
            ],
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
            entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
              "servings"
            ],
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
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
            "servings"
          ],
          2,
        ),
      },
    },
    "serving",
    recipeScale,
  );
  expect(150 * recipeScale * basis.factor).toBeCloseTo(75);
  expect(250 * recipeScale * basis.factor).toBeCloseTo(125);
});

/**
 * A unitless yield carries the parser's "whole" sentinel; formatYield drops it
 * so "18 whole" renders as "18". Real units render normally.
 */
it("formatYield drops the bare-count 'whole' unit", () => {
  expect(formatYield({ value: 18, unit: "whole" })).toEqual("18");
  // Real units render normally:
  expect(formatYield({ value: 12, unit: "servings" })).toEqual("12 servings");
});

it("getServingBasis prefers servings and labels yield units", () => {
  const base: RecipeOut = entityReadFixture(
    entityFieldEnvelopeSchemas.recipe.detail,
    {
      fields: {
        images: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape["images"],
          [],
        ),
        dataQuality: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
            "dataQuality"
          ],
          testCompleteDataQuality(),
        ),
      },
      id: testShortcode("recipe", "RCP-2347"),
      name: "Recipe",
      meta: null,

      sections: [],

      createdAt: new Date(),
      updatedAt: new Date(),
      forkedFromRecipeId: null,
      forkedFromRecipeName: null,
    },
  );

  expect(
    getServingBasis({
      ...base,
      fields: {
        ...base.fields,
        servings: fieldValueFixture(
          entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape[
            "servings"
          ],
          4,
        ),
      },
    }),
  ).toEqual({
    divisor: 4,
    noun: "serving",
  });
  expect(
    getServingBasis(
      servingBasisFixture({ ...base, yield: { value: 12, unit: "churros" } }),
    ),
  ).toEqual({ divisor: 12, noun: "churro" });
  expect(
    getServingBasis(
      servingBasisFixture({ ...base, yield: { value: 2, unit: "whole" } }),
    ),
  ).toEqual({ divisor: 2, noun: "each" });
  expect(
    getServingBasis(
      servingBasisFixture({ ...base, yield: { value: 1, unit: "loaf" } }),
    ),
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

type RecipeOut = DetailRecordOf<"recipe">;
