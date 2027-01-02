import {
  recipeCreateInput,
  recipeFilterFields as recipeBaseFilterFields,
} from "./generated/entity-contracts.recipe.gen";

import { recipeFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.recipe.gen";
import {
  recipeFieldEnvelopeFields,
  recipePublicReadFields,
} from "./generated/entity-field-envelope-fields.recipe.gen";
import { rawRecipeGraph } from "./recipe-raw-read";
import { withFieldEnvelopes } from "./field-envelope";

import { z } from "zod";
import { numericRangeFields } from "./base-entity";
import { mutationSideEffectsSchema } from "./mutation-side-effects";
import { generatedCookbookFieldSchemas } from "./generated/entity-field-schemas.cookbook.gen";
import { amount, dateTime } from "./codec";
import {
  cookbookShortcode,
  ingredientShortcode,
  mealRecipeId,
  mealShortcode,
  recipeShortcode,
} from "./identifiers";
import { mealRecipeYieldDetails } from "./meal-fields";
import { mealDate, mealScale, mealYieldGrams } from "./meal-shared";
import { presenceFilter } from "./pagination";
import { rawRecipeTopLevel, recipeRefOut } from "./recipe-shared";
import { recipeIngredientInput } from "./recipe-fields";

const recipeOut = recipeFieldEnvelopeSchemas.output;

export {
  recipeIngredientInput,
  recipeInstructionInput,
  recipeLineAsInput,
  recipeLineOptionAsInput,
  recipeLineOptionInput,
  type RecipeLineOptionInput,
  type RecipeLineOptionOut,
  type RecipeSectionLineRead,
  recipeSectionInput,
} from "./recipe-fields";

export * from "./recipe-shared";

export type RecipeRef = z.infer<typeof recipeRefOut>;
export const recipeTopLevel = withFieldEnvelopes(
  rawRecipeTopLevel,
  recipeFieldEnvelopeFields,
  recipePublicReadFields,
);

// One row per RecipeSectionIngredient — the same recipe repeats when it uses the
// ingredient in multiple sections. Carries the per-usage provenance (raw imported
// line, parser-derived modifier) and amounts so ingredient/product detail pages
// can show usage and surface parser drift.
export { type RecipeUsage } from "./recipe-fields";
type SectionIngredientValue = z.output<
  typeof recipeFieldEnvelopeSchemas.output
>["sections"][number]["ingredients"][number];
const recipeSectionOut =
  recipeFieldEnvelopeSchemas.output.shape.sections.element;
if (!(recipeSectionOut instanceof z.ZodObject))
  throw new Error("Expected recipe.output.sections.element ZodObject");
const recipeSectionIngredients = recipeSectionOut.shape.ingredients;
if (!(recipeSectionIngredients instanceof z.ZodArray))
  throw new Error("Expected recipe.output.sections[].ingredients ZodArray");
// SAFETY: runtime schema is the enveloped recipe section ingredient union matching SectionIngredientValue.
export const sectionIngredientOut =
  recipeSectionIngredients.element as unknown as z.ZodType<
    SectionIngredientValue,
    SectionIngredientValue
  >;

export type SectionIngredient = z.infer<typeof sectionIngredientOut>;

export type SectionIngredientOut = z.infer<typeof sectionIngredientOut>;

export const recipeGraphOut = withFieldEnvelopes(
  rawRecipeGraph,
  recipeFieldEnvelopeFields,
  recipePublicReadFields,
).extend({ sections: recipeFieldEnvelopeSchemas.output.shape.sections });
export type RecipeGraphOut = z.output<typeof recipeGraphOut>;

export const recipeWithSideEffectsOut = recipeOut.extend({
  sideEffects: mutationSideEffectsSchema,
});

export const recipeGraphListOut = z.array(recipeGraphOut);

// Summary shape for `recipe.list`: scalar fields + persisted totals, no section
// graph (the list/pickers never read `.sections` — that was the ~4.7s over-fetch).

export const recipeTagsOut = z.array(z.string());

export const recipeRecomputeAllOut = z.object({
  processed: z.number().int().nonnegative(),
});

export const DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE = 50;
export const DRY_RUN_RECOMPUTE_MAX_PAGE_SIZE = 100;

export const recipeDryRunRecomputeTotalsInput = z.strictObject({
  cursor: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Opaque cursor from the previous page's nextCursor; omit for the first page.",
    ),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(DRY_RUN_RECOMPUTE_MAX_PAGE_SIZE)
    .default(DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE)
    .describe(
      `Recipes to evaluate in this page (default ${DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE}, max ${DRY_RUN_RECOMPUTE_MAX_PAGE_SIZE}).`,
    ),
});
export type RecipeDryRunRecomputeTotalsInput = z.output<
  typeof recipeDryRunRecomputeTotalsInput
>;

export const recipeDryRunRecomputeTotalsOut = z.object({
  wouldChange: z.number().int().nonnegative(),
  scanned: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  pageSize: z.number().int().positive(),
  nextCursor: z.string().min(1).nullable(),
  changedRecipeIds: z.array(recipeShortcode),
});
export type RecipeDryRunRecomputeTotalsOut = z.output<
  typeof recipeDryRunRecomputeTotalsOut
>;

export const cookbookUpdateInput = z.object(
  generatedCookbookFieldSchemas.update,
);
export type CookbookUpdateInput = z.infer<typeof cookbookUpdateInput>;

export type RecipeIngredientInput = z.infer<typeof recipeIngredientInput>;

export const recipeFilterFields = {
  ...recipeBaseFilterFields,
  /**
   * `"none"` is the never-planned worklist. A live MealRecipe under a
   * soft-deleted Meal doesn't count — that isn't a plan.
   */
  mealPresenceFilter: presenceFilter.describe(
    "Filter to recipes that have / haven't been planned on at least one live meal",
  ),
  imagePresenceFilter: presenceFilter.describe(
    "Filter to recipes that do / don't have at least one image (PDFs don't count)",
  ),
  /**
   * `"none"` is the can't-cook-from-it worklist: no live section carries a
   * non-empty instruction list. Counts SECTIONS, not recipes — a recipe whose
   * sections all have empty instruction arrays still has none.
   */
  instructionsPresenceFilter: presenceFilter.describe(
    "Filter to recipes that do / don't have any written instructions.",
  ),
  ...numericRangeFields("costTotal", { nonnegative: true }),
  ...numericRangeFields("caloriesTotal", { nonnegative: true }),
  // Total elapsed time in minutes — a real column, so this is a plain SQL
  // range. A recipe whose source printed no total time (or printed prose no
  // parser would commit to) has NULL here and matches neither bound.
};

export const recipeIdsInput = z.object({
  ids: z.array(recipeShortcode),
});

export const recipeCooccurrenceInput = z
  .object({
    minEdgeWeight: z.number().min(1).default(2),
  })
  .optional();

export const recipeCookbookScopeInput = z
  .object({
    cookbookId: cookbookShortcode.optional(),
  })
  .optional();

export const recipeIdInput = z.object({
  id: recipeShortcode,
});

const recipeUsageMcpOut = z.object({
  // RecipeSectionIngredient row id — declared exception. Recipe section/line
  // ids have no shortcode and stay uuid across the MCP boundary.
  lineId: z.uuid(),
  sectionName: z.string().nullable(),
  amounts: z.array(amount),
  rawLine: z.string().nullable(),
  modifier: z.string().nullable(),
});

const recipeWithUsagesMcpOut = recipeRefOut.extend({
  usages: z.array(recipeUsageMcpOut),
});

export const recipesUsingIngredientOut = z.object({
  // The ingredient shortcode the caller passed in — echoed back, not resolved
  // to a uuid (nutrition.recipe_usages never needs the private id).
  ingredientId: ingredientShortcode,
  count: z.number().int().nonnegative(),
  recipes: z.array(recipeWithUsagesMcpOut),
});

const recipePreviousCookOut = z.object({
  mealRecipeId,
  mealId: mealShortcode,
  mealName: z.string(),
  date: mealDate,
  scale: mealScale,
  actualYieldGrams: mealYieldGrams.nullable(),
  estimatedYieldGrams: mealYieldGrams.nullable(),
  yieldDetails: mealRecipeYieldDetails.nullable(),
  cookNote: z.string().nullable(),
  sharedGrams: z.number().int().nonnegative(),
  closedAt: dateTime.nullable(),
});

/**
 * The edited recipe is sent whole: the server never merges it with the stored
 * one, so what the editor shows is what the variant holds.
 */
export const recipeSaveAsVariantInput = z
  .object({
    sourceRecipeId: recipeShortcode.describe("Recipe the edits started from"),
    recipe: recipeCreateInput.omit({ forkedFromRecipeId: true }),
    cloneSourceImage: z
      .boolean()
      .default(true)
      .describe("Also carry over the source's cover image and provenance"),
  })
  .meta({ id: "RecipeSaveAsVariantInput" });
export type RecipeSaveAsVariantInput = z.infer<typeof recipeSaveAsVariantInput>;

export const recipePreviousCooksInput = z.object({
  id: recipeShortcode,
  limit: z.number().int().min(1).max(20).default(5),
});
export const recipePreviousCooksOut = z.object({
  recipeId: recipeShortcode,
  items: z.array(recipePreviousCookOut),
});
export type RecipePreviousCooksOut = z.infer<typeof recipePreviousCooksOut>;
