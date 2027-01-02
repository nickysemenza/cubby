import { z } from "zod";

import { plainDate } from "./base-entity";
import { dateTime } from "./codec";
import { ledgerPartyShortcode, sha256HexSchema } from "./identifiers";

/**
 * Adaptive nutrition coaching, per-member goals, day completeness reviews,
 * weekly check-in proposals/decisions, and historical nutrition/benchmark
 * batch operations.
 *
 * Public schemas use natural keys (`memberId` shortcode + date/source/key)
 * rather than raw UUIDs so MCP and Swift clients stay idempotent and clean.
 */

export const COACHING_ALGORITHM_VERSION = "cubby-adaptive-v3" as const;

export const COACHING_DISCLAIMER =
  "Informational nutrition and energy-balance estimate based on logged intake and trend weight; not medical advice or diagnosis." as const;

/** Lower bound safety floor for daily calorie targets (NIDDK/AND clinical baseline). */
export const COACHING_MIN_CALORIE_FLOOR_KCAL = 1200;
export const COACHING_MAX_CALORIE_CEILING_KCAL = 6000;
export const COACHING_MAX_LOSS_RATE_PCT = 1.5;
export const COACHING_MAX_GAIN_RATE_PCT = 1.0;

/** Days of intake and weigh-ins that decide whether evidence is sufficient. */
export const COACHING_COVERAGE_WINDOW_DAYS = 14;
export const COACHING_MIN_HISTORY_DAYS = 7;
export const COACHING_MIN_VALID_INTAKE_DAYS = 8;
export const COACHING_MIN_WEIGH_INS = 3;
export const COACHING_MAX_PARTIAL_OR_UNCERTAIN_DAYS = 3;

export const coachingGoalKindSchema = z.enum(["lose", "maintain", "gain"]);
export type CoachingGoalKind = z.infer<typeof coachingGoalKindSchema>;

export const GOAL_KIND_LABELS: Record<CoachingGoalKind, string> = {
  lose: "Lose weight",
  maintain: "Maintain weight",
  gain: "Gain weight",
};

export const coachingModeSchema = z.enum(["adaptive", "manual"]);
export type CoachingMode = z.infer<typeof coachingModeSchema>;

export const COACHING_MODE_LABELS: Record<CoachingMode, string> = {
  adaptive: "Adaptive",
  manual: "Manual",
};

export const proteinTargetModeSchema = z.enum(["g_per_kg", "fixed_grams"]);
export type ProteinTargetMode = z.infer<typeof proteinTargetModeSchema>;

export const PROTEIN_MODE_LABELS: Record<ProteinTargetMode, string> = {
  g_per_kg: "g/kg body weight",
  fixed_grams: "Fixed grams/day",
};

const dayOfWeekSchema = z.enum([
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
]);
export type DayOfWeek = z.infer<typeof dayOfWeekSchema>;

export const DAY_OF_WEEK_ORDER: readonly DayOfWeek[] = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
];

export const DAY_OF_WEEK_LABELS: Record<DayOfWeek, string> = {
  sun: "Sun",
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
};

export const DAY_OF_WEEK_FULL_LABELS: Record<DayOfWeek, string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

/**
 * Member-editable day completeness states.
 * Missing or untracked days are never equated with zero; only explicit
 * `fasting` records an intentional 0 kcal day.
 */
export const dayCompletenessReviewSchema = z.enum([
  "complete",
  "partial",
  "fasting",
  "untracked",
]);
export type DayCompletenessReview = z.infer<typeof dayCompletenessReviewSchema>;

export const REVIEW_CHOICE_LABELS: Record<DayCompletenessReview, string> = {
  complete: "Complete",
  partial: "Partial",
  fasting: "Fasting (0 kcal)",
  untracked: "Untracked",
};

export const REVIEW_CHOICE_HINTS: Record<DayCompletenessReview, string> = {
  complete: "Logged all food eaten that day",
  partial: "Some food wasn’t logged — exclude from energy balance",
  fasting: "Intentional 0 kcal day",
  untracked: "Not logged — treated as missing, never zero",
};

/** Effective day completeness including system-inferred `uncertain`. */
export const dayCompletenessKindSchema = z.enum([
  "complete",
  "partial",
  "uncertain",
  "fasting",
  "untracked",
]);
export type DayCompletenessKind = z.infer<typeof dayCompletenessKindSchema>;

export const COMPLETENESS_LABELS: Record<DayCompletenessKind, string> = {
  complete: "Complete",
  partial: "Partial",
  uncertain: "Uncertain",
  fasting: "Fasting (0 kcal)",
  untracked: "Untracked",
};

export const completenessSourceSchema = z.enum([
  "inferred",
  "member_review",
  "historical_import",
]);
export type CompletenessSource = z.infer<typeof completenessSourceSchema>;

const dayReviewReasonSchema = z
  .enum([
    "unusually_low_intake",
    "single_entry_low_intake",
    "incomplete_food_nutrition",
    "missing_kcal_data",
    "no_eaten_foods_with_plans_or_skips",
    "missing_usual_meal",
  ])
  .meta({ id: "DayReviewReason" });
export type DayReviewReason = z.infer<typeof dayReviewReasonSchema>;

export const DAY_REVIEW_REASON_LABELS: Record<DayReviewReason, string> = {
  unusually_low_intake: "Well below usual intake",
  single_entry_low_intake: "Single low-calorie item",
  incomplete_food_nutrition: "Some items missing calories",
  missing_kcal_data: "Logged items missing calories",
  no_eaten_foods_with_plans_or_skips: "Only planned or skipped items",
  missing_usual_meal: "A usual meal is missing",
};

export const intakeEvidenceSourceSchema = z.enum([
  "cubby_diary",
  "historical_import",
  "fasting",
]);
export type IntakeEvidenceSource = z.infer<typeof intakeEvidenceSourceSchema>;

export const INTAKE_SOURCE_LABELS: Record<IntakeEvidenceSource, string> = {
  cubby_diary: "Cubby diary",
  historical_import: "Historical import",
  fasting: "Intentional fasting",
};

export const weightEvidenceSourceSchema = z.enum([
  "health_archive",
  "historical_import",
]);
export type WeightEvidenceSource = z.infer<typeof weightEvidenceSourceSchema>;

export const WEIGHT_SOURCE_LABELS: Record<WeightEvidenceSource, string> = {
  health_archive: "Apple Health",
  historical_import: "Historical import",
};

export const coachingHoldReasonSchema = z.enum([
  "insufficient_history",
  "sparse_intake",
  "sparse_weight",
  "excessive_partial_days",
  "manual_mode",
]);
export type CoachingHoldReason = z.infer<typeof coachingHoldReasonSchema>;

export const HOLD_REASON_LABELS: Record<CoachingHoldReason, string> = {
  insufficient_history: "Building baseline",
  sparse_intake: "Not enough logged days",
  sparse_weight: "Not enough weigh-ins",
  excessive_partial_days: "Partial days need review",
  manual_mode: "Manual targets active",
};

export const coachingConfidenceSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
]);
export type CoachingConfidence = z.infer<typeof coachingConfidenceSchema>;

export const CONFIDENCE_LABELS: Record<CoachingConfidence, string> = {
  high: "High model confidence",
  medium: "Moderate model confidence",
  low: "Early estimate",
  none: "No estimate yet",
};

export const CONFIDENCE_DETAILS: Record<CoachingConfidence, string> = {
  high: "Steady recent intake and weigh-ins.",
  medium:
    "Good recent coverage; the model narrows its uncertainty estimate with more data.",
  low: "Building baseline with a wide heuristic uncertainty band.",
  none: "Needs paired intake and weigh-ins to estimate.",
};

export const checkInDecisionStatusSchema = z.enum([
  "proposed",
  "accepted",
  "edited",
  "skipped",
  "held",
]);
export type CheckInDecisionStatus = z.infer<typeof checkInDecisionStatusSchema>;

export const CHECK_IN_STATUS_LABELS: Record<CheckInDecisionStatus, string> = {
  proposed: "Pending",
  accepted: "Accepted",
  edited: "Edited",
  skipped: "Skipped",
  held: "Held",
};

const checkInRecommendationSchema = z.enum([
  "adjust",
  "maintain",
  "hold",
  "manual",
]);
export type CheckInRecommendation = z.infer<typeof checkInRecommendationSchema>;

export const CHECK_IN_RECOMMENDATION_LABELS: Record<
  CheckInRecommendation,
  string
> = {
  adjust: "Adjust target",
  maintain: "Keep target",
  hold: "Hold target",
  manual: "Manual target",
};

const safetyAdjustmentCodeSchema = z.enum([
  "rate_capped",
  "weekly_step_clamped",
  "calorie_floor_applied",
  "calorie_ceiling_applied",
  "macro_floor_adjusted",
  "day_distribution_floor_clamped",
]);
export type SafetyAdjustmentCode = z.infer<typeof safetyAdjustmentCodeSchema>;

export const SAFETY_ADJUSTMENT_LABELS: Record<SafetyAdjustmentCode, string> = {
  rate_capped: "Weekly pace capped",
  weekly_step_clamped: "Weekly step bounded",
  calorie_floor_applied: "Calorie floor applied",
  calorie_ceiling_applied: "Calorie ceiling applied",
  macro_floor_adjusted: "Essential macro floor adjusted",
  day_distribution_floor_clamped: "Low-day floor clamped",
};

/** Per-day calorie & macro allocation across weekdays and weekends. */
const dayCalorieDistributionSchema = z
  .object({
    mode: z.enum(["even", "weekday_weekend", "custom"]).default("even"),
    /**
     * Percent shift applied to weekend days when `mode === "weekday_weekend"`,
     * e.g. `+15` means weekend days are 15% higher than the weekly average and
     * weekdays drop proportionally so the 7-day average is preserved.
     */
    weekendShiftPct: z.number().min(-20).max(30).optional(),
    /** Which weekdays count as weekend days in `weekday_weekend` mode. */
    weekendDays: z.array(dayOfWeekSchema).min(1).max(4).optional(),
    /** Relative day weights when `mode === "custom"` (normalized across 7 days). */
    dayWeights: z
      .object({
        sun: z.number().positive().max(3),
        mon: z.number().positive().max(3),
        tue: z.number().positive().max(3),
        wed: z.number().positive().max(3),
        thu: z.number().positive().max(3),
        fri: z.number().positive().max(3),
        sat: z.number().positive().max(3),
      })
      .optional(),
  })
  .refine(
    (value) => value.mode !== "custom" || value.dayWeights !== undefined,
    "dayWeights are required when mode is custom",
  )
  .meta({ id: "DayCalorieDistribution" });
export type DayCalorieDistribution = z.infer<
  typeof dayCalorieDistributionSchema
>;

const intakePrecedenceItemSchema = z.enum(["cubby_diary", "historical_import"]);

const weightPrecedenceItemSchema = z.enum([
  "health_archive",
  "historical_import",
]);

/**
 * Per-member source precedence rules.
 * Before a member's `cutoverDate`, `beforeCutoverIntake` chooses the winning
 * intake source; on/after `cutoverDate` (or with no cutoverDate), `intake`
 * chooses it. Sources are never summed on the same day.
 */
const coachingSourcePrecedenceSchema = z
  .object({
    intake: z
      .array(intakePrecedenceItemSchema)
      .min(1)
      .max(2)
      .default(["cubby_diary", "historical_import"]),
    beforeCutoverIntake: z
      .array(intakePrecedenceItemSchema)
      .min(1)
      .max(2)
      .default(["historical_import", "cubby_diary"]),
    weight: z
      .array(weightPrecedenceItemSchema)
      .min(1)
      .max(2)
      .default(["health_archive", "historical_import"]),
  })
  .meta({ id: "CoachingSourcePrecedence" });
export type CoachingSourcePrecedence = z.infer<
  typeof coachingSourcePrecedenceSchema
>;

const dailyMacroTargetSchema = z
  .object({
    kcal: z.number().int().nonnegative(),
    proteinG: z.number().int().nonnegative(),
    carbsG: z.number().int().nonnegative(),
    fatG: z.number().int().nonnegative(),
  })
  .meta({ id: "DailyMacroTarget" });
export type DailyMacroTarget = z.infer<typeof dailyMacroTargetSchema>;

const weeklyMacroTargetsSchema = z
  .object({
    average: dailyMacroTargetSchema,
    byDay: z.object({
      sun: dailyMacroTargetSchema,
      mon: dailyMacroTargetSchema,
      tue: dailyMacroTargetSchema,
      wed: dailyMacroTargetSchema,
      thu: dailyMacroTargetSchema,
      fri: dailyMacroTargetSchema,
      sat: dailyMacroTargetSchema,
    }),
  })
  .meta({ id: "WeeklyMacroTargets" });
export type WeeklyMacroTargets = z.infer<typeof weeklyMacroTargetsSchema>;

/** One transparent line item explaining a check-in proposal or hold. */
const coachingExplanationStepSchema = z
  .object({
    key: z.string().min(1).max(64),
    title: z.string().min(1).max(120),
    detail: z.string().min(1).max(500),
    value: z.number().nullable().optional(),
    unit: z.string().max(32).nullable().optional(),
  })
  .meta({ id: "CoachingExplanationStep" });
export type CoachingExplanationStep = z.infer<
  typeof coachingExplanationStepSchema
>;

const coachingUncertainDaySchema = z
  .object({
    date: plainDate,
    completeness: dayCompletenessKindSchema,
    reason: dayReviewReasonSchema.nullable(),
    loggedKcal: z.number().nonnegative().nullable(),
    eatenFoodCount: z.number().int().nonnegative(),
    plannedFoodCount: z.number().int().nonnegative(),
    skippedFoodCount: z.number().int().nonnegative(),
    hasEstimates: z.boolean(),
  })
  .meta({ id: "CoachingUncertainDay" });
export type CoachingUncertainDay = z.infer<typeof coachingUncertainDaySchema>;

/** Frozen snapshot of a check-in proposal, preserved alongside member decision. */
const checkInProposalSnapshotSchema = z
  .object({
    algorithmVersion: z.string().min(1).max(64),
    checkInDate: plainDate,
    windowFrom: plainDate,
    windowTo: plainDate,
    recommendation: checkInRecommendationSchema,
    isHeld: z.boolean(),
    holdReason: coachingHoldReasonSchema.nullable(),
    confidence: coachingConfidenceSchema,
    previousTargetKcal: z.number().int().positive().nullable(),
    proposedTargetKcal: z.number().int().positive().nullable(),
    deltaKcal: z.number().int().nullable(),
    proposedMacroTargets: weeklyMacroTargetsSchema.nullable(),
    trendWeightKg: z.number().positive().nullable(),
    trendWeightStartKg: z.number().positive().nullable(),
    weightVelocityKgPerWeek: z.number().nullable(),
    expenditureKcal: z.number().positive().nullable(),
    expenditureUncertaintyKcal: z.number().nonnegative().nullable(),
    validIntakeDays14: z.number().int().nonnegative(),
    fastingDays14: z.number().int().nonnegative(),
    partialOrUncertainDays14: z.number().int().nonnegative(),
    weighInDays14: z.number().int().nonnegative(),
    safetyAdjustments: z.array(safetyAdjustmentCodeSchema),
    uncertainDays: z.array(coachingUncertainDaySchema),
    explanationSteps: z.array(coachingExplanationStepSchema),
    disclaimer: z.string(),
  })
  .meta({ id: "CheckInProposalSnapshot" });
export type CheckInProposalSnapshot = z.infer<
  typeof checkInProposalSnapshotSchema
>;

// ---------------------------------------------------------------------------
// Historical nutrition / measurements / targets / benchmarks (MCP batch API)
// ---------------------------------------------------------------------------

/**
 * Reserved prefixes for Apple Health / HealthKit dietary mirrors that must
 * never be ingested as duplicate historical intake.
 */
const EXCLUDED_DIETARY_MIRROR_SOURCE_PREFIXES = [
  "apple_health",
  "apple-health",
  "healthkit",
  "health_mirror",
  "health-mirror",
  "health_dietary",
  "health-dietary",
] as const;

function isExcludedDietaryMirrorSource(source: string): boolean {
  const normalized = source.trim().toLowerCase();
  return EXCLUDED_DIETARY_MIRROR_SOURCE_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      normalized.startsWith(`${prefix}_`) ||
      normalized.startsWith(`${prefix}-`),
  );
}

const coachingHistorySourceSlugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(
    /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/u,
    "source must be a lowercase slug (letters, digits, underscores, hyphens)",
  )
  .describe(
    'Provenance source slug, e.g. "prior_tracker_quick", "prior_tracker_granular", or "manual_history".',
  );

export const coachingHistoryRecordKindSchema = z.enum([
  "daily_intake",
  "food_entry",
  "body_measurement",
  "target_snapshot",
  "trend_benchmark",
  "expenditure_benchmark",
]);
export type CoachingHistoryRecordKind = z.infer<
  typeof coachingHistoryRecordKindSchema
>;

const nonNegativeFinite = z.number().finite().nonnegative();
const positiveFinite = z.number().finite().positive();

const historicalDailyIntakePayloadSchema = z.object({
  kind: z.literal("daily_intake"),
  kcal: nonNegativeFinite.max(25_000).nullable(),
  proteinG: nonNegativeFinite.max(1000).nullable().optional(),
  carbsG: nonNegativeFinite.max(2500).nullable().optional(),
  fatG: nonNegativeFinite.max(1000).nullable().optional(),
  fiberG: nonNegativeFinite.max(300).nullable().optional(),
  completeness: dayCompletenessReviewSchema.default("complete"),
  mealCount: z.number().int().nonnegative().max(50).nullable().optional(),
  isEstimate: z.boolean().default(false),
});

const historicalFoodEntryPayloadSchema = z.object({
  kind: z.literal("food_entry"),
  name: z.string().trim().min(1).max(240),
  mealLabel: z.string().trim().min(1).max(80).nullable().optional(),
  loggedTime: z
    .string()
    .regex(/^\d{2}:\d{2}(?::\d{2})?$/u, "expected HH:MM or HH:MM:SS")
    .nullable()
    .optional(),
  grams: positiveFinite.max(20_000).nullable().optional(),
  servingText: z.string().trim().min(1).max(120).nullable().optional(),
  kcal: nonNegativeFinite.max(15_000),
  proteinG: nonNegativeFinite.max(600).nullable().optional(),
  carbsG: nonNegativeFinite.max(1500).nullable().optional(),
  fatG: nonNegativeFinite.max(600).nullable().optional(),
  fiberG: nonNegativeFinite.max(200).nullable().optional(),
  isEstimate: z.boolean().default(false),
});

const historicalBodyMeasurementPayloadSchema = z.object({
  kind: z.literal("body_measurement"),
  weightKg: positiveFinite.min(20).max(350).nullable().optional(),
  bodyFatPct: z.number().finite().min(2).max(75).nullable().optional(),
  waistCm: positiveFinite.min(30).max(250).nullable().optional(),
  hipCm: positiveFinite.min(30).max(250).nullable().optional(),
  chestCm: positiveFinite.min(30).max(250).nullable().optional(),
  neckCm: positiveFinite.min(15).max(100).nullable().optional(),
  measuredTime: z
    .string()
    .regex(/^\d{2}:\d{2}(?::\d{2})?$/u, "expected HH:MM or HH:MM:SS")
    .nullable()
    .optional(),
});

const historicalTargetSnapshotPayloadSchema = z.object({
  kind: z.literal("target_snapshot"),
  kcal: positiveFinite.min(500).max(10_000),
  proteinG: nonNegativeFinite.max(600).nullable().optional(),
  carbsG: nonNegativeFinite.max(1500).nullable().optional(),
  fatG: nonNegativeFinite.max(600).nullable().optional(),
  goalKind: coachingGoalKindSchema.nullable().optional(),
});

const historicalTrendBenchmarkPayloadSchema = z.object({
  kind: z.literal("trend_benchmark"),
  trendWeightKg: positiveFinite.min(20).max(350),
  note: z.string().trim().max(240).nullable().optional(),
});

const historicalExpenditureBenchmarkPayloadSchema = z.object({
  kind: z.literal("expenditure_benchmark"),
  expenditureKcal: positiveFinite.min(600).max(10_000),
  note: z.string().trim().max(240).nullable().optional(),
});

const coachingHistoryPayloadSchema = z
  .discriminatedUnion("kind", [
    historicalDailyIntakePayloadSchema,
    historicalFoodEntryPayloadSchema,
    historicalBodyMeasurementPayloadSchema,
    historicalTargetSnapshotPayloadSchema,
    historicalTrendBenchmarkPayloadSchema,
    historicalExpenditureBenchmarkPayloadSchema,
  ])
  .meta({ id: "CoachingHistoryPayload" });
export type CoachingHistoryPayload = z.infer<
  typeof coachingHistoryPayloadSchema
>;

const coachingHistoryRecordInputSchema = z
  .object({
    date: plainDate,
    externalKey: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .describe(
        "Stable natural key within (member, recordKind, source) for idempotent replay, correction, and deletion.",
      ),
    sourcePrecedenceRank: z.number().int().min(1).max(1000).optional(),
    provenanceNote: z.string().trim().max(240).nullable().optional(),
    payload: coachingHistoryPayloadSchema,
  })
  .meta({ id: "CoachingHistoryRecordInput" });

const coachingHistoryRecordOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    recordKind: coachingHistoryRecordKindSchema,
    date: plainDate,
    source: coachingHistorySourceSlugSchema,
    externalKey: z.string(),
    sourcePrecedenceRank: z.number().int(),
    revision: z.number().int().positive(),
    provenanceNote: z.string().nullable(),
    payload: coachingHistoryPayloadSchema,
    deletedAt: dateTime.nullable(),
    tombstoneReason: z.string().nullable(),
    updatedAt: dateTime,
  })
  .meta({ id: "CoachingHistoryRecordOut" });
export type CoachingHistoryRecordOut = z.infer<
  typeof coachingHistoryRecordOutSchema
>;

const coachingHistoryBatchCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative(),
    skippedTombstoned: z.number().int().nonnegative(),
  })
  .meta({ id: "CoachingHistoryBatchCounts" });
export type CoachingHistoryBatchCounts = z.infer<
  typeof coachingHistoryBatchCountsSchema
>;

export const coachingHistoryBatchReceiptOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    batchKey: z.string(),
    source: coachingHistorySourceSlugSchema,
    dryRun: z.boolean(),
    replayed: z.boolean(),
    counts: coachingHistoryBatchCountsSchema,
    affectedFrom: plainDate.nullable(),
    affectedTo: plainDate.nullable(),
    recomputedDays: z.number().int().nonnegative(),
  })
  .meta({ id: "CoachingHistoryBatchReceiptOut" });
export type CoachingHistoryBatchReceiptOut = z.infer<
  typeof coachingHistoryBatchReceiptOutSchema
>;

// ---------------------------------------------------------------------------
// Outputs & Inputs for Coaching Endpoints
// ---------------------------------------------------------------------------

const coachingProgramOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    effectiveFrom: plainDate,
    effectiveTo: plainDate.nullable(),
    goalKind: coachingGoalKindSchema,
    targetWeightKg: z.number().positive().nullable(),
    weeklyRatePct: z.number().nonnegative(),
    initialExpenditureKcal: z.number().positive().nullable(),
    calorieFloorKcal: z.number().int().min(COACHING_MIN_CALORIE_FLOOR_KCAL),
    proteinTargetMode: proteinTargetModeSchema,
    proteinTargetValue: z.number().positive(),
    fatSharePct: z.number().min(20).max(60),
    dayDistribution: dayCalorieDistributionSchema,
    checkInWeekday: z.number().int().min(0).max(6),
    coachingMode: coachingModeSchema,
    cutoverDate: plainDate.nullable(),
    sourcePrecedence: coachingSourcePrecedenceSchema,
    activeTargetKcal: z.number().int().positive().nullable(),
    activeMacroTargets: weeklyMacroTargetsSchema.nullable(),
    notes: z.string().nullable(),
    updatedAt: dateTime,
  })
  .meta({ id: "CoachingProgramOut" });
export type CoachingProgramOut = z.infer<typeof coachingProgramOutSchema>;

/** Separate imported benchmarks returned alongside (never mixed into) computed states. */
const coachingDayBenchmarksOutSchema = z
  .object({
    trendWeightKg: z.number().positive().nullable(),
    trendSource: z.string().nullable(),
    expenditureKcal: z.number().positive().nullable(),
    expenditureSource: z.string().nullable(),
    historicalTargetKcal: z.number().positive().nullable(),
    historicalTargetSource: z.string().nullable(),
  })
  .meta({ id: "CoachingDayBenchmarksOut" });
export type CoachingDayBenchmarksOut = z.infer<
  typeof coachingDayBenchmarksOutSchema
>;

/**
 * Where the current expenditure estimate comes from.
 * - `none`: no estimate yet.
 * - `initial_baseline`: a starting guess no adaptive update has touched.
 * - `active`: the latest closed day updated the estimate.
 * - `held`: an adapted estimate carried while evidence is insufficient.
 */
const coachingExpenditureStatusSchema = z
  .enum(["none", "initial_baseline", "active", "held"])
  .meta({ id: "CoachingExpenditureStatus" });
export type CoachingExpenditureStatus = z.infer<
  typeof coachingExpenditureStatusSchema
>;

export const EXPENDITURE_STATUS_LABELS: Record<
  CoachingExpenditureStatus,
  string
> = {
  none: "Waiting for intake and weigh-ins",
  initial_baseline: "Initial baseline",
  active: "Adaptive expenditure",
  held: "Held (paused)",
};

/** Arithmetic behind one adaptive expenditure update. */
const coachingUpdateBreakdownSchema = z
  .object({
    date: plainDate,
    /** Days between the two trend weights; storage is averaged over these. */
    windowDays: z.number().int().positive(),
    validIntakeDays: z.number().int().nonnegative(),
    weighInDays: z.number().int().nonnegative(),
    meanValidIntakeKcal: z.number(),
    trendWeightStartKg: z.number().positive(),
    trendWeightEndKg: z.number().positive(),
    trendWeightDeltaKg: z.number(),
    /** Positive when storing energy, negative when drawing on tissue. */
    impliedDailyStorageKcal: z.number(),
    /** `meanValidIntakeKcal - impliedDailyStorageKcal`. */
    observedTdeeKcal: z.number(),
    previousExpenditureKcal: z.number(),
    nextExpenditureKcal: z.number(),
    appliedDeltaKcal: z.number(),
    kalmanGain: z.number(),
    /** The observation was far from the estimate, so its pull was damped. */
    innovationClipped: z.boolean(),
  })
  .meta({ id: "CoachingUpdateBreakdown" });
export type CoachingUpdateBreakdown = z.infer<
  typeof coachingUpdateBreakdownSchema
>;

/**
 * Evidence coverage for the latest closed day, with the limits that decide
 * whether the estimate updates. Independent of the requested chart range.
 */
const coachingCoverageSummarySchema = z
  .object({
    asOfClosedDate: plainDate.nullable(),
    windowDays: z.number().int().positive(),
    historyAgeDays: z.number().int().nonnegative(),
    validIntakeDays: z.number().int().nonnegative(),
    minValidIntakeDays: z.number().int().nonnegative(),
    fastingDays: z.number().int().nonnegative(),
    partialOrUncertainDays: z.number().int().nonnegative(),
    /** Most partial or uncertain days allowed before updates pause. */
    maxPartialOrUncertainDays: z.number().int().nonnegative(),
    weighInDays: z.number().int().nonnegative(),
    minWeighInDays: z.number().int().nonnegative(),
    earlyHalfWeighIns: z.number().int().nonnegative(),
    recentHalfWeighIns: z.number().int().nonnegative(),
    daysSinceValidIntake: z.number().int().nonnegative().nullable(),
    maxDaysSinceValidIntake: z.number().int().positive(),
    daysSinceWeighIn: z.number().int().nonnegative().nullable(),
    maxDaysSinceWeighIn: z.number().int().positive(),
  })
  .meta({ id: "CoachingCoverageSummary" });
export type CoachingCoverageSummary = z.infer<
  typeof coachingCoverageSummarySchema
>;

/**
 * One condition for adaptive updates to resume. `required` is a minimum,
 * except for the recency and `partial_days` codes, where it is a maximum.
 */
const coachingResumeCriterionSchema = z
  .object({
    code: z.enum([
      "history_days",
      "valid_intake_days",
      "intake_recency",
      "partial_days",
      "weigh_in_count",
      "weigh_in_recency",
      "weigh_in_distribution",
      "manual_mode",
    ]),
    satisfied: z.boolean(),
    label: z.string(),
    current: z.number().int().nonnegative(),
    required: z.number().int().nonnegative(),
    actionHint: z.string(),
  })
  .meta({ id: "CoachingResumeCriterion" });
export type CoachingResumeCriterion = z.infer<
  typeof coachingResumeCriterionSchema
>;

/** Goal-pace projection, never an observation; kept out of `series`. */
const coachingProjectedPointSchema = z
  .object({
    date: plainDate,
    projectedWeightKg: z.number().positive(),
  })
  .meta({ id: "CoachingProjectedPoint" });
export type CoachingProjectedPoint = z.infer<
  typeof coachingProjectedPointSchema
>;

const coachingDailyStateOutSchema = z
  .object({
    date: plainDate,
    algorithmVersion: z.string(),
    scaleWeightKg: z.number().positive().nullable(),
    weightSource: weightEvidenceSourceSchema.nullable(),
    trendWeightKg: z.number().positive().nullable(),
    weightVelocityKgPerWeek: z.number().nullable(),
    intakeKcal: z.number().nonnegative().nullable(),
    intakeProteinG: z.number().nonnegative().nullable(),
    intakeCarbsG: z.number().nonnegative().nullable(),
    intakeFatG: z.number().nonnegative().nullable(),
    intakeFiberG: z.number().nonnegative().nullable(),
    intakeSource: intakeEvidenceSourceSchema.nullable(),
    dayCompleteness: dayCompletenessKindSchema,
    completenessSource: completenessSourceSchema,
    hasEstimates: z.boolean(),
    expenditureKcal: z.number().positive().nullable(),
    expenditureUncertaintyKcal: z.number().nonnegative().nullable(),
    isHeld: z.boolean(),
    holdReason: coachingHoldReasonSchema.nullable(),
    confidence: coachingConfidenceSchema,
    /** Derived on replay; not stored with the daily state. */
    expenditureStatus: coachingExpenditureStatusSchema,
    updateBreakdown: coachingUpdateBreakdownSchema.nullable().optional(),
    benchmarks: coachingDayBenchmarksOutSchema.nullable(),
  })
  .meta({ id: "CoachingDailyStateOut" });
export type CoachingDailyStateOut = z.infer<typeof coachingDailyStateOutSchema>;

const coachingDayReviewOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    date: plainDate,
    completeness: dayCompletenessReviewSchema,
    note: z.string().nullable(),
    reviewedAt: dateTime,
  })
  .meta({ id: "CoachingDayReviewOut" });
export type CoachingDayReviewOut = z.infer<typeof coachingDayReviewOutSchema>;

const coachingDayStatusOutSchema = z
  .object({
    date: plainDate,
    effectiveCompleteness: dayCompletenessKindSchema,
    completenessSource: completenessSourceSchema,
    intakeKcal: z.number().nonnegative().nullable(),
    intakeSource: intakeEvidenceSourceSchema.nullable(),
    hasEstimates: z.boolean(),
    needsReview: z.boolean(),
    reviewReason: dayReviewReasonSchema.nullable(),
    review: coachingDayReviewOutSchema.nullable(),
  })
  .meta({ id: "CoachingDayStatusOut" });

export const coachingCheckInOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    checkInDate: plainDate,
    windowFrom: plainDate,
    windowTo: plainDate,
    algorithmVersion: z.string(),
    status: checkInDecisionStatusSchema,
    proposal: checkInProposalSnapshotSchema,
    acceptedTargetKcal: z.number().int().positive().nullable(),
    acceptedMacroTargets: weeklyMacroTargetsSchema.nullable(),
    editedReason: z.string().nullable(),
    decidedAt: dateTime.nullable(),
  })
  .meta({ id: "CoachingCheckInOut" });
export type CoachingCheckInOut = z.infer<typeof coachingCheckInOutSchema>;

const coachingPresentationTone = z.enum(["positive", "warning", "neutral"]);

const coachingCheckInPresentation = z
  .object({
    recommendationLabel: z.string(),
    recommendationTone: coachingPresentationTone,
    statusLabel: z.string().nullable(),
    statusTone: coachingPresentationTone.nullable(),
    safetyAdjustmentLabels: z.array(z.string()),
    holdReasonLabel: z.string().nullable(),
    holdBadgeLabel: z.string().nullable(),
    confidenceLabel: z.string(),
    confidenceDetail: z.string(),
    confidenceTone: coachingPresentationTone,
    previousTargetLabel: z.string(),
    proposedTargetLabel: z.string(),
    deltaLabel: z.string(),
    trendWeightLabel: z.string(),
    velocityLabel: z.string(),
    expenditureLabel: z.string(),
    windowRangeLabel: z.string(),
  })
  .meta({ id: "CoachingCheckInPresentation" });
export type CoachingCheckInPresentation = z.infer<
  typeof coachingCheckInPresentation
>;

const coachingOverviewPresentation = z
  .object({
    weightUnitLabel: z.string(),
    hasImportedHistoryContext: z.boolean(),
    expenditureCaption: z.string(),
    modelMarginLabel: z.string().nullable(),
    modelMarginNote: z.string(),
    pointIntakeNote: z.string(),
    updateExplanation: z.string().nullable(),
    holdReasonLabel: z.string().nullable(),
    holdBadgeLabel: z.string().nullable(),
    confidenceLabel: z.string().nullable(),
    confidenceDetail: z.string().nullable(),
    confidenceTone: coachingPresentationTone.nullable(),
    program: z
      .object({
        goalLabel: z.string(),
        coachingModeLabel: z.string(),
        proteinTargetSummary: z.string(),
        distributionSummary: z.string(),
        checkInWeekdayName: z.string(),
        targetWeightLabel: z.string(),
        weeklyRateLabel: z.string(),
        activeTargetLabel: z.string(),
      })
      .nullable(),
    todayTarget: z
      .object({
        kcalLabel: z.string(),
        proteinLabel: z.string(),
        carbsLabel: z.string(),
        fatLabel: z.string(),
      })
      .nullable(),
    latestState: z
      .object({
        scaleWeightLabel: z.string(),
        trendWeightLabel: z.string(),
        velocityLabel: z.string(),
        expenditureLabel: z.string(),
        intakeKcalLabel: z.string(),
        completenessLabel: z.string(),
        completenessTone: coachingPresentationTone,
        completenessSourceLabel: z.string(),
        intakeSourceLabel: z.string(),
        weightSourceLabel: z.string(),
      })
      .nullable(),
    resumeCriteriaCounts: z.record(z.string(), z.string()),
    uncertainDays: z.array(
      z.object({
        date: plainDate,
        completenessLabel: z.string(),
        completenessTone: coachingPresentationTone,
        reviewReasonLabel: z.string().nullable(),
        loggedKcalLabel: z.string(),
      }),
    ),
    pendingCheckIn: coachingCheckInPresentation.nullable(),
    recentCheckIns: z.array(
      coachingCheckInPresentation.extend({
        checkInDate: plainDate,
      }),
    ),
  })
  .meta({ id: "CoachingOverviewPresentation" });
export type CoachingOverviewPresentation = z.infer<
  typeof coachingOverviewPresentation
>;

export const coachingCheckInPreviewOutSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    checkInDate: plainDate,
    previewFingerprint: sha256HexSchema.optional(),
    existingDecision: coachingCheckInOutSchema.nullable(),
    liveProposal: checkInProposalSnapshotSchema,
    /**
     * True when historical corrections after a prior decision changed the live
     * estimate; accepted targets remain preserved unless the owner explicitly decides again.
     */
    recomputedDiffersFromDecision: z.boolean(),
    /** Server-formatted check-in labels, tones, and delta strings. */
    presentation: coachingCheckInPresentation.optional(),
  })
  .meta({ id: "CoachingCheckInPreviewOut" });
export type CoachingCheckInPreviewOut = z.infer<
  typeof coachingCheckInPreviewOutSchema
>;

const coachingHistorySummaryOutSchema = z
  .object({
    hasHistoricalData: z.boolean(),
    earliestDate: plainDate.nullable(),
    latestDate: plainDate.nullable(),
    dailyIntakeCount: z.number().int().nonnegative(),
    foodEntryCount: z.number().int().nonnegative(),
    bodyMeasurementCount: z.number().int().nonnegative(),
    targetSnapshotCount: z.number().int().nonnegative(),
    trendBenchmarkCount: z.number().int().nonnegative(),
    expenditureBenchmarkCount: z.number().int().nonnegative(),
  })
  .meta({ id: "CoachingHistorySummaryOut" });
export type CoachingHistorySummaryOut = z.infer<
  typeof coachingHistorySummaryOutSchema
>;

/** One imported benchmark against Cubby's own figure over the days that have both. */
const coachingReplayMetricSchema = z
  .object({
    pairedDays: z.number().int().positive(),
    latestDate: plainDate,
    latestComputed: z.number(),
    latestImported: z.number(),
    meanDelta: z.number().describe("Computed minus imported"),
    meanAbsoluteDelta: z.number().nonnegative(),
    latestSource: z.string().nullable(),
  })
  .meta({ id: "CoachingReplayMetric" });
export type CoachingReplayMetric = z.infer<typeof coachingReplayMetricSchema>;

const coachingReplaySummarySchema = z
  .object({
    trendWeightKg: coachingReplayMetricSchema.nullable(),
    expenditureKcal: coachingReplayMetricSchema.nullable(),
    targetDays: z.number().int().nonnegative(),
    latestTargetKcal: z.number().nullable(),
    latestTargetSource: z.string().nullable(),
    sources: z.array(z.string()),
  })
  .meta({ id: "CoachingReplaySummary" });
export type CoachingReplaySummary = z.infer<typeof coachingReplaySummarySchema>;

const coachingReadinessItemSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    detail: z.string(),
    /** `optional` items never hold a member back and are left out of the counts. */
    status: z
      .enum(["ready", "attention", "optional"])
      .meta({ id: "CoachingReadinessStatus" }),
  })
  .meta({ id: "CoachingReadinessItem" });
export type CoachingReadinessItem = z.infer<typeof coachingReadinessItemSchema>;

/** Whether this member's own data can carry the switch to Cubby coaching. */
const coachingReadinessSchema = z
  .object({
    overall: z
      .enum(["ready", "in_progress", "setup_needed"])
      .meta({ id: "CoachingReadinessOverall" }),
    readyRequiredCount: z.number().int().nonnegative(),
    totalRequiredCount: z.number().int().nonnegative(),
    items: z.array(coachingReadinessItemSchema),
  })
  .meta({ id: "CoachingReadiness" });
export type CoachingReadiness = z.infer<typeof coachingReadinessSchema>;

export const coachingOverviewOutSchema = z
  .object({
    member: z.object({
      id: ledgerPartyShortcode,
      name: z.string(),
      isOwner: z.boolean(),
    }),
    asOfDate: plainDate,
    algorithmVersion: z.string(),
    /** The trend includes retained values from linked food sources awaiting refresh. */
    nutritionStale: z.boolean().optional(),
    program: coachingProgramOutSchema.nullable(),
    todayTarget: dailyMacroTargetSchema.nullable(),
    latestState: coachingDailyStateOutSchema.nullable(),
    series: z.array(coachingDailyStateOutSchema),
    expenditureStatus: coachingExpenditureStatusSchema,
    /** Latest adaptive update, even when it predates the requested range. */
    lastExpenditureUpdateDate: plainDate.nullable(),
    latestUpdateBreakdown: coachingUpdateBreakdownSchema.nullable(),
    coverageSummary: coachingCoverageSummarySchema,
    /** Unmet criteria first; empty while adaptive coaching is running. */
    resumeCriteria: z.array(coachingResumeCriterionSchema),
    projectedWeightPoints: z.array(coachingProjectedPointSchema),
    pendingCheckIn: checkInProposalSnapshotSchema.nullable(),
    recentCheckIns: z.array(coachingCheckInOutSchema),
    uncertainDays: z.array(coachingUncertainDaySchema),
    historySummary: coachingHistorySummaryOutSchema,
    /** Covers the returned `series`. */
    replaySummary: coachingReplaySummarySchema.optional(),
    readiness: coachingReadinessSchema.optional(),
    /** Server-formatted coaching copy, labels, tones, and explanation prose. */
    presentation: coachingOverviewPresentation.optional(),
    disclaimer: z.string(),
  })
  .meta({ id: "CoachingOverviewOut" });
export type CoachingOverviewOut = z.infer<typeof coachingOverviewOutSchema>;

// ---------------------------------------------------------------------------
// Operation Inputs
// ---------------------------------------------------------------------------

export const getCoachingOverviewInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  asOfDate: plainDate.optional(),
  rangeDays: z.number().int().min(7).max(3650).default(30),
});
export type GetCoachingOverviewInput = z.infer<
  typeof getCoachingOverviewInputSchema
>;

export const getCoachingProgramInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  includeHistory: z.boolean().default(false),
});
export type GetCoachingProgramInput = z.infer<
  typeof getCoachingProgramInputSchema
>;

export const getCoachingProgramOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  active: coachingProgramOutSchema.nullable(),
  history: z.array(coachingProgramOutSchema),
});
export type GetCoachingProgramOut = z.infer<typeof getCoachingProgramOutSchema>;

export const saveCoachingProgramInputSchema = z
  .object({
    memberId: ledgerPartyShortcode.optional(),
    effectiveFrom: plainDate.optional(),
    goalKind: coachingGoalKindSchema,
    targetWeightKg: positiveFinite.min(25).max(300).nullable().optional(),
    weeklyRatePct: z.number().finite().min(0).max(COACHING_MAX_LOSS_RATE_PCT),
    initialExpenditureKcal: positiveFinite
      .min(900)
      .max(6500)
      .nullable()
      .optional(),
    calorieFloorKcal: z
      .number()
      .int()
      .min(COACHING_MIN_CALORIE_FLOOR_KCAL)
      .max(4000)
      .default(COACHING_MIN_CALORIE_FLOOR_KCAL),
    proteinTargetMode: proteinTargetModeSchema.default("g_per_kg"),
    proteinTargetValue: positiveFinite,
    fatSharePct: z.number().finite().min(20).max(60).default(28),
    dayDistribution: dayCalorieDistributionSchema.default({ mode: "even" }),
    checkInWeekday: z.number().int().min(0).max(6).default(1),
    coachingMode: coachingModeSchema.default("adaptive"),
    cutoverDate: plainDate.nullable().optional(),
    sourcePrecedence: coachingSourcePrecedenceSchema.optional(),
    manualTargetKcal: z
      .number()
      .int()
      .min(COACHING_MIN_CALORIE_FLOOR_KCAL)
      .max(COACHING_MAX_CALORIE_CEILING_KCAL)
      .nullable()
      .optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.goalKind === "maintain" && value.weeklyRatePct !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["weeklyRatePct"],
        message: "weeklyRatePct must be 0 when goalKind is maintain",
      });
    }
    if (value.goalKind === "lose" && value.weeklyRatePct <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["weeklyRatePct"],
        message: "weeklyRatePct must be > 0 when goalKind is lose",
      });
    }
    if (
      value.goalKind === "gain" &&
      (value.weeklyRatePct <= 0 ||
        value.weeklyRatePct > COACHING_MAX_GAIN_RATE_PCT)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["weeklyRatePct"],
        message: `weeklyRatePct must be > 0 and <= ${COACHING_MAX_GAIN_RATE_PCT} when goalKind is gain`,
      });
    }
    if (
      value.proteinTargetMode === "g_per_kg" &&
      (value.proteinTargetValue < 0.8 || value.proteinTargetValue > 3.2)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["proteinTargetValue"],
        message:
          "proteinTargetValue in g_per_kg mode must be between 0.8 and 3.2",
      });
    }
    if (
      value.proteinTargetMode === "fixed_grams" &&
      (value.proteinTargetValue < 40 || value.proteinTargetValue > 400)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["proteinTargetValue"],
        message:
          "proteinTargetValue in fixed_grams mode must be between 40 and 400",
      });
    }
    if (
      value.manualTargetKcal != null &&
      value.manualTargetKcal < value.calorieFloorKcal
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manualTargetKcal"],
        message: "manualTargetKcal cannot be below calorieFloorKcal",
      });
    }
  });
export type SaveCoachingProgramInput = z.infer<
  typeof saveCoachingProgramInputSchema
>;

export const saveCoachingProgramOutSchema = z.object({
  program: coachingProgramOutSchema,
  recomputedDays: z.number().int().nonnegative(),
});
export type SaveCoachingProgramOut = z.infer<
  typeof saveCoachingProgramOutSchema
>;

export const listCoachingDayReviewsInputSchema = z
  .object({
    memberId: ledgerPartyShortcode.optional(),
    from: plainDate,
    to: plainDate,
  })
  .refine((v) => v.from <= v.to, "from must be on or before to");
export type ListCoachingDayReviewsInput = z.infer<
  typeof listCoachingDayReviewsInputSchema
>;

export const listCoachingDayReviewsOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  from: plainDate,
  to: plainDate,
  days: z.array(coachingDayStatusOutSchema),
});
export type ListCoachingDayReviewsOut = z.infer<
  typeof listCoachingDayReviewsOutSchema
>;

export const saveCoachingDayReviewInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  date: plainDate,
  completeness: dayCompletenessReviewSchema,
  note: z.string().trim().max(500).nullable().optional(),
});
export type SaveCoachingDayReviewInput = z.infer<
  typeof saveCoachingDayReviewInputSchema
>;

export const saveCoachingDayReviewOutSchema = z.object({
  review: coachingDayReviewOutSchema,
  recomputedDays: z.number().int().nonnegative(),
});
export type SaveCoachingDayReviewOut = z.infer<
  typeof saveCoachingDayReviewOutSchema
>;

export const clearCoachingDayReviewInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  date: plainDate,
});
export type ClearCoachingDayReviewInput = z.infer<
  typeof clearCoachingDayReviewInputSchema
>;

export const clearCoachingDayReviewOutSchema = z.object({
  cleared: z.boolean(),
  date: plainDate,
  recomputedDays: z.number().int().nonnegative(),
});
export type ClearCoachingDayReviewOut = z.infer<
  typeof clearCoachingDayReviewOutSchema
>;

export const previewCoachingCheckInInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  checkInDate: plainDate.optional(),
});
export type PreviewCoachingCheckInInput = z.infer<
  typeof previewCoachingCheckInInputSchema
>;

export const decideCoachingCheckInInputSchema = z
  .object({
    memberId: ledgerPartyShortcode.optional(),
    checkInDate: plainDate,
    expectedPreviewFingerprint: sha256HexSchema.optional(),
    decision: z.enum(["accept", "edit", "skip"]),
    editedTargetKcal: z
      .number()
      .int()
      .min(COACHING_MIN_CALORIE_FLOOR_KCAL)
      .max(COACHING_MAX_CALORIE_CEILING_KCAL)
      .optional(),
    editedProteinG: z.number().int().min(40).max(400).optional(),
    editedFatSharePct: z.number().finite().min(20).max(60).optional(),
    editedDayDistribution: dayCalorieDistributionSchema.optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .refine(
    (value) =>
      value.decision !== "edit" || value.editedTargetKcal !== undefined,
    "editedTargetKcal is required when decision is edit",
  );
export type DecideCoachingCheckInInput = z.infer<
  typeof decideCoachingCheckInInputSchema
>;

export const listCoachingCheckInsInputSchema = z.object({
  memberId: ledgerPartyShortcode.optional(),
  limit: z.number().int().min(1).max(104).default(24),
});
export type ListCoachingCheckInsInput = z.infer<
  typeof listCoachingCheckInsInputSchema
>;

export const listCoachingCheckInsOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  items: z.array(coachingCheckInOutSchema),
});
export type ListCoachingCheckInsOut = z.infer<
  typeof listCoachingCheckInsOutSchema
>;

export const recomputeCoachingInputSchema = z
  .object({
    memberId: ledgerPartyShortcode.optional(),
    from: plainDate.optional(),
    to: plainDate.optional(),
  })
  .refine(
    (v) => v.from == null || v.to == null || v.from <= v.to,
    "from must be on or before to",
  );
export type RecomputeCoachingInput = z.infer<
  typeof recomputeCoachingInputSchema
>;

export const recomputeCoachingOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  algorithmVersion: z.string(),
  from: plainDate,
  to: plainDate,
  recomputedDays: z.number().int().nonnegative(),
});
export type RecomputeCoachingOut = z.infer<typeof recomputeCoachingOutSchema>;

// ---------------------------------------------------------------------------
// MCP Capability Inputs & Outputs
// ---------------------------------------------------------------------------

export const readCoachingSummaryInputSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    from: plainDate.optional(),
    to: plainDate.optional(),
    includeBenchmarks: z.boolean().default(true),
  })
  .refine(
    (v) => v.from == null || v.to == null || v.from <= v.to,
    "from must be on or before to",
  );
export type ReadCoachingSummaryInput = z.infer<
  typeof readCoachingSummaryInputSchema
>;

export const readCoachingSummaryOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  algorithmVersion: z.string(),
  from: plainDate,
  to: plainDate,
  program: coachingProgramOutSchema.nullable(),
  latestState: coachingDailyStateOutSchema.nullable(),
  dailyStates: z.array(coachingDailyStateOutSchema),
  expenditureStatus: coachingExpenditureStatusSchema,
  lastExpenditureUpdateDate: plainDate.nullable(),
  resumeCriteria: z.array(coachingResumeCriterionSchema),
  recentCheckIns: z.array(coachingCheckInOutSchema),
  historySummary: coachingHistorySummaryOutSchema,
  disclaimer: z.string(),
});
export type ReadCoachingSummaryOut = z.infer<
  typeof readCoachingSummaryOutSchema
>;

export const readCoachingHistoryInputSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    recordKinds: z.array(coachingHistoryRecordKindSchema).min(1).optional(),
    source: coachingHistorySourceSlugSchema.optional(),
    from: plainDate.optional(),
    to: plainDate.optional(),
    includeDeleted: z.boolean().default(false),
    limit: z.number().int().min(1).max(500).default(100),
    cursor: z.string().trim().min(1).max(512).optional(),
  })
  .refine(
    (v) => v.from == null || v.to == null || v.from <= v.to,
    "from must be on or before to",
  );
export type ReadCoachingHistoryInput = z.infer<
  typeof readCoachingHistoryInputSchema
>;

export const readCoachingHistoryOutSchema = z.object({
  memberId: ledgerPartyShortcode,
  items: z.array(coachingHistoryRecordOutSchema),
  nextCursor: z.string().nullable(),
});
export type ReadCoachingHistoryOut = z.infer<
  typeof readCoachingHistoryOutSchema
>;

export const upsertCoachingHistoryBatchInputSchema = z
  .object({
    memberId: ledgerPartyShortcode,
    batchKey: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe(
        "Caller-supplied idempotency key for this batch. Replaying the exact same batchKey and payload returns the stored summary without duplicate writes.",
      ),
    source: coachingHistorySourceSlugSchema,
    sourcePrecedenceRank: z.number().int().min(1).max(1000).default(100),
    dryRun: z.boolean().default(false),
    allowRestore: z
      .boolean()
      .default(false)
      .describe(
        "When false (default), previously tombstoned record identities are skipped so stale resends cannot resurrect deletions.",
      ),
    recompute: z.boolean().default(true),
    records: z.array(coachingHistoryRecordInputSchema).min(1).max(500),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < value.records.length; i++) {
      const record = value.records[i]!;
      if (
        (record.payload.kind === "daily_intake" ||
          record.payload.kind === "food_entry") &&
        isExcludedDietaryMirrorSource(value.source)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["source"],
          message:
            "Health dietary mirror sources are excluded from historical intake to prevent duplicate counting.",
        });
        return;
      }
      const key = `${record.payload.kind}:${record.externalKey}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["records", i, "externalKey"],
          message: `Duplicate record identity within batch: ${key}`,
        });
      }
      seen.add(key);
    }
  });
export type UpsertCoachingHistoryBatchInput = z.infer<
  typeof upsertCoachingHistoryBatchInputSchema
>;

export const deleteCoachingHistoryBatchInputSchema = z.object({
  memberId: ledgerPartyShortcode,
  batchKey: z.string().trim().min(1).max(128),
  source: coachingHistorySourceSlugSchema,
  reason: z.string().trim().min(1).max(200),
  dryRun: z.boolean().default(false),
  recompute: z.boolean().default(true),
  targets: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("keys"),
      keys: z
        .array(
          z.object({
            recordKind: coachingHistoryRecordKindSchema,
            externalKey: z.string().trim().min(1).max(160),
          }),
        )
        .min(1)
        .max(500),
    }),
    z
      .object({
        mode: z.literal("date_range"),
        recordKinds: z.array(coachingHistoryRecordKindSchema).min(1),
        from: plainDate,
        to: plainDate,
      })
      .refine((v) => v.from <= v.to, "from must be on or before to"),
  ]),
});
export type DeleteCoachingHistoryBatchInput = z.infer<
  typeof deleteCoachingHistoryBatchInputSchema
>;
