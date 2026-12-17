import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { fdcId, TIER1_NUTRIENT_KEYS } from "@cubby/schemas/usda-food";
import { z } from "zod";

export const nutrientKey = z.enum(TIER1_NUTRIENT_KEYS);

const coverage = withNativeMeta(
  z
    .object({
      covered: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      supplementFdcIds: z.array(fdcId).optional(),
      inferredZero: z.number().int().nonnegative().optional(),
      // Substitutes are alternatives, never additional portions in a subtotal.
      alternativesCovered: z.number().int().nonnegative().optional(),
      alternativesTotal: z.number().int().positive().optional(),
      mean: z.number().nonnegative().optional(),
      lowerProductId: z.string().optional(),
      upperProductId: z.string().optional(),
    })
    .refine(
      (value) =>
        value.covered <= value.total &&
        (value.inferredZero ?? 0) <= value.covered &&
        (value.alternativesTotal === undefined
          ? value.alternativesCovered === undefined
          : value.alternativesCovered !== undefined &&
            value.alternativesCovered <= value.alternativesTotal),
      "Coverage exceeds the contributor count",
    )
    // A type-driven mock cannot satisfy `covered <= total`; pin one example.
    .meta({
      id: "MeasureEstimateCoverage",
      mockValue: { covered: 1, total: 1 },
    }),
  { nativeConstructible: true },
);
export type MeasureEstimateCoverage = z.infer<typeof coverage>;

const knownEstimate = {
  lower: z.number().nonnegative(),
  upper: z.number().nonnegative().nullable(),
  coverage,
};

export const completeEstimateStatus = z.literal("complete");

/** Bounds describe known contributions; partial estimates do not bound missing inputs. */
export const measureEstimate = z
  .discriminatedUnion("status", [
    withNativeMeta(
      z.object({ status: completeEstimateStatus, ...knownEstimate }),
      {
        nativeConstructible: true,
      },
    ),
    withNativeMeta(
      z.object({ status: z.literal("partial"), ...knownEstimate }),
      {
        nativeConstructible: true,
      },
    ),
    withNativeMeta(
      z
        .object({
          status: z.literal("unavailable"),
          reason: z.enum([
            "no_data",
            "yield_missing",
            "empty",
            "not_applicable",
          ]),
          // Present when the aggregate saw contributors but priced none of them
          // (`covered` is always 0); absent for `empty` and for single-value
          // display estimates with no contributors.
          coverage: coverage.optional(),
        })
        .refine(
          (value) =>
            value.coverage === undefined || value.coverage.covered === 0,
          "Unavailable estimates cannot cover contributors",
        ),
      { nativeConstructible: true },
    ),
    withNativeMeta(
      z.object({
        status: z.literal("pending"),
        reason: z.enum(["totals_missing", "totals_stale"]),
      }),
      { nativeConstructible: true },
    ),
  ])
  .refine(
    (value) =>
      !("upper" in value) || value.upper == null || value.upper >= value.lower,
    "Upper amount is below the lower amount",
  );
export type MeasureEstimate = z.infer<typeof measureEstimate>;

export const nutritionEstimate = z.record(nutrientKey, measureEstimate);
export type NutritionEstimate = z.infer<typeof nutritionEstimate>;

/**
 * What `Recipe.totals` persists: cost plus the full nutrient catalog. The
 * read shape adds `macros`, a projection every reader would otherwise
 * derive by hand; it is never stored.
 */
const nutritionTotalsValues = z.object({
  cost: measureEstimate,
  nutrition: nutritionEstimate,
});
export const NUTRITION_TOTALS_CALCULATION_VERSION = 5;
export const storedNutritionTotals = nutritionTotalsValues.extend({
  calculationVersion: z.number().int().positive().optional(),
});
export type StoredNutritionTotals = z.infer<typeof storedNutritionTotals>;

/**
 * The four everyday macros, each an honest estimate; `partial` when any is only partly known.
 */
const macroSummary = z
  .object({
    calories: measureEstimate,
    protein: measureEstimate,
    carbs: measureEstimate,
    fat: measureEstimate,
    partial: z.boolean(),
  })
  .meta({ id: "MacroSummary" });
export type MacroSummary = z.infer<typeof macroSummary>;

export const nutritionTotals = nutritionTotalsValues.extend({
  macros: macroSummary,
  /** Linked inputs have changed since these figures were calculated. */
  stale: z.boolean().optional(),
});
export type NutritionTotals = z.infer<typeof nutritionTotals>;

const macrosOf = (nutrition: NutritionEstimate): MacroSummary => {
  const macros = {
    calories: nutrition.kcal,
    protein: nutrition.protein,
    carbs: nutrition.carbs,
    fat: nutrition.fat,
  };
  return {
    ...macros,
    partial: Object.values(macros).some(
      (estimate) => estimate.status === "partial",
    ),
  };
};

/**
 * The USDA food behind a figure. `dataType` stays an open string so a new
 * FoodData Central release never breaks an installed client.
 */
export const usdaFoodSource = z
  .object({
    fdcId: z.number().int().positive(),
    dataType: z.string(),
    dataTypeLabel: z.string().describe("Reader label, such as SR Legacy"),
    description: z.string(),
  })
  .meta({ id: "UsdaFoodSource" });
export type UsdaFoodSource = z.infer<typeof usdaFoodSource>;

/** Where one food's calories come from. */
export const nutritionProvenance = z
  .object({
    source: z
      .enum(["label", "usda", "recipe", "manual"])
      .meta({ id: "NutritionProvenanceSource" }),
    detail: z
      .string()
      .nullable()
      .describe("Short qualifier: the label's brand or the USDA data type"),
    usda: usdaFoodSource.nullable(),
  })
  .meta({ id: "NutritionProvenance" });
export type NutritionProvenance = z.infer<typeof nutritionProvenance>;

/** The read shape of stored or freshly computed totals. */
export const withMacros = (totals: StoredNutritionTotals): NutritionTotals => ({
  cost: totals.cost,
  nutrition: totals.nutrition,
  macros: macrosOf(totals.nutrition),
});

/**
 * A scalar preview exists only for a complete, single-valued estimate with
 * all eligible alternatives covered. Ranges and incomplete estimates use
 * their full estimate display instead of an arbitrary scalar.
 */
export const estimateFigure = (
  estimate: MeasureEstimate | undefined,
  digits: number,
): number | null =>
  estimate?.status === "complete" &&
  (estimate.upper == null || estimate.upper === estimate.lower) &&
  estimate.coverage.alternativesCovered === estimate.coverage.alternativesTotal
    ? Number(estimate.lower.toFixed(digits))
    : null;

/**
 * The flat preview projection of recipe or meal totals — the facts the hover
 * card declares with `display.preview`, read off the same estimates.
 */
export const totalsPreview = (
  totals: Pick<NutritionTotals, "cost" | "macros"> | null | undefined,
) => ({
  cost: estimateFigure(totals?.cost, 2),
  calories: estimateFigure(totals?.macros.calories, 0),
  protein: estimateFigure(totals?.macros.protein, 1),
  carbs: estimateFigure(totals?.macros.carbs, 1),
  fat: estimateFigure(totals?.macros.fat, 1),
});

/** Stamp newly computed totals for persistence. */
export const toStoredTotals = ({
  cost,
  nutrition,
}: StoredNutritionTotals): StoredNutritionTotals => ({
  cost,
  nutrition,
  calculationVersion: NUTRITION_TOTALS_CALCULATION_VERSION,
});

/**
 * Totals whose nutrient record may be a subset of the 22 keys — the shape an
 * MCP read publishes when the caller asked for `kcal` only or no nutrition.
 * `z.record` over an enum key is exhaustive in Zod 4; `partialRecord` is the
 * only way to say "some of these keys".
 */
export const nutritionTotalsPartial = z.object({
  cost: measureEstimate,
  nutrition: z.partialRecord(nutrientKey, measureEstimate),
});
export type NutritionTotalsPartial = z.infer<typeof nutritionTotalsPartial>;

export const nutritionBasis = z.enum(["whole", "serving"]);
export type NutritionBasis = z.infer<typeof nutritionBasis>;

export const hasKnownEstimate = (
  estimate: MeasureEstimate,
): estimate is Extract<MeasureEstimate, { status: "complete" | "partial" }> =>
  estimate.status === "complete" || estimate.status === "partial";

/** Contributor counts for known or unavailable estimates; `undefined` when unknown. */
export const estimateCoverage = (
  estimate: MeasureEstimate,
): MeasureEstimateCoverage | undefined =>
  hasKnownEstimate(estimate) || estimate.status === "unavailable"
    ? estimate.coverage
    : undefined;

/** Build every catalog entry, including unavailable nutrients, without a sparse record. */
export const buildNutrition = (
  getEstimate: (key: z.infer<typeof nutrientKey>) => MeasureEstimate,
): NutritionEstimate =>
  nutritionEstimate.parse(
    Object.fromEntries(
      TIER1_NUTRIENT_KEYS.map((key) => [key, getEstimate(key)]),
    ),
  );

/**
 * A per-product Nutrition Facts override, transcribed from a package label —
 * for products USDA has no entry for (e.g. a store-brand tortilla). Stored
 * per the label's stated serving (what a package prints); scaled to per-100 g
 * at the TS→WASM boundary (`label-nutrition.ts`). Precedence: label > fdc_id
 * (USDA) > none.
 */
export const productLabelNutrition = z
  .object({
    /** Grams in the label's stated serving (Hero tortilla: 44). */
    servingGrams: z.number().positive(),
    /** Evidence is scoped to this label. A replacement label must re-establish it. */
    formulation: z
      .object({
        manufacturerReference: z.string().trim().min(1).optional(),
        variant: z.string().trim().min(1).optional(),
        ingredients: z.string().trim().min(1).optional(),
        verifiedFdcId: fdcId.optional(),
        evidence: z.string().trim().min(1),
      })
      .optional(),
    /** Per-serving amounts exactly as printed, in each key's TIER1 unit. */
    nutrients: z.partialRecord(nutrientKey, z.number().nonnegative()),
    inferredZeroNutrients: z.array(nutrientKey).optional(),
    inferenceEvidence: z.string().trim().min(1).nullable().optional(),
    /**
     * Provenance note, e.g. "Hero package label".
     */
    source: z.string().nullable(),
  })
  .refine(
    (v) => Object.keys(v.nutrients).length > 0,
    "A label needs at least one nutrient",
  )
  .refine(
    (value) =>
      (value.inferredZeroNutrients?.length ?? 0) === 0 ||
      Boolean(value.inferenceEvidence),
    "Inferred zero nutrients need explicit label evidence",
  )
  .refine(
    (value) =>
      (value.inferredZeroNutrients ?? []).every(
        (key) => value.nutrients[key] === undefined,
      ),
    "A nutrient cannot be both measured and inferred zero",
  );
export type ProductLabelNutrition = z.infer<typeof productLabelNutrition>;
