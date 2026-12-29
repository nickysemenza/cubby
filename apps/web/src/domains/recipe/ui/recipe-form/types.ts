import {
  type RecipeCreateInput,
  type RecipeUpdateInput,
} from "@cubby/schemas/entities/recipe";
import {
  densityQualifier,
  ingredientUsage,
  itemsRelation,
  parseConfidenceSchema,
  recipeNotes,
  recipeServings,
  recipeTags,
  recipeTimes,
  storedIngredientQuantitySchema,
} from "@cubby/schemas/recipe-shared";
import { z } from "zod";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ComboboxItem } from "~/ui/forms/combobox-types";

// Draft shape for an ingredient amount, edited via separate qty/unit inputs.
// Either part may be blank so an amount-less ingredient (e.g. oil for frying) can
// be saved with no amount; the refine requires both-or-neither so a half-typed
// amount surfaces an error instead of silently dropping the typed half.
// handleSubmit strips fully-blank amounts to the strict API shape (amounts: []).
const draftAmount = z
  .object({
    value: z.number().nullish(),
    unit: z.string().nullish(),
    // Optional range upper bound ("2–3 cups"). Must exceed the quantity and
    // can't be set without one.
    upperValue: z.number().nullish(),
  })
  .refine((a) => (a.value == null) === !a.unit?.trim(), {
    error: "Enter both a quantity and unit, or leave both blank",
    path: ["unit"],
  })
  .refine((a) => a.value == null || a.value > 0, {
    error: "Amount must be greater than zero",
    path: ["value"],
  })
  .refine(
    (a) => a.upperValue == null || (a.value != null && a.upperValue > a.value),
    {
      error: "Upper bound must be greater than the quantity",
      path: ["upperValue"],
    },
  );

// Mirrors `storedParseQualitySchema` without `.default()` so `formSchema` stays
// transform-free (`z.input === z.output`) for `zodResolver(formSchema)`.
const parseQualityDraft = z.object({
  confidence: parseConfidenceSchema,
  fell_back: z.boolean(),
  unparsed_digit: z.boolean(),
  ambiguous_unit: z.boolean(),
  compound_sum: z.boolean(),
  container_size: z.boolean(),
  alternate_items: z.boolean(),
});

const ingOptionDraftFields = {
  id: z.string().uuid().optional(),
  amounts: z.array(draftAmount).optional(),
  quantity: storedIngredientQuantitySchema.nullish(),
  modifier: z.string().nullish(),
};

const ingOptionDraft = z.discriminatedUnion("type", [
  z.object({
    ...ingOptionDraftFields,
    type: z.literal("ingredient"),
    ingredientId: z.string().min(1, "Select an ingredient"),
    name: z.string().optional(),
  }),
  z.object({
    ...ingOptionDraftFields,
    type: z.literal("recipe"),
    recipeId: z.string().min(1, "Select a sub-recipe"),
    name: z.string().optional(),
  }),
]);
export type IngOptionDraft = z.infer<typeof ingOptionDraft>;

// Fields shared by both ingredient-union variants.
const ingItemFields = {
  id: z.string().uuid().optional(),
  amounts: z.array(draftAmount),
  options: z.array(ingOptionDraft).optional(),
  // Import provenance and v2 parser metadata. Carried through the form so
  // imports persist every v2 column and editing an existing recipe preserves
  // them instead of wiping them to null.
  rawLine: z.string().nullish(),
  modifier: z.string().nullish(),
  parserVersion: z.string().nullish(),
  optional: z.boolean().optional(),
  usage: ingredientUsage.nullish(),
  form: z.string().nullish(),
  densityQualifier: densityQualifier.nullish(),
  itemsRelation: itemsRelation.nullish(),
  quantity: storedIngredientQuantitySchema.nullish(),
  parseQuality: parseQualityDraft.nullish(),
  retainedFraction: z.number().gt(0).lte(1).nullish(),
  // The current ingredient's aliases, so the "re-parse" check can tell real drift
  // from a parse that just matches one of its aliases. Display-only, not submitted.
  aliases: z.array(z.string()).optional(),
};

const ingItem = z.discriminatedUnion("type", [
  z.object({
    ...ingItemFields,
    type: z.literal("ingredient"),
    ingredient: ComboboxItem.extend({
      id: z.string().min(1, "Select an ingredient"),
    }),
    recipe: z.null(),
  }),
  z.object({
    ...ingItemFields,
    type: z.literal("recipe"),
    ingredient: z.null(),
    recipe: ComboboxItem.extend({
      id: z.string().min(1, "Select a sub-recipe"),
    }),
  }),
]);

export type IngItem = z.infer<typeof ingItem>;

// Draft shape for the optional meta. The URL input + useWatch register `meta.url`,
// which makes react-hook-form materialize `meta` into { url: undefined } even when
// the field is left blank. The strict recipeMeta (url must be a valid URL or null,
// not undefined) would reject that and silently block the form, so accept a nullish
// url here and let handleSubmit normalize to null when empty.
// The form only *edits* `url`, but it must carry the rest of `meta` through
// untouched. `buildUpdateObject` diffs with JSON.stringify, so a draft that
// modelled `url` alone would differ from the stored meta on every imported
// recipe, put `meta` into every update, and make `recipeMetaToColumns` null out
// the times/equipment/page columns — silently wiping imported data on an
// unrelated edit like renaming the recipe.
const recipeMetaDraft = z
  .object({
    url: z.url().nullish(),
    times: recipeTimes.nullish(),
    equipment: z.array(z.string()).nullish(),
    page: z.string().nullish(),
  })
  .nullable();

// Draft shape for the optional yield, drawn by the structured editor (value, optional
// range end, unit). Either part may be blank (nullish) so an untouched yield doesn't
// block submission; the refine requires a unit once a value is entered. Loose, so the
// parser's carried `raw`/`equivalents`/`servings` survive an unrelated edit.
// handleSubmit normalizes this to the strict recipeYieldSchema (or null) before
// sending to the API.
const recipeYieldDraft = z
  .looseObject({
    value: z.number().positive().nullish(),
    unit: z.string().nullish(),
    upperValue: z.number().positive().nullish(),
  })
  .nullable()
  .refine((y) => y == null || y.value == null || !!y.unit, {
    error: "Enter a unit for the yield",
    path: ["unit"],
  })
  .refine(
    (y) => y?.upperValue == null || (y.value != null && y.upperValue > y.value),
    {
      error: "Upper bound must be greater than the yield quantity",
      path: ["upperValue"],
    },
  );

export const formSchema = z.object({
  name: z.string().min(1, "Name is required"),
  // The source cookbook; edit mode only (`null` = not from a cookbook).
  cookbookId: z.string().nullish(),
  // Optional store-bought ingredient substitute when this recipe is used as a
  // sub-recipe elsewhere (e.g., store-bought garam masala for GARAM MASALA).
  defaultSubstituteIngredient: ComboboxItem.nullable().optional(),
  meta: recipeMetaDraft,
  // Yield's inputs are optional, and react-hook-form materializes `yield` into an
  // object ({ value: undefined, unit: undefined }) the moment they render — even when
  // left blank. Modeling it with the strict
  // recipeYieldSchema would fail that value-less object and silently block the
  // whole form. So hold a "draft" shape where either part may be blank (kept
  // transform-free so z.input === z.output and the form generics stay simple), and
  // normalize it to the strict API shape in handleSubmit. The refine still requires
  // a unit once a value is entered, so a partial yield surfaces an error instead of
  // being silently dropped.
  yield: recipeYieldDraft,
  servings: recipeServings.nullable(),
  tags: recipeTags.nullable(),
  // Freeform markdown notes; the textarea normalizes "" → null on change so an
  // untouched/cleared field round-trips as null.
  notes: recipeNotes.nullable(),
  sections: z.array(
    z.object({
      id: z.uuid().optional(),
      name: z.string().nullable(),
      ingredients: z.array(ingItem),
      instructions: z.array(
        z.object({
          id: z.uuid().optional(),
          instruction: z.string(),
        }),
      ),
    }),
  ),
});

export type RecipeFormValues = z.infer<typeof formSchema>;

interface CreateRecipeFormProps {
  mode: "create";
  isPending: boolean;
  error?: string;
  onCancel?: () => void;
  onCreate: (data: RecipeCreateInput) => void;
  initialName?: string;
  /** Prefill the scrape URL (e.g. from a shared link via the PWA share target). */
  initialUrl?: string;
  /** Open the scrape panel and, when a URL is prefilled, run the scrape on mount. */
  autoScrape?: boolean;
}

interface EditRecipeFormProps {
  mode: "edit";
  isPending: boolean;
  error?: string;
  onCancel?: () => void;
  onEdit: (data: RecipeUpdateInput) => void;
  entity: RecipeOut;
}

export type RecipeFormProps = CreateRecipeFormProps | EditRecipeFormProps;

type RecipeOut = DetailRecordOf<"recipe">;
