import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";
const recipeOut = entityFieldEnvelopeSchemas.recipe.detail;
import type { Amount } from "@cubby/schemas/codec";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  testCompleteDataQuality,
  testEntityId,
  testShortcode,
} from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { getEffectiveServings } from "~/entity/presentation/recipe-utils";

import { scaleRecipe } from "./recipe-scaling";

const row = (id: string, amounts: Amount[]) =>
  ({
    id: testEntityId("recipe", `row-${id}`),
    type: "ingredient",
    amounts,
    modifier: null,
    rawLine: null,
    recipe: null,
    ingredient: {
      id: testShortcode("ingredient", `ING-${id}`),
      name: id,
      aliases: [],
      naKinds: [],
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
    },
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  }) as const;

const recipe = (
  ingredients: ReadonlyArray<ReturnType<typeof row>>,
  extra: {
    yield?: RecipeOut["yield"];
    fields?: Partial<RecipeOut["fields"]>;
  } = {},
): RecipeOut =>
  entityReadFixture(recipeOut, {
    id: testShortcode("recipe", "RCP-SCALE"),
    name: "R",
    meta: null,
    yield: null,
    ...extra,
    fields: {
      images: fieldValueFixture(
        entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape.images,
        [],
      ),
      tags: fieldValueFixture(
        entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape.tags,
        [],
      ),
      dataQuality: fieldValueFixture(
        entityFieldEnvelopeSchemas.recipe.detail.shape.fields.shape.dataQuality,
        testCompleteDataQuality(),
      ),
      servings: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: false,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "empty", reason: "unset" },
            provenance: null,
          },
        },
      },
      ...extra.fields,
    },
    notes: null,
    forkedFromRecipeId: null,
    forkedFromRecipeName: null,

    sections: [
      {
        id: testEntityId("recipe", "section"),
        name: null,
        instructions: [],
        ingredients,
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01"),
      },
    ],
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  });

const amountsOf = (r: RecipeOut, i = 0) =>
  r.sections[0]!.ingredients[i]!.amounts;

describe("scaleRecipe", () => {
  it("scales a weight amount", () => {
    const scaled = scaleRecipe(
      recipe([row("flour", [{ value: 100, unit: "g" }])]),
      2.5,
    );
    expect(amountsOf(scaled)[0]).toMatchObject({ value: 250, unit: "g" });
  });

  // The bug this file exists for: every amount used to be multiplied, so
  // doubling a recipe produced an 18-inch pie crust, a 700°F oven and a
  // 40-minute rest. Dimension/time/temperature are amounts, but not quantities.
  it.each([
    ["inch", 9],
    ["minute", 20],
    ["°F", 350],
  ])("does not scale a %s amount", (unit, value) => {
    const scaled = scaleRecipe(recipe([row("pan", [{ value, unit }])]), 2);
    expect(amountsOf(scaled)[0]).toMatchObject({ value, unit });
  });

  it("scales a countable amount on the same row as an unscalable one", () => {
    const scaled = scaleRecipe(
      recipe([
        row("crust", [
          { value: 1, unit: "whole" },
          { value: 9, unit: "inch" },
        ]),
      ]),
      2,
    );
    expect(amountsOf(scaled)[0]).toMatchObject({ value: 2, unit: "whole" });
    expect(amountsOf(scaled)[1]).toMatchObject({ value: 9, unit: "inch" });
  });

  it("scales both ends of a range", () => {
    const scaled = scaleRecipe(
      recipe([row("stock", [{ value: 2, unit: "cup", upperValue: 3 }])]),
      2,
    );
    expect(amountsOf(scaled)[0]).toMatchObject({ value: 4, upperValue: 6 });
  });

  // A scaled recipe that re-spelled its units would read differently from the
  // same recipe at 1×, which returns the input untouched.
  it("preserves the authored unit spelling", () => {
    const scaled = scaleRecipe(
      recipe([row("oil", [{ value: 2, unit: "tablespoons" }])]),
      2,
    );
    expect(amountsOf(scaled)[0]?.unit).toBe("tablespoons");
  });

  it("scales yield and servings", () => {
    const scaled = scaleRecipe(
      recipe([row("flour", [{ value: 1, unit: "cup" }])], {
        yield: { value: 4, unit: "servings" },
        fields: {
          servings: {
            current: {
              assignment: {
                kind: "value",
                value: 4,
                ownership: { kind: "record" },
              },
              controls: {
                kind: "editable",
                canSetNone: true,
                canConfirm: false,
                reset: { kind: "unavailable" },
              },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: 4 },
                provenance: { kind: "own", ownership: { kind: "record" } },
              },
            },
          },
        },
      }),
      1.5,
    );
    expect(scaled.yield?.value).toBe(6);
    expect(fieldValueOf(scaled.fields.servings)).toBe(6);
    expect(scaled.fields.servings.current.assignment).toMatchObject({
      kind: "value",
      value: 4,
    });
    expect(scaled.fields.servings.result).toMatchObject({
      kind: "live",
      decision: { provenance: { kind: "own" } },
    });
  });

  it("scales the canonical serving resolution while preserving its assignment intent", () => {
    const input = recipe([], {
      yield: {
        value: 4,
        unit: "servings",
        upperValue: 6,
        servings: { min: 4, max: 6 },
        equivalents: [{ value: 800, unit: "g", upperValue: 1000 }],
      },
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
    });
    const scaled = scaleRecipe(input, 1.5);
    expect(getEffectiveServings(scaled)).toBe(6);
    expect(scaled.yield).toMatchObject({
      value: 6,
      upperValue: 9,
      servings: { min: 6, max: 9 },
      equivalents: [{ value: 1200, unit: "g", upperValue: 1500 }],
    });
    expect(scaled.fields?.servings).toMatchObject({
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
          outcome: { kind: "value", value: 6 },
          provenance: { kind: "default", source: null },
        },
      },
    });
    expect(fieldValueOf(input.fields.servings)).toBe(4);
  });

  it("returns the input untouched at 1x", () => {
    const input = recipe([row("flour", [{ value: 1, unit: "cup" }])]);
    expect(scaleRecipe(input, 1)).toBe(input);
  });

  it("scales quantified alternative option amounts alongside primary amounts", () => {
    const baseRow = row("garlic", [{ value: 3, unit: "whole" }]);
    const withOption = {
      ...baseRow,
      options: [
        {
          id: testEntityId("recipe", "opt-ginger"),
          sortOrder: 0,
          type: "ingredient" as const,
          ingredient: {
            id: testShortcode("ingredient", "ING-ginger"),
            name: "fresh root ginger",
            aliases: [],
            naKinds: [],
            createdAt: new Date("2026-01-01"),
            updatedAt: new Date("2026-01-01"),
          },
          recipe: null,
          amounts: [{ value: 180, unit: "g" }],
          quantity: null,
          modifier: null,
        },
      ],
    };
    const scaled = scaleRecipe(recipe([withOption]), 2);
    expect(amountsOf(scaled)[0]).toMatchObject({ value: 6, unit: "whole" });
    expect(
      scaled.sections[0]!.ingredients[0]!.options?.[0]?.amounts[0],
    ).toMatchObject({ value: 360, unit: "g" });
  });
});

type RecipeOut = DetailRecordOf<"recipe">;
