import { z } from "zod";

import { sectionIngredientOut } from "../recipe";

/** Shared builders for the recipe-shaped rows web tests render. */

type LineInput = z.input<typeof sectionIngredientOut>;

/** Read fixtures supply outcomes without inventing stored assignment authority. */
function readFields(
  schemas: z.ZodRawShape,
  values: Readonly<
    Record<string, z.output<ReturnType<typeof z.json>> | undefined>
  >,
) {
  return Object.fromEntries(
    Object.entries(schemas).map(([key, schema]) => {
      if (!(schema instanceof z.ZodType))
        throw new Error("Fixture field schema missing");
      const value = values[key];
      return [
        key,
        schema.parse({
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result:
            value === undefined
              ? { kind: "missing" }
              : {
                  kind: "live",
                  decision: {
                    outcome:
                      value === null
                        ? { kind: "empty", reason: "unset" }
                        : { kind: "value", value },
                    provenance: { kind: "computed" },
                  },
                },
        }),
      ];
    }),
  );
}

const STAMP = {
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

/** A recipe section line pointing at an Ingredient. */
export const testIngredientLine = (line: {
  id: LineInput["id"];
  ingredientId: NonNullable<LineInput["ingredient"]>["id"];
  name: string;
}) =>
  sectionIngredientOut.parse({
    id: line.id,
    type: "ingredient",
    amounts: [],
    modifier: null,
    rawLine: null,
    recipe: null,
    ingredient: {
      id: line.ingredientId,
      name: line.name,
      aliases: [],
      naKinds: [],
      ...STAMP,
    },
    ...STAMP,
  });

const subRecipeFieldSchemas = (): z.ZodRawShape => {
  if (!(sectionIngredientOut instanceof z.ZodDiscriminatedUnion))
    throw new Error("Expected sectionIngredientOut discriminated union");
  const option = sectionIngredientOut.options.find(
    (candidate): candidate is z.ZodObject =>
      candidate instanceof z.ZodObject &&
      candidate.shape.type instanceof z.ZodLiteral &&
      candidate.shape.type.values.has("recipe"),
  );
  if (!(option instanceof z.ZodObject))
    throw new Error("Expected recipe line option ZodObject");
  const recipe = option.shape.recipe;
  if (!(recipe instanceof z.ZodObject))
    throw new Error("Expected recipe line sub-recipe ZodObject");
  const fields = recipe.shape.fields;
  if (!(fields instanceof z.ZodObject))
    throw new Error("Expected sub-recipe fields ZodObject");
  return fields.shape;
};

/** A recipe section line pointing at another Recipe, with an optional written amount. */
export const testSubRecipeLine = (line: {
  id: LineInput["id"];
  recipeId: NonNullable<LineInput["recipe"]>["id"];
  name: string;
  amounts?: LineInput["amounts"];
}) =>
  sectionIngredientOut.parse({
    id: line.id,
    type: "recipe",
    amounts: line.amounts ?? [],
    modifier: null,
    rawLine: null,
    ingredient: null,
    recipe: {
      fields: readFields(subRecipeFieldSchemas(), {
        source: null,
        servings: null,
        tags: [],
      }),
      id: line.recipeId,
      name: line.name,
      meta: null,
      forkedFromRecipeId: null,
      forkedFromRecipeName: null,
      defaultSubstituteIngredientId: null,
      defaultSubstituteIngredientName: null,
      isStaple: false,
      ...STAMP,
    },
    ...STAMP,
  });
