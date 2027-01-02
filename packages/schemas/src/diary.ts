import { FOOD_HISTORY_DAYS } from "@cubby/schemas/values/client-constants";
import { fdcId } from "@cubby/schemas/usda-food";
/**
 * Per-person food diary reads and moves layered over Meals.
 *
 * A diary day is one member's view of household Meals: direct food entries
 * (`MealFoodEntry`) and recipe portions (`MealRecipePortion`) addressed to that
 * person. Nothing here is stored separately; every read derives from those two
 * tables plus the meal's `date` and `mealType`.
 */
import { z } from "zod";

import { operationReceiptKey, plainDate, uniqueBy } from "./base-entity";
import { dateTime } from "./codec";
import { dayCompletenessReviewSchema } from "./coaching";
import { reportBlock } from "./entity-report";
import {
  ingredientShortcode,
  ledgerPartyShortcode,
  mealFoodEntryId,
  mealRecipeId,
  mealShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifiers";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import {
  saveMealRecipePreparationInput,
  saveMealRecipePreparationOut,
} from "./meal";
import { mealTypeSchema } from "./meal-classification";
import {
  mealEntryEvidenceInput,
  mealEntryEvidenceOut,
  mealFoodNutrients,
  mealFoodNutrientValues,
  mealUsdaFoodSelection,
  portionDescription,
} from "./meal-fields";
import {
  mealFoodAmount,
  mealIntakeIntent,
  mealIntakeSource,
  mealIntakeState,
  mealYieldGrams,
} from "./meal-shared";
import { nutrientKey } from "./nutrition";

/** An estimate as one number when exact, `pending`, null when unavailable, else bounds. */
export const compactNutrientEstimate = z.union([
  z.number(),
  z.null(),
  z.literal("pending"),
  z.object({
    lower: z.number(),
    upper: z.number().nullable(),
    partial: z.boolean(),
    alternativesCovered: z.number().int().nonnegative().optional(),
    alternativesTotal: z.number().int().positive().optional(),
    supplementFdcIds: z.array(fdcId).optional(),
    inferredZero: z.number().int().nonnegative().optional(),
  }),
]);
export type CompactNutrientEstimate = z.infer<typeof compactNutrientEstimate>;

export const compactNutrition = z.partialRecord(
  nutrientKey,
  compactNutrientEstimate,
);

/** Macro keys every diary total carries: kcal plus protein/carbs/fat/fiber grams. */
export const diaryMacroKeys = [
  "kcal",
  "protein",
  "carbs",
  "fat",
  "fiber",
] as const;

const diaryMacros = z.object({
  kcal: compactNutrientEstimate,
  protein: compactNutrientEstimate,
  carbs: compactNutrientEstimate,
  fat: compactNutrientEstimate,
  fiber: compactNutrientEstimate,
});
export type DiaryMacros = z.infer<typeof diaryMacros>;

// ---------------------------------------------------------------------------
// diary.week
// ---------------------------------------------------------------------------

export const diaryWeekInput = z.object({
  ledgerPartyId: ledgerPartyShortcode.describe("Member or guest whose diary"),
  from: plainDate.describe(
    "First day of the seven-day window; the client picks the week start",
  ),
});

/**
 * `empty`: nothing addressed to this person. `planned`: only planned entries.
 * `logged`: only eaten (logged or assumed eaten) entries. `partial`: both.
 * Skipped entries alone leave a day `empty` for totals but are counted.
 */
const diaryDayStatus = z
  .enum(["empty", "planned", "logged", "partial"])
  .meta({ id: "DiaryDayStatus" });

const diaryDayReview = z
  .object({
    completeness: dayCompletenessReviewSchema,
    note: z.string().nullable(),
    reviewedAt: dateTime,
  })
  .meta({ id: "DiaryDayReview" });

/** Coaching daily targets for one date (kcal, grams of protein/carbs/fat). */
const diaryTargets = z
  .object({
    kcal: z.number().nonnegative(),
    protein: z
      .number()
      .nonnegative()
      .nullable()
      .describe(
        "Null when the program has a calorie target but no macro split",
      ),
    carbs: z.number().nonnegative().nullable(),
    fat: z.number().nonnegative().nullable(),
  })
  .meta({ id: "DiaryTargets" });
export type DiaryTargets = z.infer<typeof diaryTargets>;

const diaryMealTypeCount = z.object({
  mealType: mealTypeSchema.nullable().describe("Null for unslotted meals"),
  entries: z.number().int().nonnegative(),
});

const diaryCalorieGapReason = z
  .enum([
    "no_data",
    "yield_missing",
    "totals_missing",
    "totals_stale",
    "partial",
    "missing_alternatives",
    "estimated",
  ])
  .meta({ id: "DiaryCalorieGapReason" });
export type DiaryCalorieGapReason = z.infer<typeof diaryCalorieGapReason>;

const diaryCalorieContributor = z
  .object({
    mealId: mealShortcode.optional(),
    name: z.string(),
    intakeState: mealIntakeState,
    kcal: compactNutrientEstimate,
    gapReasons: z.array(diaryCalorieGapReason),
    /** Server-worded labels matching `gapReasons`. */
    gapReasonLabels: z.array(z.string()).optional(),
  })
  .meta({ id: "DiaryCalorieContributor" });
export type DiaryCalorieContributor = z.infer<typeof diaryCalorieContributor>;

const diaryCalorieContributors = z
  .object({
    largest: z.array(diaryCalorieContributor).max(3),
    gaps: z.array(diaryCalorieContributor).max(3),
    gapCount: z.number().int().nonnegative(),
  })
  .meta({ id: "DiaryCalorieContributors" });
export type DiaryCalorieContributors = z.infer<typeof diaryCalorieContributors>;

const diaryDayRecordState = z
  .object({
    kind: z.enum([
      "upcoming",
      "empty",
      "planned",
      "partly_logged",
      "logged",
      "reviewed_complete",
      "reviewed_partial",
      "reviewed_fasting",
      "reviewed_untracked",
    ]),
    label: z.string(),
    isSettled: z.boolean(),
    hasCalorieGaps: z.boolean(),
    tone: z.enum(["positive", "warning", "muted", "neutral"]),
  })
  .meta({ id: "DiaryDayRecordState" });
export type DiaryDayRecordState = z.infer<typeof diaryDayRecordState>;

const diaryWeekContributorFood = z
  .object({
    id: z.string(),
    name: z.string(),
    kcalLower: z.number(),
    kcalUpper: z.number().nullable(),
    isPartial: z.boolean(),
    isEstimated: z.boolean(),
    formattedKcal: z.string(),
    appearances: z.array(
      z.object({
        date: plainDate,
        kcalLower: z.number(),
        kcalUpper: z.number().nullable(),
        isPartial: z.boolean(),
        isPlanned: z.boolean(),
      }),
    ),
  })
  .meta({ id: "DiaryWeekContributorFood" });

const diaryWeekContributorGap = z
  .object({
    id: z.string(),
    name: z.string(),
    date: plainDate,
    kcal: compactNutrientEstimate,
    reasons: z.array(diaryCalorieGapReason),
    reasonLabels: z.array(z.string()),
  })
  .meta({ id: "DiaryWeekContributorGap" });

const diaryWeekBasisContributors = z
  .object({
    foods: z.array(diaryWeekContributorFood),
    gaps: z.array(diaryWeekContributorGap),
    gapCount: z.number().int().nonnegative(),
    unlistedGapCount: z.number().int().nonnegative(),
    unreportedDays: z.array(plainDate),
  })
  .meta({ id: "DiaryWeekBasisContributors" });

const diaryWeekMacroTrend = z
  .object({
    nutrient: z.enum(["kcal", "protein", "carbs", "fat", "fiber"]),
    label: z.string(),
    unit: z.string(),
    averageLower: z.number().nullable(),
    averageUpper: z.number().nullable(),
    isPartial: z.boolean(),
    isEstimated: z.boolean(),
    formattedAverage: z.string(),
    days: z.number().int().nonnegative(),
    unknownDays: z.number().int().nonnegative(),
    incompleteDays: z.number().int().nonnegative(),
    goal: z.number().nullable(),
    formattedGoal: z.string().nullable(),
    adherenceLabel: z.string().nullable(),
    adherenceTone: z.enum(["positive", "warning", "muted", "neutral"]),
  })
  .meta({ id: "DiaryWeekMacroTrend" });

const diaryWeekInsights = z
  .object({
    completeness: z.object({
      settled: z.number().int().nonnegative(),
      open: z.number().int().nonnegative(),
      calorieGaps: z.number().int().nonnegative(),
      summary: z.string(),
    }),
    contributors: z.object({
      actual: diaryWeekBasisContributors,
      projected: diaryWeekBasisContributors,
    }),
    macroTrends: z.array(diaryWeekMacroTrend),
    blocks: z.array(reportBlock),
  })
  .meta({ id: "DiaryWeekInsights" });
export type DiaryWeekInsights = z.infer<typeof diaryWeekInsights>;

const diaryWeekDay = z
  .object({
    date: plainDate,
    status: diaryDayStatus,
    entries: z.number().int().nonnegative(),
    eaten: z
      .number()
      .int()
      .nonnegative()
      .describe("Entries in `logged` or `assumed_eaten` state"),
    planned: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    hasEstimates: z.boolean(),
    projectedHasEstimates: z.boolean(),
    /** Actual consumed totals at `asOf` (logged + assumed eaten). */
    nutrition: diaryMacros,
    /** Supported eaten lower bounds by nutrient. An omitted key has no confirmed amount. */
    certainNutrition: z.record(z.string(), z.number()).optional(),
    /** Actual plus planned; excludes skipped. */
    projectedNutrition: diaryMacros,
    /** Additional nutrients follow the same clock and member as the macros. */
    nutrients: z
      .array(
        z
          .object({
            key: nutrientKey,
            actual: compactNutrientEstimate,
            projected: compactNutrientEstimate,
          })
          .meta({ id: "DiaryDayNutrient" }),
      )
      .optional(),
    /** Ranked rows and gaps from the same intake and clock as the totals. */
    contributors: z
      .object({
        actual: diaryCalorieContributors,
        projected: diaryCalorieContributors,
      })
      .meta({ id: "DiaryDayCalorieContributors" })
      .optional(),
    mealTypes: z.array(diaryMealTypeCount),
    /**
     * The member's stored completeness review for the day, when they may read
     * coaching data. Null when unreviewed or not readable.
     */
    review: diaryDayReview.nullable(),
    /**
     * Coaching targets in effect that day (weekday split, accepted check-ins
     * applied). Null without a program or coaching read access.
     */
    targets: diaryTargets.nullable(),
    /** Server-computed completeness classification for this day. */
    recordState: diaryDayRecordState.optional(),
  })
  .meta({ id: "DiaryWeekDay" });
export type DiaryWeekDay = z.infer<typeof diaryWeekDay>;

export const diaryWeekOut = z
  .object({
    ledgerPartyId: ledgerPartyShortcode,
    from: plainDate,
    to: plainDate,
    today: plainDate.describe("Household-local date at `asOf`"),
    asOf: dateTime,
    nextTransitionAt: dateTime.nullable(),
    days: z.array(diaryWeekDay).length(7),
    /** Server-computed weekly nutrition insights (completeness, ranked contributors, macro trends). */
    insights: diaryWeekInsights.optional(),
  })
  .meta({ id: "DiaryWeekOut" });
export type DiaryWeekOut = z.infer<typeof diaryWeekOut>;

// ---------------------------------------------------------------------------
// diary.move
// ---------------------------------------------------------------------------

/** The handle of one diary row, as moves and intake-intent writes take it. */
export const diaryEntryRef = z
  .discriminatedUnion("entryKind", [
    z.object({
      entryKind: z.literal("food"),
      mealId: mealShortcode.describe("Meal the food entry is on now"),
      id: mealFoodEntryId,
    }),
    z.object({
      entryKind: z.literal("recipePortion"),
      mealRecipeId: mealRecipeId.describe(
        "Recipe occurrence the portion draws from (stays the same after a move)",
      ),
      mealId: mealShortcode.describe("Meal the portion is served at now"),
      ledgerPartyId: ledgerPartyShortcode,
    }),
  ])
  .meta({ id: "DiaryEntryRef" });
export type DiaryEntryRef = z.infer<typeof diaryEntryRef>;

export const diaryMoveInput = z
  .object({
    entry: diaryEntryRef,
    date: plainDate.describe("Target day"),
    mealType: mealTypeSchema.describe("Target meal slot"),
    targetMealId: mealShortcode
      .optional()
      .describe(
        "Exact target meal when the slot holds several meals; must be on `date` with `mealType`",
      ),
  })
  .meta({ id: "DiaryMoveInput" });
export type DiaryMoveInput = z.infer<typeof diaryMoveInput>;

export const diaryMoveOut = z
  .object({
    entryKind: z.enum(["food", "recipePortion"]),
    id: mealFoodEntryId.nullable(),
    mealRecipeId: mealRecipeId.nullable(),
    ledgerPartyId: ledgerPartyShortcode,
    fromMealId: mealShortcode,
    toMealId: mealShortcode,
    date: plainDate,
    mealType: mealTypeSchema,
    createdMeal: z
      .boolean()
      .describe(
        "True when no meal existed in the target slot and one was made",
      ),
    intakeIntent: mealIntakeIntent,
    intakeState: mealIntakeState,
    intakeSource: mealIntakeSource,
    nextTransitionAt: dateTime.nullable(),
  })
  .meta({ id: "DiaryMoveOut" });

// ---------------------------------------------------------------------------
// Shared subject
// ---------------------------------------------------------------------------

/** A catalog food or recipe whose eating history is read. */
export const diaryHistorySubject = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("product"), productId: productShortcode }),
    z.object({
      kind: z.literal("ingredient"),
      ingredientId: ingredientShortcode,
    }),
    z.object({ kind: z.literal("recipe"), recipeId: recipeShortcode }),
  ])
  .meta({ id: "DiaryHistorySubject" });
export type DiaryHistorySubject = z.infer<typeof diaryHistorySubject>;

// ---------------------------------------------------------------------------
// diary.suggestions
// ---------------------------------------------------------------------------

/** A direct food source, as `saveFoods` accepts it. */
const diaryFoodSource = z
  .discriminatedUnion("sourceKind", [
    z.object({
      sourceKind: z.literal("product"),
      productId: productShortcode,
    }),
    z.object({
      sourceKind: z.literal("ingredient"),
      ingredientId: ingredientShortcode,
    }),
    z.object({
      sourceKind: z.literal("manual"),
      fdcId: fdcId.optional(),
      portionDescription,
      name: z.string(),
      nutrients: mealFoodNutrients,
    }),
  ])
  .meta({ id: "DiaryFoodSource" });
export type DiaryFoodSource = z.infer<typeof diaryFoodSource>;

/**
 * A `meal.saveFoods` entry without `mealId`: spread `{ ...draft, mealId }`
 * once the target meal is known. Intent is omitted so the server default
 * applies (logged today/past, planned future).
 */
const draftEvidence = mealEntryEvidenceInput
  .nullable()
  .optional()
  .describe(
    "What was originally recorded; a repeat carries it without the eaten time",
  );
const diaryFoodDraft = z
  .discriminatedUnion("sourceKind", [
    z.object({
      sourceKind: z.literal("product"),
      ledgerPartyId: ledgerPartyShortcode,
      productId: productShortcode,
      amount: mealFoodAmount,
      isEstimate: z.boolean(),
      evidence: draftEvidence,
    }),
    z.object({
      sourceKind: z.literal("ingredient"),
      ledgerPartyId: ledgerPartyShortcode,
      ingredientId: ingredientShortcode,
      amount: mealFoodAmount,
      isEstimate: z.boolean(),
      evidence: draftEvidence,
    }),
    z.object({
      sourceKind: z.literal("manual"),
      fdcId: fdcId.optional(),
      portionDescription,
      ledgerPartyId: ledgerPartyShortcode,
      name: z.string().trim().min(1).max(200),
      nutrients: mealFoodNutrients,
      amount: mealFoodAmount.nullable(),
      isEstimate: z.boolean(),
      evidence: draftEvidence,
    }),
  ])
  .meta({ id: "DiaryFoodDraft" });
export type DiaryFoodDraft = z.infer<typeof diaryFoodDraft>;

export const diaryLogInput = diaryMoveInput
  .omit({ entry: true })
  .extend({
    entries: z
      .array(
        z.discriminatedUnion("sourceKind", [
          ...diaryFoodDraft.options,
          z.object({
            ...mealUsdaFoodSelection,
            ledgerPartyId: ledgerPartyShortcode,
            isEstimate: z.boolean(),
            evidence: draftEvidence,
          }),
        ]),
      )
      .min(1)
      .max(64),
    intakeIntent: mealIntakeIntent.optional(),
  })
  .meta({ id: "DiaryLogInput" });

export type DiaryLogInput = z.infer<typeof diaryLogInput>;
export const diaryLogOut = z
  .object({ mealId: mealShortcode, saved: z.number().int() })
  .meta({ id: "DiaryLogOut" });

const diaryRecipePortions = z
  .array(
    z
      .object({
        ledgerPartyId: ledgerPartyShortcode,
        amount: mealFoodAmount,
        intakeIntent: mealIntakeIntent.optional(),
        confirmed: z.boolean().optional(),
      })
      .meta({ id: "DiaryRecipePortion" }),
  )
  .refine(
    ...uniqueBy<{ ledgerPartyId: string }>(
      (portion) => portion.ledgerPartyId,
      "portions must not repeat a ledger party",
    ),
  );

export const diarySavePreparationInput = saveMealRecipePreparationInput
  .omit({ changes: true })
  .extend({
    date: plainDate,
    mealType: mealTypeSchema,
    portions: diaryRecipePortions,
  })
  .meta({ id: "DiarySavePreparationInput" });
export type DiarySavePreparationInput = z.infer<
  typeof diarySavePreparationInput
>;

// ---------------------------------------------------------------------------
// diary.logRecipe
// ---------------------------------------------------------------------------

const diaryLogRecipeCommon = {
  date: plainDate.describe("Day the portions are eaten"),
  mealType: mealTypeSchema
    .nullable()
    .optional()
    .describe(
      "Meal slot the portions are eaten in; may be null or omitted when naming an existing unslotted targetMealId",
    ),
  targetMealId: diaryMoveInput.shape.targetMealId,
  portions: diaryRecipePortions
    .min(1)
    .max(16)
    .describe("One independent amount per person"),
};

/**
 * Eat a recipe from a batch that already exists, or cook a new one. A new
 * batch is written only here, with its portions, so opening a picker never
 * leaves an empty preparation behind.
 */
export const diaryLogRecipeInput = z
  .discriminatedUnion("mode", [
    z.object({
      ...diaryLogRecipeCommon,
      mode: z.literal("existingPreparation"),
      mealRecipeId: mealRecipeId.describe("Batch the portions come from"),
    }),
    z.object({
      ...diaryLogRecipeCommon,
      mode: z.literal("newBatch"),
      recipeId: recipeShortcode,
      actualYieldGrams: mealYieldGrams
        .nullable()
        .optional()
        .describe("Weighed cooked yield of the whole batch"),
      servings: z
        .number()
        .positive()
        .optional()
        .describe(
          "Servings cooked; scales the batch against the recipe's servings. Omit for one unscaled batch.",
        ),
      cookNote: z.string().trim().max(2000).nullable().optional(),
    }),
  ])
  .meta({ id: "DiaryLogRecipeInput" });
export type DiaryLogRecipeInput = z.infer<typeof diaryLogRecipeInput>;

export const diaryLogRecipeOut = z
  .object({
    mealId: mealShortcode.describe("Meal the portions were served at"),
    mealRecipeId: mealRecipeId.describe("Batch the portions came from"),
    createdMeal: z.boolean(),
    createdBatch: z.boolean(),
    savedPortions: z.array(
      z
        .object({
          ledgerPartyId: ledgerPartyShortcode,
          amount: mealFoodAmount.describe(
            "Stored total, including any amount this person already had from the same batch at this meal",
          ),
          accumulated: z
            .boolean()
            .describe("True when the amount was added to an eaten portion"),
        })
        .meta({ id: "DiarySavedRecipePortion" }),
    ),
    preparation: saveMealRecipePreparationOut,
  })
  .meta({ id: "DiaryLogRecipeOut" });
export type DiaryLogRecipeOut = z.infer<typeof diaryLogRecipeOut>;

// ---------------------------------------------------------------------------
// meal.logMeal
// ---------------------------------------------------------------------------

const loggedFoodFields = {
  isEstimate: z.boolean().default(false),
  intakeIntent: mealIntakeIntent
    .optional()
    .describe("Overrides the meal's intakeIntent for this food"),
};
const [productDraft, ingredientDraft, manualDraft] = diaryFoodDraft.options;
const logMealFood = z
  .discriminatedUnion("sourceKind", [
    productDraft.extend(loggedFoodFields),
    ingredientDraft.extend(loggedFoodFields),
    manualDraft.extend({
      ...loggedFoodFields,
      amount: mealFoodAmount.nullable().default(null),
    }),
    z.object({
      ...mealUsdaFoodSelection,
      ledgerPartyId: ledgerPartyShortcode,
      evidence: draftEvidence,
      ...loggedFoodFields,
    }),
  ])
  .meta({ id: "LogMealFood" });

const [existingBatch, newBatch] = diaryLogRecipeInput.options;
const slotFields = { date: true, mealType: true, targetMealId: true } as const;
const logMealPreparation = z
  .discriminatedUnion("mode", [
    existingBatch.omit(slotFields),
    newBatch.omit(slotFields),
  ])
  .meta({ id: "LogMealPreparation" });

export const logMealInput = z
  .object({
    idempotencyKey: operationReceiptKey.describe(
      "Stable key for this eating event; resend the same key with the same input to retry",
    ),
    date: diaryLogRecipeCommon.date,
    mealType: diaryLogRecipeCommon.mealType,
    targetMealId: diaryMoveInput.shape.targetMealId,
    intakeIntent: mealIntakeIntent
      .optional()
      .describe(
        "Intent of every food and portion that does not set its own; omit for logged on today and past days, planned on future days",
      ),
    foods: z
      .array(logMealFood)
      .max(64)
      .default([])
      .describe("Direct foods, one entry per food and person"),
    preparations: z
      .array(logMealPreparation)
      .max(8)
      .refine(
        ...uniqueBy<z.infer<typeof logMealPreparation>>(
          (item) =>
            item.mode === "existingPreparation"
              ? item.mealRecipeId
              : Symbol("new batch"),
          "preparations must not repeat a batch; list its portions together",
        ),
      )
      .default([])
      .describe("Recipe batches eaten, each with its portions"),
  })
  .refine(
    (input) => input.foods.length + input.preparations.length > 0,
    "Log at least one food or preparation",
  )
  .meta({ id: "LogMealInput" });
export type LogMealInput = z.infer<typeof logMealInput>;

export const logMealOut = z
  .object({
    mealId: mealShortcode,
    date: plainDate,
    mealType: mealTypeSchema.nullable(),
    createdMeal: z.boolean(),
    foods: z
      .array(
        z.object({
          index: z.number().int().nonnegative(),
          id: mealFoodEntryId,
          ledgerPartyId: ledgerPartyShortcode,
        }),
      )
      .describe("One receipt per input food, in input order"),
    preparations: z
      .array(
        z.object({
          index: z.number().int().nonnegative(),
          mealRecipeId: mealRecipeId,
          createdBatch: z.boolean(),
          portions: diaryLogRecipeOut.shape.savedPortions,
        }),
      )
      .describe("One receipt per input preparation, in input order"),
  })
  .meta({ id: "LogMealOut" });
export type LogMealOut = z.infer<typeof logMealOut>;

/** Product stock signal; ingredients count stock of their linked products. */
const diaryInventorySignal = z
  .object({
    onHand: z.boolean(),
    stockEntries: z.number().int().nonnegative(),
  })
  .meta({ id: "DiaryInventorySignal" });

export const diarySuggestionsInput = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  mealType: mealTypeSchema,
  date: plainDate
    .optional()
    .describe(
      "Day being logged; defaults to household today. Foods already on that day's slot are excluded.",
    ),
  limit: z.number().int().min(1).max(30).default(12),
});

const diarySuggestionReason = z
  .enum(["frequent", "recent"])
  .meta({ id: "DiarySuggestionReason" });

const diaryFoodSuggestion = z
  .object({
    key: z.string().describe("Stable client key for the food source"),
    name: z.string(),
    source: diaryFoodSource,
    reason: diarySuggestionReason,
    usualAmount: mealFoodAmount
      .nullable()
      .describe(
        "Amount this person most often eats, this slot first; null before any eaten entry",
      ),
    timesLogged: z.number().int().nonnegative(),
    timesInMealType: z.number().int().nonnegative(),
    lastLoggedOn: plainDate,
    inventory: diaryInventorySignal.nullable(),
    draft: diaryFoodDraft,
  })
  .meta({ id: "DiaryFoodSuggestion" });
export type DiaryFoodSuggestion = z.infer<typeof diaryFoodSuggestion>;

const diaryCombinationSuggestion = z
  .object({
    key: z.string(),
    name: z.string().describe("Joined food names"),
    timesLogged: z.number().int().positive(),
    lastLoggedOn: plainDate,
    lastMealId: mealShortcode,
    foods: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        source: diaryFoodSource,
        amount: mealFoodAmount.nullable(),
      }),
    ),
    drafts: z.array(diaryFoodDraft).min(2),
  })
  .meta({ id: "DiaryCombinationSuggestion" });
export type DiaryCombinationSuggestion = z.infer<
  typeof diaryCombinationSuggestion
>;

const diaryRecentPreparation = z
  .object({
    mealRecipeId,
    mealId: mealShortcode.describe("Meal the batch was cooked for"),
    cookedOn: plainDate,
    totalYieldGramsUpper: z.number().positive().optional(),
    remainingGramsUpper: z.number().positive().optional(),
    remainingServingsUpper: z.number().positive().optional(),
    remainingGrams: z
      .number()
      .positive()
      .nullable()
      .describe(
        "Unassigned grams after eaten, planned, and shared food; null when the yield is unknown",
      ),
    remainingServings: z.number().positive().nullable(),
    totalYieldGrams: z.number().positive().nullable(),
  })
  .meta({ id: "DiaryRecentPreparation" });
export type DiaryRecentPreparation = z.infer<typeof diaryRecentPreparation>;

/** Recipes stay apart from `foods` so older clients keep decoding that union. */
const diaryRecipeSuggestion = z
  .object({
    recipeId: recipeShortcode,
    name: z.string(),
    reason: diarySuggestionReason,
    usualAmount: mealFoodAmount
      .nullable()
      .describe(
        "Amount this person most often eats, this slot first; null before any eaten portion",
      ),
    timesLogged: z.number().int().nonnegative(),
    timesInMealType: z.number().int().nonnegative(),
    lastLoggedOn: plainDate,
    servings: z.number().positive().nullable().describe("Servings per batch"),
    servingsUpper: z.number().positive().optional(),
    yieldGramsUpper: z.number().positive().optional(),
    kcalPerServingUpper: z.number().nonnegative().optional(),
    yieldGrams: z.number().positive().nullable().describe("Grams per batch"),
    kcalPerServing: z
      .number()
      .nonnegative()
      .nullable()
      .describe("Null unless every ingredient's calories are known"),
    baseRecipeId: recipeShortcode
      .optional()
      .describe("Group variations by this ancestor. Log the chosen recipeId."),
    recentPreparations: z
      .array(diaryRecentPreparation)
      .optional()
      .describe("Open cooks for this exact variation, newest first"),
    recentPreparation: diaryRecentPreparation
      .nullable()
      .describe("Newest open batch with food left; log from it before cooking"),
  })
  .meta({ id: "DiaryRecipeSuggestion" });
export type DiaryRecipeSuggestion = z.infer<typeof diaryRecipeSuggestion>;

export const diarySuggestionsOut = z
  .object({
    ledgerPartyId: ledgerPartyShortcode,
    mealType: mealTypeSchema,
    date: plainDate,
    windowFrom: plainDate,
    windowTo: plainDate,
    foods: z.array(diaryFoodSuggestion),
    combinations: z.array(diaryCombinationSuggestion),
    recipeSuggestions: z.array(diaryRecipeSuggestion),
  })
  .meta({ id: "DiarySuggestionsOut" });
export type DiarySuggestionsOut = z.infer<typeof diarySuggestionsOut>;

// ---------------------------------------------------------------------------
// diary.recentFoods
// ---------------------------------------------------------------------------

export const diaryRecentFoodsInput = z.object({
  ledgerPartyId: ledgerPartyShortcode
    .optional()
    .describe(
      "Lead with this person's foods and portions; household foods stay listed",
    ),
  mealType: mealTypeSchema
    .optional()
    .describe("Only this slot; omit for every slot and unslotted meals"),
  date: plainDate
    .optional()
    .describe("Last day read; defaults to household today"),
});

const [productSource, ingredientSource, manualSource] = diaryFoodSource.options;
const diaryRecentFoodSource = z
  .discriminatedUnion("sourceKind", [
    productSource,
    ingredientSource,
    // A USDA food can carry no nutrients of its own.
    manualSource.extend({ nutrients: mealFoodNutrientValues }),
    z.object({ sourceKind: z.literal("recipe"), recipeId: recipeShortcode }),
  ])
  .meta({ id: "DiaryRecentFoodSource" });

const diaryRecentFood = z
  .object({
    key: z.string().describe("Stable client key for the food source"),
    name: z.string(),
    source: diaryRecentFoodSource,
    amount: mealFoodAmount
      .nullable()
      .describe("Latest portion, this person's own when they have one"),
    amountLoggedBy: ledgerPartyShortcode
      .nullable()
      .describe("Who logged `amount`; null when nobody confirmed eating it"),
    isEstimate: z.boolean(),
    evidence: mealEntryEvidenceOut
      .nullable()
      .describe("What was originally recorded for `amount`"),
    timesLogged: z.number().int().positive(),
    lastLoggedOn: plainDate,
  })
  .meta({ id: "DiaryRecentFood" });
export type DiaryRecentFood = z.infer<typeof diaryRecentFood>;

/** Both lists hold the same foods and recipes in different orders. */
export const diaryRecentFoodsOut = z
  .object({
    windowFrom: plainDate,
    windowTo: plainDate,
    recent: z.array(diaryRecentFood),
    frequent: z.array(diaryRecentFood),
  })
  .meta({ id: "DiaryRecentFoodsOut" });

// ---------------------------------------------------------------------------
// diary.usualAmounts
// ---------------------------------------------------------------------------

export const diaryUsualAmountsInput = z
  .object({
    subjects: z.array(diaryHistorySubject).min(1).max(50),
    ledgerPartyIds: z.array(ledgerPartyShortcode).min(1).max(10),
    mealType: mealTypeSchema
      .optional()
      .describe("Prefer amounts eaten in this slot"),
  })
  .meta({ id: "DiaryUsualAmountsInput" });

const diaryUsualAmount = z
  .object({
    lastConfirmedAmount: mealFoodAmount
      .optional()
      .describe(
        "Latest logged amount for this food or recipe for this person within the history window, excluding assumed meals",
      ),
    subject: diaryHistorySubject,
    ledgerPartyId: ledgerPartyShortcode,
    usualAmount: mealFoodAmount
      .nullable()
      .describe("Null when this person has not eaten it"),
    timesEaten: z.number().int().nonnegative(),
    lastEatenOn: plainDate.nullable(),
  })
  .meta({ id: "DiaryUsualAmount" });
export type DiaryUsualAmount = z.infer<typeof diaryUsualAmount>;

export const diaryUsualAmountsOut = z
  .object({
    amounts: z
      .array(diaryUsualAmount)
      .describe("One row per requested subject and person"),
  })
  .meta({ id: "DiaryUsualAmountsOut" });

// ---------------------------------------------------------------------------
// diary.foodHistory
// ---------------------------------------------------------------------------

export const diaryFoodHistoryInput = z.object({
  subject: diaryHistorySubject,
  ledgerPartyId: ledgerPartyShortcode
    .optional()
    .describe("Only this person; omit for everyone who ate it"),
  days: z
    .number()
    .int()
    .min(7)
    .max(730)
    .default(FOOD_HISTORY_DAYS)
    .describe("Look-back window ending household today"),
  entriesPerPerson: z.number().int().min(1).max(200).default(30),
});

const diaryHistoryEntry = z
  .object({
    entryKind: z.enum(["food", "recipePortion"]),
    id: mealFoodEntryId.nullable(),
    mealRecipeId: mealRecipeId.nullable(),
    mealId: mealShortcode,
    date: plainDate,
    mealType: mealTypeSchema.nullable(),
    amount: mealFoodAmount.nullable(),
    intakeState: mealIntakeState,
  })
  .meta({ id: "DiaryHistoryEntry" });

const diaryPersonHistory = z
  .object({
    eater: ledgerPartyRefOut,
    timesEaten: z
      .number()
      .int()
      .nonnegative()
      .describe("Logged or assumed-eaten entries in the window"),
    timesPlanned: z.number().int().nonnegative(),
    firstEatenOn: plainDate.nullable(),
    lastEatenOn: plainDate.nullable(),
    typicalAmount: mealFoodAmount
      .nullable()
      .describe("Amount this person most often eats; ties go to the latest"),
    perWeek: z
      .number()
      .nonnegative()
      .describe("Eaten entries per week across the window"),
    mealTypes: z.array(diaryMealTypeCount),
    entries: z.array(diaryHistoryEntry).describe("Newest first"),
    truncated: z.boolean(),
  })
  .meta({ id: "DiaryPersonHistory" });
export type DiaryPersonHistory = z.infer<typeof diaryPersonHistory>;

const diaryRecipeUsageRole = z
  .enum(["primary", "option"])
  .meta({ id: "DiaryRecipeUsageRole" });

/** A staple can appear in thousands of imported recipes; reads list the first of them. */
export const diaryRecipeUsageLimit = 100;
const diaryRecipeUsageCount = z
  .number()
  .int()
  .nonnegative()
  .describe("All live recipes that use it, even when the list is cut short");

const diaryRecipeUsage = z
  .object({
    recipeId: recipeShortcode,
    name: z.string(),
    sectionName: z.string().nullable(),
    role: diaryRecipeUsageRole.describe(
      "`option` when the recipe only lists it as an alternative",
    ),
    quantityText: z.string().nullable(),
  })
  .meta({ id: "DiaryRecipeUsage" });
export type DiaryRecipeUsage = z.infer<typeof diaryRecipeUsage>;

export const diaryFoodHistoryOut = z
  .object({
    subject: diaryHistorySubject,
    name: z.string(),
    windowFrom: plainDate,
    windowTo: plainDate,
    people: z.array(diaryPersonHistory),
    usedInRecipes: z
      .array(diaryRecipeUsage)
      .max(diaryRecipeUsageLimit)
      .describe(
        "Live recipe lines that use this food, by recipe name; a product counts through its linked ingredient",
      ),
    usedInRecipeCount: diaryRecipeUsageCount,
  })
  .meta({ id: "DiaryFoodHistoryOut" });

// ---------------------------------------------------------------------------
// diary.foodEditImpact
// ---------------------------------------------------------------------------

export const diaryFoodEditImpactInput = z
  .object({
    subject: diaryHistorySubject,
    proposedKcalPer100g: z.number().nonnegative().nullable().optional(),
    proposedKcalPerServing: z.number().nonnegative().nullable().optional(),
    proposedKcalPerServingUpper: z.number().nonnegative().optional(),
  })
  .refine(
    ({ proposedKcalPerServing: lower, proposedKcalPerServingUpper: upper }) =>
      upper == null || (lower != null && upper >= lower),
    {
      path: ["proposedKcalPerServingUpper"],
      error: "Upper calories per serving must be at least the lower estimate",
    },
  )
  .meta({ id: "DiaryFoodEditImpactInput" });

const diaryEditImpactMember = z
  .object({
    eater: ledgerPartyRefOut,
    servings: z
      .number()
      .int()
      .positive()
      .describe("Eaten entries logged directly"),
    firstDate: plainDate,
    lastDate: plainDate,
  })
  .meta({ id: "DiaryEditImpactMember" });

const diaryKcalDelta = z
  .object({
    currentKcalPerUnit: z
      .number()
      .nonnegative()
      .nullable()
      .describe("Null when current calories are unknown or incomplete"),
    proposedKcalPerUnit: z.number().nonnegative(),
    currentKcalPerUnitUpper: z.number().nonnegative().optional(),
    proposedKcalPerUnitUpper: z.number().nonnegative().optional(),
    deltaKcalPerUnit: z.number().nullable(),
    deltaKcalPerUnitUpper: z.number().optional(),
    unitLabel: z.enum(["100 g", "serving"]),
  })
  .meta({ id: "DiaryKcalDelta" });

/**
 * What changing a food's nutrition would restate. Past diary days recompute
 * from current nutrition, while accepted coaching targets stay as accepted.
 */
export const diaryFoodEditImpactOut = z
  .object({
    subject: diaryHistorySubject,
    totalDirectServings: z
      .number()
      .int()
      .nonnegative()
      .describe("Eaten entries logged directly, for everyone in the household"),
    affectedMembers: z
      .array(diaryEditImpactMember)
      .describe("Only people whose diary the caller may read"),
    dateSpan: z
      .object({ firstDate: plainDate, lastDate: plainDate })
      .nullable(),
    usedInRecipes: z
      .array(
        diaryRecipeUsage
          .pick({ recipeId: true, name: true, role: true })
          .meta({ id: "DiaryEditImpactRecipe" }),
      )
      .max(diaryRecipeUsageLimit),
    usedInRecipeCount: diaryRecipeUsageCount,
    estimatedKcalDelta: diaryKcalDelta
      .nullable()
      .describe("Null when no calories were proposed"),
    coachingTargetsPreserved: z.literal(true),
  })
  .meta({ id: "DiaryFoodEditImpactOut" });

/** The food logger's repeat list shows this many days before the logged day. */
export const RECENT_FOOD_WINDOW_DAYS = 21;
