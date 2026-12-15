import { timestampedFields } from "./base-entity";
import { fdcId } from "@cubby/usda";
import { z } from "zod";
import { amount, dateTime } from "./codec";
import { optionalFieldResolutionsSchema } from "./field-resolution";
import {
  cookbookShortcode,
  ingredientShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifier-fields";
import {
  nutritionTotals,
  nutrientKey,
  storedNutritionTotals,
} from "./nutrition";

/** Stored `RecipeSection.instructions` entries; API steps use `instruction`. */
export type StoredRecipeInstruction = { text: string };

/** Thin Recipe identity used by preparation, graph, and detail references. */
export const recipeRefOut = z.object({ id: recipeShortcode, name: z.string() });

// Recipe source values - single source of truth for both Zod and Drizzle
export const recipeSourceValues = ["Book", "Website", "Other"] as const;

/** Semantic category of a v2 yield measurement (mirrors `recipe_types::YieldUnitKind`). */
export const yieldUnitKindSchema = z.enum([
  "serving",
  "count",
  "weight",
  "volume",
  "batch",
  "other",
]);

const positiveAmountObjectFields = {
  value: z.number().positive("Amount must be greater than zero"),
  unit: z.string().min(1),
  upperValue: z.number().positive().optional(),
};

/** One equivalent v2 yield measurement (preserving singular count nouns & `upperValue`). */
const yieldAmountSchema = z
  .object({
    ...positiveAmountObjectFields,
    unitKind: yieldUnitKindSchema.optional(),
  })
  .refine((a) => a.upperValue === undefined || a.upperValue > a.value, {
    error: "Upper bound must be greater than the amount",
    path: ["upperValue"],
  });
export type YieldAmount = z.infer<typeof yieldAmountSchema>;

/** Integer servings range from a v2 yield (e.g. `"Serves 4-6"` -> `{ min: 4, max: 6 }`). */
const servingsRangeSchema = z
  .object({
    min: z.number().int().positive(),
    max: z.number().int().positive().optional(),
  })
  .refine((s) => s.max === undefined || s.max >= s.min, {
    error: "Max servings must be greater than or equal to min servings",
    path: ["max"],
  });

// Recipe yield schema - what the recipe produces. Carries the primary positive
// amount (`value`, `unit`, optional `upperValue`) plus optional v2 metadata
// (`raw`, `equivalents`, `servings` range).
export const recipeYieldSchema = z
  .object({
    ...positiveAmountObjectFields,
    /** Raw yield line preserved from source (e.g. `"Makes 2 cups (480 g), serves 8"`). */
    raw: z.string().optional().meta({ opaque: true }),
    /** All equivalent yield measurements from v2 parsing (preserving singular count nouns). */
    equivalents: z.array(yieldAmountSchema).optional().meta({ opaque: true }),
    /** Parsed servings range (`"Serves 4-6"` -> `{ min: 4, max: 6 }`). */
    servings: servingsRangeSchema.optional().meta({ opaque: true }),
  })
  .refine((a) => a.upperValue === undefined || a.upperValue > a.value, {
    error: "Upper bound must be greater than the amount",
    path: ["upperValue"],
  });
export type RecipeYield = z.infer<typeof recipeYieldSchema>;

export const recipeTotals = nutritionTotals;
export type RecipeTotals = z.infer<typeof recipeTotals>;
/** The `Recipe.totals` jsonb column: the read shape minus the `macros` projection. */
export type StoredRecipeTotals = z.infer<typeof storedNutritionTotals>;

// Costing explain payload (recipe.explainCosting + the MCP explain tool).
// Mirrors the diagnostics calculateTotals produces (lib/recipe-costing.ts) —
// the zod shapes are the wire contract; the lib types are the source.

/** The role the usage classifier assigned to a row (mirrors recipebridge's IngredientUsage). */
export const ingredientUsage = z.enum([
  "normal",
  "frying_medium",
  "pan_grease",
  "seasoning",
  "dredging",
  "garnish",
  "marinade",
]);
export type IngredientUsage = z.infer<typeof ingredientUsage>;

/** Volume-to-weight density/packing qualifier (mirrors `ingredient::DensityQualifier`). */
export const densityQualifier = z.enum([
  "chopped",
  "diced",
  "sliced",
  "grated",
  "shredded",
  "melted",
  "sifted",
  "packed",
  "whole",
  "halved",
  "crushed",
  "minced",
]);
export type DensityQualifier = z.infer<typeof densityQualifier>;

/** Relationship among parsed food items on a line (mirrors `ingredient::ItemsRelation`). */
export const itemsRelation = z.enum(["single", "alternate", "compound"]);
export type ItemsRelation = z.infer<typeof itemsRelation>;

/** Edible state inferred from form/prep cues (mirrors `ingredient::EdibleState`). */
export const edibleState = z.enum([
  "as_purchased",
  "edible_portion",
  "drained",
  "cooked",
]);

/** Stored v2 measure inside `RecipeSectionIngredient.quantity` (matches `WAmount` wire shape). */
export const storedQuantityMeasureSchema = z.object({
  unit: z.string(),
  value: z.number(),
  upper_value: z.number().optional(),
});

const storedQuantityTermSchema = z.object({
  measure: storedQuantityMeasureSchema,
  per_unit: storedQuantityMeasureSchema.optional(),
});

const storedAmountExprSchema = z.object({
  terms: z.array(storedQuantityTermSchema),
});

const storedPlusExtraSchema = z.object({
  text: z.string(),
  amount: storedAmountExprSchema.optional(),
  purpose: z.string().optional(),
});

const storedMeasuredQuantitySchema = z.object({
  equivalents: z.array(storedAmountExprSchema),
  divided: z.boolean().optional(),
  plus_extra: storedPlusExtraSchema.optional(),
});

/** Stored typed v2 quantity (`RecipeSectionIngredient.quantity`, matches `WQuantity`). */
export const storedIngredientQuantitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("measured"),
    value: storedMeasuredQuantitySchema,
  }),
]);
export type StoredIngredientQuantity = z.infer<
  typeof storedIngredientQuantitySchema
>;

export const parseConfidenceSchema = z.enum(["high", "medium", "low"]);

/** Stored parse diagnostics (`RecipeSectionIngredient.parseQuality`, matches `WParseNotes`). */
export const storedParseQualitySchema = z.object({
  confidence: parseConfidenceSchema,
  fell_back: z.boolean(),
  unparsed_digit: z.boolean(),
  ambiguous_unit: z.boolean().default(false),
  compound_sum: z.boolean().default(false),
  container_size: z.boolean().default(false),
  alternate_items: z.boolean().default(false),
});
export type StoredParseQuality = z.infer<typeof storedParseQualitySchema>;

/** How a sub-recipe line is handled during planning/shopping: expand ingredients or already on hand. */
export const subRecipeDecisionMode = z.enum(["expand", "on_hand"]);
export type SubRecipeDecisionMode = z.infer<typeof subRecipeDecisionMode>;

/** Per-line cook/plan decision keyed by transitive line path (`<lineId>` or `<parentLineId>/<childLineId>`). */
const recipeLineDecision = z.strictObject({
  optionIndex: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Selected option index (0 = authored primary row, 1..N = line options). Explicit 0 overrides a sub-recipe's defaultSubstituteIngredientId.",
    ),
  excluded: z
    .boolean()
    .optional()
    .describe(
      "Explicitly skip (true) or include (false) this line; overrides optional: true defaults.",
    ),
  subRecipeMode: subRecipeDecisionMode
    .optional()
    .describe(
      "How to handle a sub-recipe line: 'expand' child ingredients (default) or 'on_hand' (already made; skip shopping expansion).",
    ),
  substituteIngredientId: ingredientShortcode
    .optional()
    .describe("Ad-hoc store-bought ingredient override for this line."),
  productId: productShortcode
    .optional()
    .describe(
      "Explicit product linked to the resolved ingredient on this meal recipe line.",
    ),
  amountsOverride: z.array(amount).min(1).optional(),
  retainedFraction: z.number().gt(0).lte(1).optional(),
});
export type RecipeLineDecision = z.infer<typeof recipeLineDecision>;

/** Map of transitive line path keys to cook/plan decisions. */
export const recipeDecisions = z.record(z.string().min(1), recipeLineDecision);
export type RecipeDecisions = z.infer<typeof recipeDecisions>;

const componentSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("own-full") }),
  z.object({ kind: z.literal("own-fraction"), fraction: z.number() }),
  z.object({ kind: z.literal("basis-fraction"), fraction: z.number() }),
  z.object({ kind: z.literal("flat-grams"), grams: z.number() }),
  z.object({ kind: z.literal("missing") }),
]);

// Diagnostics permit unchecked values and empty units, unlike codec.amount.
// Keep success flat ({ok, value, unit}) because clients read those fields directly.
const diagnosticFailure = z.object({ ok: z.literal(false), error: z.string() });

const measureDiagnostic = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.number(), unit: z.string() }),
  diagnosticFailure,
]);

const nutrientDiagnostic = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    kcal: z.number().nullable(),
    nutrientCount: z.number().int(),
  }),
  diagnosticFailure,
]);

const rowMissing = z.object({
  price: z.boolean(),
  weight: z.boolean(),
  nutrients: z.boolean(),
});

const conversionStep = z.object({
  from_unit: z.string(),
  to_unit: z.string(),
  factor: z.number(),
});

const rowWarningCode = z.enum([
  "raw_cooked_mismatch",
  "subrecipe_weight_yield_missing",
  "subrecipe_yield_unit_mismatch",
  "subrecipe_raw_weight_fallback",
  "drained_weight_mismatch",
  "salt_density_mismatch",
  "suspicious_unit_conversion",
  "improbable_energy_density",
]);

const rowWarning = z.object({
  code: rowWarningCode,
  message: z.string(),
});

export const rowDiagnostic = z.object({
  id: z.string(),
  name: z.string(),
  sectionName: z.string().nullable(),
  kind: z.enum(["ingredient", "recipe"]),
  usage: ingredientUsage,
  measured: z.boolean(),
  plan: z.object({
    cost: componentSource,
    weight: componentSource,
    nutrients: componentSource,
  }),
  basisGrams: z.number().nullable(),
  price: measureDiagnostic,
  gram: measureDiagnostic,
  nutrient: nutrientDiagnostic,
  /**
   * Which source this row's nutrition contribution comes from, unioned across
   * its ingredient's linked products: "label" (only label overrides), "usda"
   * (only USDA food data), "mixed" (both), "none" (neither). Null for
   * `kind: "recipe"` rows — a sub-recipe has no products of its own.
   */
  nutritionSource: z.enum(["label", "usda", "mixed", "none"]).nullable(),
  missing: rowMissing,
  /** Non-fatal costing warnings (e.g. raw-vs-cooked USDA state mismatch). */
  warnings: z.array(rowWarning).optional(),
  /** Unit-graph routes per measure (explain endpoint only; null = no path). */
  paths: z
    .object({
      money: z.array(conversionStep).nullable(),
      weight: z.array(conversionStep).nullable(),
      calories: z.array(conversionStep).nullable(),
    })
    .nullish(),
});
export type RowDiagnosticOut = z.infer<typeof rowDiagnostic>;

/** Full costing explanation: persisted state vs a fresh compute, with drift. */
export const recipeCostingExplain = z.object({
  persisted: z.object({
    totals: recipeTotals.nullable(),
    totalsComputedAt: dateTime.nullable(),
    stale: z.boolean(),
  }),
  computed: z.object({
    totals: recipeTotals,
    complete: z.boolean(),
    diagnostics: z.array(rowDiagnostic),
    usdaMisses: z.array(
      z.object({
        ingredientName: z.string(),
        productName: z.string(),
        fdcId,
      }),
    ),
  }),
  drift: z.object({
    cost: z.boolean(),
    nutrition: z.record(nutrientKey, z.boolean()),
  }),
});
export type RecipeCostingExplain = z.infer<typeof recipeCostingExplain>;

// Shared building blocks for a recipe's writable fields. Defined once here so
// output schemas, API inputs, and form adapters stay in sync. Each consumer
// applies its own null/optional wrapper because the optionality legitimately
// differs per layer.
/**
 * A recipe's printed times, as persisted. Each duration is carried twice: the
 * prose string is verbatim what the source printed (so display never rounds or
 * re-words it), the minute count is the same duration as a number so the list
 * can sort and filter in SQL. **A present string does not imply a present
 * count** — the EPUB extractor deliberately leaves the count absent for a range
 * or an open-ended phrase ("overnight") rather than guessing, so every renderer
 * must handle string-without-minutes.
 */
const recipeTimeProse = {
  active: z.string().nullish(),
  total: z.string().nullish(),
  prep: z.string().nullish(),
  cook: z.string().nullish(),
};
const positiveMinutes = () => z.number().int().nonnegative().nullish();
// Promoted to real `Recipe` columns: the list sorts and range-filters on these,
// which is server work — so they must be plain SQL, not jsonb extraction.
const recipeSortableMinutes = {
  activeMinutes: positiveMinutes(),
  totalMinutes: positiveMinutes(),
};
const recipeStoredMinutes = {
  prepMinutes: positiveMinutes(),
  cookMinutes: positiveMinutes(),
};

export const recipeTimes = z.object({
  ...recipeTimeProse,
  ...recipeSortableMinutes,
  ...recipeStoredMinutes,
});
export type RecipeTimes = z.infer<typeof recipeTimes>;

/**
 * `url` is DERIVED from the `sourceType`/`sourceUrl` columns on read (see
 * `dbRecipeToTopLevelShape`) — it is deliberately not stored in the `meta`
 * jsonb, so provenance keeps its single source of truth. Everything else here
 * is import-carried and persisted: `activeMinutes`/`totalMinutes` as real
 * integer columns, the rest inside `meta`.
 */
export const recipeMeta = z
  .object({
    url: z.url().nullable(),
    times: recipeTimes.nullish(),
    equipment: z.array(z.string()).nullish(),
    page: z.string().nullish(),
  })
  .nullable();
export type RecipeMeta = z.infer<typeof recipeMeta>;

const recipeStoredMeta = z.object({
  times: z.object({ ...recipeTimeProse, ...recipeStoredMinutes }).nullish(),
  equipment: z.array(z.string()).nullish(),
  page: z.string().nullish(),
});
export type RecipeStoredMeta = z.infer<typeof recipeStoredMeta>;
export const recipeServings = z.number().int().positive();
export const recipeTags = z.array(z.string());
export const recipeNotes = z.string();

export const recipeSource = z.discriminatedUnion("type", [
  // `cookbookId` is the FK to the source Cookbook (nullable only for legacy book
  // rows predating the table); lets the UI link a recipe to its cookbook by id.
  z.object({
    type: z.literal("book"),
    book: z.string().min(1),
    cookbookId: cookbookShortcode.nullable(),
  }),
  z.object({ type: z.literal("website"), url: z.url() }),
  z.object({ type: z.literal("other") }),
]);
export type RecipeSource = z.infer<typeof recipeSource>;

/**
 * The recipe's scalar read fields. The recipe declaration's `validation.read`
 * uses these instances, so `generatedRecipeFieldSchemas.read` shares them; they
 * live here because a sub-recipe line (`recipe-fields.ts`) embeds them inside
 * that same declaration, which therefore cannot read its own generated map.
 */
export const rawRecipeTopLevelFields = {
  id: recipeShortcode,
  name: z.string(),
  ...timestampedFields,
  meta: recipeMeta,
  // Strong provenance, derived from the DB columns on read. Output-only for now
  // (`meta.url` still drives the write path); nullish so older rows are lenient.
  source: recipeSource.nullish(),
  yield: recipeYieldSchema.nullish(),
  servings: recipeServings.nullish(),
  fieldResolutions: optionalFieldResolutionsSchema,
  tags: recipeTags.nullish(),
  notes: recipeNotes.nullish(),
  // Lineage pointer only — nullable(), not nullish(), because it's always
  // present on read (never absent) even when there's no fork.
  forkedFromRecipeId: recipeShortcode.nullable(),
  // Derived from the joined parent recipe's name, same "<ref>Id" +
  // "<ref>Name" pairing as Task.parentTaskId/parentTaskName.
  forkedFromRecipeName: z.string().nullable(),
  // Store-bought ingredient used BY DEFAULT whenever this recipe is referenced as a sub-recipe.
  defaultSubstituteIngredientId: ingredientShortcode
    .nullable()
    .optional()
    .describe(
      "Store-bought ingredient used BY DEFAULT whenever another recipe references this recipe as a sub-recipe (overrides homemade in costing, nutrition, availability, and shopping lists unless a meal explicitly selects optionIndex: 0). Leave null to default to homemade.",
    ),
  defaultSubstituteIngredientName: z.string().nullable().optional(),
  // Batch-cooked household staple (e.g. steamed rice, chicken stock).
  isStaple: z.boolean().default(false),
};

export const rawRecipeTopLevel = z.object(rawRecipeTopLevelFields);
export type RawRecipeTopLevel = z.infer<typeof rawRecipeTopLevel>;

type RecipeRead = import("./entity-field-envelopes").EntityFieldEnvelopeRead<
  "recipe",
  "detail"
>;
export type RecipeServingBasis = Pick<RecipeRead, "yield"> & {
  fields: Pick<RecipeRead["fields"], "servings">;
};

/**
 * A serving count and a weight that cannot both be right. Advisory: it asks
 * for a second look and never blocks saving an amount.
 */
export const servingYieldWarning = z
  .object({
    code: z
      .enum([
        "serving_weight_low",
        "serving_weight_high",
        "yield_missing",
        "actual_yield_low",
        "actual_yield_high",
      ])
      .meta({ id: "ServingYieldWarningCode" }),
    message: z.string().describe("Sentence a client can show as is"),
  })
  .meta({ id: "ServingYieldWarning" });
export type ServingYieldWarning = z.infer<typeof servingYieldWarning>;

export type RecipeServingBounds = { lower: number; upper?: number };

const positiveServingBounds = (
  lower: number,
  upper?: number,
): RecipeServingBounds | null => {
  if (!Number.isFinite(lower) || lower <= 0) return null;
  if (upper === undefined || upper === lower) return { lower };
  return Number.isFinite(upper) && upper > lower ? { lower, upper } : null;
};

export const recipeYieldServingBounds = (
  recipeYield: RecipeYield | null | undefined,
): RecipeServingBounds | null => {
  if (recipeYield?.servings) {
    return positiveServingBounds(
      recipeYield.servings.min,
      recipeYield.servings.max,
    );
  }
  if (!recipeYield) return null;
  const amount = [recipeYield, ...(recipeYield.equivalents ?? [])].find(
    ({ unit }) => unit === "serving" || unit === "servings",
  );
  return amount ? positiveServingBounds(amount.value, amount.upperValue) : null;
};

export const resolveRecipeServingBounds = (
  recipe: Pick<RawRecipeTopLevel, "servings" | "yield">,
): RecipeServingBounds | null =>
  // A legacy imported minimum can equal an authored override. Preserve the
  // stored assignment until its provenance has been verified.
  recipe.servings != null
    ? positiveServingBounds(recipe.servings)
    : recipeYieldServingBounds(recipe.yield);

/** Compatibility accessor for older clients and scalar field envelopes. */
export const resolveRecipeServingValue = (
  recipe: Pick<RawRecipeTopLevel, "servings" | "yield">,
): number | null => resolveRecipeServingBounds(recipe)?.lower ?? null;

/** Read consumers use the same effective result as lists and explanations. */
export const recipeServingsForRead = (
  recipe: RecipeServingBasis,
): number | null => {
  const result = recipe.fields.servings.result;
  return result.kind !== "missing" && result.decision.outcome.kind === "value"
    ? result.decision.outcome.value
    : null;
};

export const recipeServingBoundsForRead = (
  recipe: RecipeServingBasis,
): RecipeServingBounds | null => {
  const servingField = recipe.fields.servings;
  const lower = recipeServingsForRead(recipe);
  if (lower === null) return null;
  const assignment = servingField.current.assignment;
  if (assignment?.kind === "inherit" || assignment == null) {
    const yieldBounds = recipeYieldServingBounds(recipe.yield);
    if (yieldBounds?.lower === lower) return yieldBounds;
  }
  return positiveServingBounds(lower);
};
