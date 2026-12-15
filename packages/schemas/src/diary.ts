/**
 * Per-person food diary reads and moves layered over Meals.
 *
 * A diary day is one member's view of household Meals: direct food entries
 * (`MealFoodEntry`) and recipe portions (`MealRecipePortion`) addressed to that
 * person. Nothing here is stored separately; every read derives from those two
 * tables plus the meal's `date` and `mealType`.
 */
import { z } from "zod";

import { plainDate, uniqueBy } from "./base-entity";
import { dateTime } from "./codec";
import { dayCompletenessReviewSchema } from "./coaching";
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
import { saveMealRecipePreparationInput } from "./meal";
import { mealTypeSchema } from "./meal-classification";
import { mealFoodNutrients } from "./meal-fields";
import {
  mealFoodAmount,
  mealIntakeIntent,
  mealIntakeSource,
  mealIntakeState,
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
    /** Actual plus planned; excludes skipped. */
    projectedNutrition: diaryMacros,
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
  })
  .meta({ id: "DiaryWeekOut" });
export type DiaryWeekOut = z.infer<typeof diaryWeekOut>;

// ---------------------------------------------------------------------------
// diary.move
// ---------------------------------------------------------------------------

const diaryEntryRef = z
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
const diaryFoodDraft = z
  .discriminatedUnion("sourceKind", [
    z.object({
      sourceKind: z.literal("product"),
      ledgerPartyId: ledgerPartyShortcode,
      productId: productShortcode,
      amount: mealFoodAmount,
      isEstimate: z.boolean(),
    }),
    z.object({
      sourceKind: z.literal("ingredient"),
      ledgerPartyId: ledgerPartyShortcode,
      ingredientId: ingredientShortcode,
      amount: mealFoodAmount,
      isEstimate: z.boolean(),
    }),
    z.object({
      sourceKind: z.literal("manual"),
      ledgerPartyId: ledgerPartyShortcode,
      name: z.string().trim().min(1).max(200),
      nutrients: mealFoodNutrients,
      amount: mealFoodAmount.nullable(),
      isEstimate: z.boolean(),
    }),
  ])
  .meta({ id: "DiaryFoodDraft" });
export type DiaryFoodDraft = z.infer<typeof diaryFoodDraft>;

export const diaryLogInput = diaryMoveInput
  .omit({ entry: true })
  .extend({
    entries: z.array(diaryFoodDraft).min(1).max(64),
    intakeIntent: mealIntakeIntent.optional(),
  })
  .meta({ id: "DiaryLogInput" });

export type DiaryLogInput = z.infer<typeof diaryLogInput>;
export const diaryLogOut = z
  .object({ mealId: mealShortcode, saved: z.number().int() })
  .meta({ id: "DiaryLogOut" });

export const diarySavePreparationInput = saveMealRecipePreparationInput
  .omit({ changes: true })
  .extend({
    date: plainDate,
    mealType: mealTypeSchema,
    portions: z
      .array(
        z.object({
          ledgerPartyId: ledgerPartyShortcode,
          amount: mealFoodAmount,
          intakeIntent: mealIntakeIntent.optional(),
          confirmed: z.boolean().optional(),
        }),
      )
      .refine(
        ...uniqueBy<{ ledgerPartyId: string }>(
          (portion) => portion.ledgerPartyId,
          "portions must not repeat a ledger party",
        ),
      ),
  })
  .meta({ id: "DiarySavePreparationInput" });
export type DiarySavePreparationInput = z.infer<
  typeof diarySavePreparationInput
>;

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
      .describe("Most common amount this person logs"),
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

export const diarySuggestionsOut = z
  .object({
    ledgerPartyId: ledgerPartyShortcode,
    mealType: mealTypeSchema,
    date: plainDate,
    windowFrom: plainDate,
    windowTo: plainDate,
    foods: z.array(diaryFoodSuggestion),
    combinations: z.array(diaryCombinationSuggestion),
  })
  .meta({ id: "DiarySuggestionsOut" });
export type DiarySuggestionsOut = z.infer<typeof diarySuggestionsOut>;

// ---------------------------------------------------------------------------
// diary.foodHistory
// ---------------------------------------------------------------------------

const diaryHistorySubject = z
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
    .default(180)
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
      .describe(
        "Most common eaten amount (median value within the commonest unit)",
      ),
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

export const diaryFoodHistoryOut = z
  .object({
    subject: diaryHistorySubject,
    name: z.string(),
    windowFrom: plainDate,
    windowTo: plainDate,
    people: z.array(diaryPersonHistory),
  })
  .meta({ id: "DiaryFoodHistoryOut" });
