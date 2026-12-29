import { z } from "zod";
import { id, ingredientShortcode, recipeShortcode } from "./identifier-fields";
import { amount, positiveAmount } from "./codec";
import { timestampedFields } from "./base-entity";
import {
  densityQualifier,
  ingredientUsage,
  itemsRelation,
  rawRecipeTopLevel,
  recipeRefOut,
  recipeYieldSchema,
  storedIngredientQuantitySchema,
  storedParseQualitySchema,
} from "./recipe-shared";

const ingredientProvenance = {
  rawLine: z.string().nullish(),
  modifier: z.string().nullish(),
  parserVersion: z.string().nullish(),
  optional: z.boolean().optional(),
  usage: ingredientUsage.nullish(),
  form: z.string().nullish(),
  densityQualifier: densityQualifier.nullish(),
  itemsRelation: itemsRelation.nullish(),
  quantity: storedIngredientQuantitySchema.nullish(),
  parseQuality: storedParseQualitySchema.nullish(),
  retainedFraction: z.number().gt(0).lte(1).nullish(),
};

/**
 * The key of a section line's read payload that nests the record its input id names:
 * `ingredient: {id, name…}` for `ingredientId`, `recipe: {id…}` for `recipeId` (the id is that
 * record's `id`). Declared once as `readFrom` metadata on the input fields, which `pnpm generate`
 * carries into web's structured schema as `readPath` for the generic read-to-input projection,
 * and applied here by `recipeLineAsInput`. The recipe sections integration test pins both
 * against the web-only vector in `structured-value.fixtures.json`.
 */
const LINE_TARGET = { ingredientId: "ingredient", recipeId: "recipe" } as const;
const readFrom = (input: keyof typeof LINE_TARGET) =>
  `${LINE_TARGET[input]}.id`;

const optionSharedInputFields = {
  id: id.optional(),
  amounts: z.array(positiveAmount).optional(),
  quantity: storedIngredientQuantitySchema.nullish(),
  modifier: z.string().nullish(),
};

export const recipeLineOptionInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ingredient"),
    ingredientId: ingredientShortcode.meta({
      readFrom: readFrom("ingredientId"),
    }),
    ...optionSharedInputFields,
  }),
  z.object({
    type: z.literal("recipe"),
    recipeId: recipeShortcode.meta({ readFrom: readFrom("recipeId") }),
    ...optionSharedInputFields,
  }),
]);
export type RecipeLineOptionInput = z.infer<typeof recipeLineOptionInput>;

export const recipeIngredientInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ingredient"),
    ingredientId: ingredientShortcode.meta({
      readFrom: readFrom("ingredientId"),
    }),
    recipeId: z.null(),
    amounts: z.array(positiveAmount),
    id: id.optional(),
    options: z.array(recipeLineOptionInput).optional(),
    ...ingredientProvenance,
  }),
  z.object({
    type: z.literal("recipe"),
    recipeId: recipeShortcode.meta({ readFrom: readFrom("recipeId") }),
    ingredientId: z.null(),
    amounts: z.array(positiveAmount),
    id: id.optional(),
    options: z.array(recipeLineOptionInput).optional(),
    ...ingredientProvenance,
  }),
]);

export const recipeInstructionInput = z.object({
  instruction: z.string(),
  id: id.optional(),
});

const sectionIngredientsInput = z.array(recipeIngredientInput);
const sectionInstructionsInput = z.array(recipeInstructionInput);

export const recipeSectionInput = z.object({
  name: z.string().min(2).nullable().optional(),
  ingredients: sectionIngredientsInput.min(1).optional(),
  instructions: sectionInstructionsInput.min(1).optional(),
  id: id.optional(),
});

export const recipeSectionsInput = z.array(recipeSectionInput);

const recipeSectionUpdateInput = recipeSectionInput
  .extend({
    ingredients: sectionIngredientsInput
      .optional()
      .describe(
        "Omit to keep existing ingredients. Pass an empty array to clear them on a section identified by id.",
      ),
    instructions: sectionInstructionsInput
      .optional()
      .describe(
        "Omit to keep existing instructions. Pass an empty array to clear them on a section identified by id.",
      ),
  })
  .superRefine((section, ctx) => {
    if (section.id !== undefined) return;
    for (const key of ["ingredients", "instructions"] as const) {
      if (section[key]?.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Provide at least one item when specifying ${key} for a new section`,
        });
      }
    }
  });

export const recipeSectionsUpdateInput = z
  .array(recipeSectionUpdateInput)
  .superRefine((sections, ctx) => {
    const seenIds = new Set<string>();
    for (const [index, section] of sections.entries()) {
      if (section.id === undefined) continue;
      if (seenIds.has(section.id)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: "Each existing recipe section can appear only once",
        });
      }
      seenIds.add(section.id);
    }
  });

const sectionIngredientRef = z.object({
  id: ingredientShortcode,
  name: z.string(),
  ...timestampedFields,
  // The editor needs aliases to distinguish parser drift from a valid alias.
  aliases: z.array(z.string()).optional(),
});
const sectionSubRecipeOptionRef = recipeRefOut.extend({
  yield: recipeYieldSchema.nullish(),
  defaultSubstituteIngredientId: ingredientShortcode.nullish(),
});
const optionSharedOutFields = {
  id: z.uuid(),
  sortOrder: z.number().int(),
  amounts: z.array(amount),
  quantity: storedIngredientQuantitySchema.nullish(),
  modifier: z.string().nullish(),
};
const ingredientLineOptionOut = z.object({
  ...optionSharedOutFields,
  type: z.literal("ingredient"),
  ingredient: sectionIngredientRef,
  recipe: z.null(),
});
const recipeSubRecipeLineOptionOut = z.object({
  ...optionSharedOutFields,
  type: z.literal("recipe"),
  recipe: sectionSubRecipeOptionRef,
  ingredient: z.null(),
});
const recipeLineOptionOut = z.discriminatedUnion("type", [
  ingredientLineOptionOut,
  recipeSubRecipeLineOptionOut,
]);
export type RecipeLineOptionOut = z.infer<typeof recipeLineOptionOut>;

const sectionLineFields = {
  // Section and line rows have UUIDs, not public entity shortcodes.
  id: z.uuid(),
  amounts: z.array(amount),
  options: z.array(recipeLineOptionOut).optional(),
  ...ingredientProvenance,
  ...timestampedFields,
};
export const ingredientSectionLineOut = z.object({
  ...sectionLineFields,
  type: z.literal("ingredient"),
  recipe: z.null(),
  ingredient: sectionIngredientRef,
});
export const recipeSectionLineOut = z.object({
  ...sectionLineFields,
  type: z.literal("recipe"),
  recipe: z.lazy(() => rawRecipeTopLevel),
  ingredient: z.null(),
});
export const recipeSectionIngredientOut = z.discriminatedUnion("type", [
  ingredientSectionLineOut,
  recipeSectionLineOut,
]);
const recipeSectionFields = {
  id: z.uuid(),
  name: z.string().nullable(),
  instructions: z.array(recipeInstructionInput.omit({ id: true })),
  ...timestampedFields,
};
export const recipeSectionOut = z.object({
  ...recipeSectionFields,
  ingredients: z.array(recipeSectionIngredientOut),
});
export const recipeSectionsOut = z.array(recipeSectionOut);

/**
 * A section line as the update input that leaves it unchanged: the read payload's nested target
 * flattened to `ingredientId`/`recipeId` (`LINE_TARGET`), everything the input does not name
 * (timestamps, the nested records) stripped by the schema.
 */
export type RecipeSectionLineRead =
  | z.output<typeof ingredientSectionLineOut>
  | (Omit<z.output<typeof recipeSectionLineOut>, "recipe"> & {
      recipe: Pick<z.output<typeof rawRecipeTopLevel>, "id" | "name" | "yield">;
    });

export const recipeLineOptionAsInput = (
  option: RecipeLineOptionOut,
): RecipeLineOptionInput =>
  option.type === "ingredient"
    ? recipeLineOptionInput.parse({
        type: "ingredient",
        id: option.id,
        ingredientId: option.ingredient.id,
        amounts: option.amounts,
        quantity: option.quantity,
        modifier: option.modifier,
      })
    : recipeLineOptionInput.parse({
        type: "recipe",
        id: option.id,
        recipeId: option.recipe.id,
        amounts: option.amounts,
        quantity: option.quantity,
        modifier: option.modifier,
      });

export const recipeLineAsInput = (
  line: RecipeSectionLineRead,
): z.infer<typeof recipeIngredientInput> => {
  const { options, ...rest } = line;
  return recipeIngredientInput.parse({
    ...rest,
    ingredientId: line[LINE_TARGET.ingredientId]?.id ?? null,
    recipeId: line[LINE_TARGET.recipeId]?.id ?? null,
    ...(options && options.length > 0
      ? { options: options.map(recipeLineOptionAsInput) }
      : {}),
  });
};

export const recipeUsageOut = z.object({
  lastCookedAt: z.iso.date().nullish(),
  id: z.uuid(),
  // A usage names its recipe; amounts and source-line evidence belong to the usage.
  recipe: recipeRefOut,
  sectionName: z.string().nullish(),
  amounts: z.array(amount),
  rawLine: z.string().nullish(),
  modifier: z.string().nullish(),
});
export type RecipeUsage = z.infer<typeof recipeUsageOut>;

/** Public entity-tool projection; the usage row has no public shortcode. */
export const recipeUsageMcpEntityOut = recipeUsageOut.omit({ id: true });

import { listLabel } from "./entity-definitions/label-field";
import { displayImagesField } from "./display-images";
import { rawRecipeTopLevelFields, recipeTotals } from "./recipe-shared";

export function recipeReadSchemas<
  S extends z.ZodRawShape & {
    dataQuality: z.ZodType;
    cost: z.ZodType;
    calories: z.ZodType;
    protein: z.ZodType;
    carbs: z.ZodType;
    fat: z.ZodType;
    storedProjectionVersions: z.ZodType;
  },
>(base: z.ZodObject<S>) {
  const output = base.extend({
    sections: recipeSectionsOut,
    /** Live recipes saved as variants of this one; the other end of `forkedFromRecipeId`. */
    variants: z.array(recipeRefOut).optional(),
  });
  const field = <K extends keyof S>(key: K): S[K] => base.shape[key];
  const list = z.object({
    ...rawRecipeTopLevelFields,
    dataQuality: field("dataQuality"),
    cost: field("cost"),
    calories: field("calories"),
    protein: field("protein"),
    carbs: field("carbs"),
    fat: field("fat"),
    totals: recipeTotals.nullish(),
    storedProjectionVersions: field("storedProjectionVersions"),
    // Server-composed text for the computed Cost, Calories and Time columns.
    costTotalLabel: listLabel,
    caloriesTotalLabel: listLabel,
    totalMinutesLabel: listLabel,
    // Live MealRecipe rows under a live Meal — a soft-deleted Meal's plan
    // doesn't count. Backs the list's "Meals" column.
    meals: z.number().int(),
    /** Live sections. Cheap correlated scalar — the section GRAPH is not on the
     *  list path (dropping it was the ~4.7s over-fetch fix). */
    sectionCount: z.number().int(),
    // The list only ever renders a thumbnail, so the section graph AND the full
    // image projection stay off this path (loading every image was the same
    // over-fetch the `totals` comment above dropped `.sections` for).
    displayImages: displayImagesField,
  });
  return { output, list, detail: output };
}
