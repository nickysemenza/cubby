import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  COACHING_MAX_CALORIE_CEILING_KCAL,
  COACHING_MAX_GAIN_RATE_PCT,
  COACHING_MAX_LOSS_RATE_PCT,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  DAY_OF_WEEK_ORDER,
  type CheckInProposalSnapshot,
  type CheckInRecommendation,
  type CoachingConfidence,
  type CoachingCoverageSummary,
  type CoachingDayBenchmarksOut,
  type CoachingExpenditureStatus,
  type CoachingExplanationStep,
  type CoachingGoalKind,
  type CoachingHistoryPayload,
  type CoachingHoldReason,
  type CoachingMode,
  type CoachingProjectedPoint,
  type CoachingResumeCriterion,
  type CoachingSourcePrecedence,
  type CoachingUncertainDay,
  type CoachingUpdateBreakdown,
  type CompletenessSource,
  type DailyMacroTarget,
  type DayCalorieDistribution,
  type DayCompletenessKind,
  type DayCompletenessReview,
  type DayOfWeek,
  type DayReviewReason,
  type IntakeEvidenceSource,
  type ProteinTargetMode,
  type SafetyAdjustmentCode,
  type WeeklyMacroTargets,
  type WeightEvidenceSource,
} from "@cubby/schemas/coaching";

import { kgToLb } from "~/lib/body-weight";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";

/**
 * Transparent, independently developed adaptive energy-balance algorithm.
 *
 * Scientific & safety grounding:
 * - Uses 7,700 kcal/kg (~3,500 kcal/lb) as a documented working mixed-tissue
 *   energy density approximation while explicitly acknowledging Hall (2008) /
 *   NIDDK findings that true tissue energy density varies with body
 *   composition (~1,800 kcal/kg lean vs ~9,400 kcal/kg adipose) and short-term
 *   glycogen/water shifts (~2.7 g water/g glycogen).
 * - Weight trend uses a strictly causal Huber-damped EWMA (tau = 7 d) so
 *   single-day water/sodium spikes do not distort trend weight or expenditure.
 * - Adaptive expenditure updates causally via a damped Kalman-like energy
 *   balance filter over a rolling 14-day window, with explicit uncertainty and
 *   gap-hold guards under sparse or partial logging.
 * - Only closed days (before today) move expenditure. Today shows its weigh-in
 *   and food at once but carries the last closed day's expenditure state.
 * - Wearable active calories are never added to expenditure (avoids double
 *   counting energy already reflected in intake + weight change).
 * - Safety boundaries enforce >= 1,200 kcal/day floor (NIDDK/AND baseline),
 *   bounded weekly calorie step changes, protein targets, and >= 20% / 30 g
 *   essential fat floors.
 */
const KCAL_PER_KG_WEIGHT_CHANGE = 7700;

const TREND_TAU_DAYS = 7;
const MAX_GAP_ALPHA = 0.55;
const HUBER_SLOPE = 0.35;
const HUBER_CAP_MULTIPLIER = 2.5;

/**
 * Days between the two trend weights whose difference implies stored energy.
 *
 * Energy balance divides a weight change by this span, so scale noise in the
 * observation shrinks as it grows, while the estimate lags real changes by
 * about half of it. In synthetic replays (40 seeds, 7 scenarios) 21 and 28
 * days cut steady-state noise by 6-10 kcal but raised onboarding error by
 * 26-40 kcal and error after a +350 kcal expenditure step by 12-25 kcal.
 */
const TREND_CHANGE_WINDOW_DAYS = 14;
/** Days of intake and weigh-ins that decide whether evidence is sufficient. */
const COVERAGE_WINDOW_DAYS = 14;
/** Days of trend weight fitted for the displayed weekly pace. */
const VELOCITY_WINDOW_DAYS = 14;
const CLIPPED_INNOVATION_WINDOW_DAYS = 7;
const MAX_CLIPPED_INNOVATIONS_FOR_HIGH = 2;
const PROJECTION_DAYS = 14;
const MIN_HISTORY_DAYS = 7;
const MIN_VALID_INTAKE_DAYS_14 = 8;
const MAX_DAYS_SINCE_VALID_INTAKE = 4;
const MIN_WEIGH_INS_14 = 3;
const MAX_DAYS_SINCE_WEIGH_IN = 7;
const MAX_PARTIAL_OR_UNCERTAIN_DAYS_14 = 3;

const MIN_EXPENDITURE_KCAL = 900;
const MAX_EXPENDITURE_KCAL = 6500;
const INITIAL_PRIOR_KCAL_PER_KG = 31;
const DEFAULT_PRIOR_UNCERTAINTY_KCAL = 350;
const PROCESS_NOISE_STD_KCAL = 28;
const MIN_KALMAN_GAIN = 0.04;
const MAX_KALMAN_GAIN = 0.16;
const INNOVATION_HUBER_THRESHOLD_KCAL = 300;

const MAX_WEEKLY_STEP_KCAL = 250;
const MAX_WEEKLY_STEP_FRACTION = 0.15;
const MIN_FAT_GRAMS = 30;
const MIN_FAT_CALORIE_SHARE = 0.2;

export const DEFAULT_SOURCE_PRECEDENCE: CoachingSourcePrecedence = {
  intake: ["cubby_diary", "historical_import"],
  beforeCutoverIntake: ["historical_import", "cubby_diary"],
  weight: ["health_archive", "historical_import"],
};

export interface CoachingProgramConfig {
  effectiveFrom: string;
  effectiveTo: string | null;
  goalKind: CoachingGoalKind;
  targetWeightKg: number | null;
  weeklyRatePct: number;
  initialExpenditureKcal: number | null;
  calorieFloorKcal: number;
  proteinTargetMode: ProteinTargetMode;
  proteinTargetValue: number;
  fatSharePct: number;
  dayDistribution: DayCalorieDistribution;
  checkInWeekday: number;
  coachingMode: CoachingMode;
  cutoverDate: string | null;
  sourcePrecedence: CoachingSourcePrecedence;
  activeTargetKcal: number | null;
}

/** Main eating occasions used to judge whether a logged day looks whole. */
export type CoachingMealSlot = "breakfast" | "lunch" | "dinner";

const MEAL_SLOTS_BY_MEAL_TYPE: Readonly<
  Record<string, readonly CoachingMealSlot[]>
> = {
  breakfast: ["breakfast"],
  brunch: ["breakfast", "lunch"],
  lunch: ["lunch"],
  dinner: ["dinner"],
};

/** Map Diary meal types to the main slots they cover; snacks cover none. */
export function mealSlotsForMealType(
  mealType: string | null | undefined,
): readonly CoachingMealSlot[] {
  return (mealType && MEAL_SLOTS_BY_MEAL_TYPE[mealType]) || [];
}

export interface DiaryDayInput {
  date: string;
  /** Eaten kcal if complete or partial; null if unavailable/pending/empty. */
  kcal: number | null;
  kcalStatus: "complete" | "partial" | "unavailable" | "pending" | "empty";
  proteinG: number | null;
  carbsG: number | null;
  fatG: number | null;
  fiberG: number | null;
  eatenFoodCount: number;
  plannedFoodCount: number;
  skippedFoodCount: number;
  hasEstimates: boolean;
  /** Main meal slots with at least one eaten food; omitted when unknown. */
  mealSlots?: readonly CoachingMealSlot[];
}

export interface HistoricalRecordInput {
  recordKind: CoachingHistoryPayload["kind"];
  date: string;
  source: string;
  externalKey: string;
  sourcePrecedenceRank: number;
  payload: CoachingHistoryPayload;
}

interface DayReviewInput {
  date: string;
  completeness: DayCompletenessReview;
  note: string | null;
}

export interface ComputedDayState {
  date: string;
  algorithmVersion: string;
  scaleWeightKg: number | null;
  weightSource: WeightEvidenceSource | null;
  trendWeightKg: number | null;
  weightVelocityKgPerWeek: number | null;
  intakeKcal: number | null;
  intakeProteinG: number | null;
  intakeCarbsG: number | null;
  intakeFatG: number | null;
  intakeFiberG: number | null;
  intakeSource: IntakeEvidenceSource | null;
  dayCompleteness: DayCompletenessKind;
  completenessSource: CompletenessSource;
  hasEstimates: boolean;
  needsReview: boolean;
  reviewReason: DayReviewReason | null;
  eatenFoodCount: number;
  plannedFoodCount: number;
  skippedFoodCount: number;
  expenditureKcal: number | null;
  expenditureUncertaintyKcal: number | null;
  isHeld: boolean;
  holdReason: CoachingHoldReason | null;
  confidence: CoachingConfidence;
  expenditureStatus: CoachingExpenditureStatus;
  /** Latest closed day on or before this one whose evidence moved the estimate. */
  lastExpenditureUpdateDate: string | null;
  /** This day's update, or the carried one while the day is open. */
  updateBreakdown: CoachingUpdateBreakdown | null;
  wasInnovationClipped: boolean;
  benchmarks: CoachingDayBenchmarksOut | null;
  inputFingerprint: string;
}

export interface ComputeSeriesParams {
  from: string;
  to: string;
  /** Today in household timezone. Days `< asOfToday` are closed; later days are open. */
  asOfToday: string;
  programs: readonly CoachingProgramConfig[];
  healthWeightsByDate: ReadonlyMap<string, number>;
  diaryByDate: ReadonlyMap<string, DiaryDayInput>;
  historicalRecords: readonly HistoricalRecordInput[];
  dayReviewsByDate: ReadonlyMap<string, DayReviewInput>;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundToNearest5(value: number): number {
  return Math.round(value / 5) * 5;
}

/** Plain calendar date (`YYYY-MM-DD`) to day-of-week index (0 = Sun .. 6 = Sat). */
function plainDateWeekday(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  if (year == null || month == null || day == null) {
    throw new RangeError(`Invalid plain date: ${date}`);
  }
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function plainDateDayOfWeek(date: string): DayOfWeek {
  return DAY_OF_WEEK_ORDER[plainDateWeekday(date)]!;
}

/** Enumerate inclusive plain dates from `from` through `to`. */
export function enumeratePlainDates(from: string, to: string): string[] {
  if (from > to) return [];
  const totalDays = plainDateDaysBetween(from, to);
  const dates: string[] = [];
  for (let offset = 0; offset <= totalDays; offset++) {
    dates.push(shiftPlainDate(from, offset));
  }
  return dates;
}

/**
 * Deterministic non-cryptographic 64-bit hex fingerprint (two independent
 * 32-bit FNV-1a lanes) for causal input tracking. Avoids BigInt so multi-year
 * replays stay cheap.
 */
function fingerprintString(input: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x01000193) ^ (b >>> 13);
  }
  return (
    (a >>> 0).toString(16).padStart(8, "0") +
    (b >>> 0).toString(16).padStart(8, "0")
  );
}

/** Program active on `date`, or null if none covers `date`. */
function selectProgramForDate(
  programs: readonly CoachingProgramConfig[],
  date: string,
): CoachingProgramConfig | null {
  let selected: CoachingProgramConfig | null = null;
  for (const program of programs) {
    if (program.effectiveFrom > date) continue;
    if (program.effectiveTo != null && program.effectiveTo < date) continue;
    if (!selected || program.effectiveFrom > selected.effectiveFrom) {
      selected = program;
    }
  }
  return selected;
}

interface ResolvedHistoricalIntake {
  kcal: number | null;
  proteinG: number | null;
  carbsG: number | null;
  fatG: number | null;
  fiberG: number | null;
  completeness: DayCompletenessReview;
  hasEstimates: boolean;
  source: string;
  mode: "food_entries" | "daily_intake";
  foodCount: number;
}

interface ResolvedHistoricalDay {
  intake: ResolvedHistoricalIntake | null;
  weightKg: number | null;
  benchmarks: CoachingDayBenchmarksOut | null;
}

function compareHistoricalPriority(
  a: HistoricalRecordInput,
  b: HistoricalRecordInput,
): number {
  if (a.sourcePrecedenceRank !== b.sourcePrecedenceRank) {
    return a.sourcePrecedenceRank - b.sourcePrecedenceRank;
  }
  const sourceCmp = a.source.localeCompare(b.source);
  if (sourceCmp !== 0) return sourceCmp;
  return a.externalKey.localeCompare(b.externalKey);
}

function summarizeHistoricalFoodEntries(
  entries: readonly HistoricalRecordInput[],
  source: string,
): ResolvedHistoricalIntake {
  let kcal = 0;
  let proteinSum = 0;
  let hasProtein = false;
  let carbsSum = 0;
  let hasCarbs = false;
  let fatSum = 0;
  let hasFat = false;
  let fiberSum = 0;
  let hasFiber = false;
  let hasEstimates = false;

  for (const entry of entries) {
    if (entry.payload.kind !== "food_entry") continue;
    kcal += entry.payload.kcal;
    if (entry.payload.proteinG != null) {
      proteinSum += entry.payload.proteinG;
      hasProtein = true;
    }
    if (entry.payload.carbsG != null) {
      carbsSum += entry.payload.carbsG;
      hasCarbs = true;
    }
    if (entry.payload.fatG != null) {
      fatSum += entry.payload.fatG;
      hasFat = true;
    }
    if (entry.payload.fiberG != null) {
      fiberSum += entry.payload.fiberG;
      hasFiber = true;
    }
    if (entry.payload.isEstimate) hasEstimates = true;
  }

  return {
    kcal: roundTo(kcal, 1),
    proteinG: hasProtein ? roundTo(proteinSum, 1) : null,
    carbsG: hasCarbs ? roundTo(carbsSum, 1) : null,
    fatG: hasFat ? roundTo(fatSum, 1) : null,
    fiberG: hasFiber ? roundTo(fiberSum, 1) : null,
    completeness: "complete",
    hasEstimates,
    source,
    mode: "food_entries",
    foodCount: entries.length,
  };
}

/**
 * Group historical records by date with strict no-double-counting rules:
 * - `food_entry` detail and `daily_intake` totals are NEVER summed together.
 * - `trend_benchmark`, `expenditure_benchmark`, and `target_snapshot` stay
 *   isolated in `benchmarks` and are never fed into computed values.
 */
function resolveHistoricalByDate(
  records: readonly HistoricalRecordInput[],
): Map<string, ResolvedHistoricalDay> {
  const byDate = new Map<string, HistoricalRecordInput[]>();
  for (const record of records) {
    const list = byDate.get(record.date);
    if (list) list.push(record);
    else byDate.set(record.date, [record]);
  }

  const resolved = new Map<string, ResolvedHistoricalDay>();
  for (const [date, dayRecords] of byDate.entries()) {
    const foodEntries = dayRecords
      .filter((r) => r.payload.kind === "food_entry")
      .sort(compareHistoricalPriority);
    const dailyIntakes = dayRecords
      .filter((r) => r.payload.kind === "daily_intake")
      .sort(compareHistoricalPriority);
    const bodyMeasurements = dayRecords
      .filter(
        (r) =>
          r.payload.kind === "body_measurement" && r.payload.weightKg != null,
      )
      .sort(compareHistoricalPriority);
    const trendBenchmarks = dayRecords
      .filter((r) => r.payload.kind === "trend_benchmark")
      .sort(compareHistoricalPriority);
    const expenditureBenchmarks = dayRecords
      .filter((r) => r.payload.kind === "expenditure_benchmark")
      .sort(compareHistoricalPriority);
    const targetSnapshots = dayRecords
      .filter((r) => r.payload.kind === "target_snapshot")
      .sort(compareHistoricalPriority);

    let intake: ResolvedHistoricalIntake | null = null;
    const bestFood = foodEntries[0];
    const bestDaily = dailyIntakes[0];
    const chooseFoodEntries =
      bestFood != null &&
      (bestDaily == null ||
        bestFood.sourcePrecedenceRank <= bestDaily.sourcePrecedenceRank);

    if (chooseFoodEntries && bestFood) {
      const winningEntries = foodEntries.filter(
        (r) => r.source === bestFood.source,
      );
      const summarized = summarizeHistoricalFoodEntries(
        winningEntries,
        bestFood.source,
      );
      // Only explicit `fasting` records 0 kcal; non-positive sums mean missing.
      intake =
        summarized.kcal != null && summarized.kcal > 0
          ? summarized
          : {
              ...summarized,
              kcal: null,
              completeness: "untracked",
            };
    } else if (bestDaily && bestDaily.payload.kind === "daily_intake") {
      const payload = bestDaily.payload;
      const isFasting = payload.completeness === "fasting";
      const hasPositiveKcal = payload.kcal != null && payload.kcal > 0;
      const effectiveCompleteness: DayCompletenessReview = isFasting
        ? "fasting"
        : !hasPositiveKcal
          ? "untracked"
          : payload.completeness;
      intake = {
        kcal: isFasting ? 0 : hasPositiveKcal ? payload.kcal : null,
        proteinG: payload.proteinG ?? null,
        carbsG: payload.carbsG ?? null,
        fatG: payload.fatG ?? null,
        fiberG: payload.fiberG ?? null,
        completeness: effectiveCompleteness,
        hasEstimates: payload.isEstimate,
        source: bestDaily.source,
        mode: "daily_intake",
        foodCount: payload.mealCount ?? (hasPositiveKcal ? 1 : 0),
      };
    }

    const bestWeight = bodyMeasurements[0];
    const weightKg =
      bestWeight && bestWeight.payload.kind === "body_measurement"
        ? (bestWeight.payload.weightKg ?? null)
        : null;

    const bestTrend = trendBenchmarks[0];
    const bestExp = expenditureBenchmarks[0];
    const bestTarget = targetSnapshots[0];

    const benchmarks: CoachingDayBenchmarksOut | null =
      bestTrend || bestExp || bestTarget
        ? {
            trendWeightKg:
              bestTrend && bestTrend.payload.kind === "trend_benchmark"
                ? bestTrend.payload.trendWeightKg
                : null,
            trendSource: bestTrend?.source ?? null,
            expenditureKcal:
              bestExp && bestExp.payload.kind === "expenditure_benchmark"
                ? bestExp.payload.expenditureKcal
                : null,
            expenditureSource: bestExp?.source ?? null,
            historicalTargetKcal:
              bestTarget && bestTarget.payload.kind === "target_snapshot"
                ? bestTarget.payload.kcal
                : null,
            historicalTargetSource: bestTarget?.source ?? null,
          }
        : null;

    resolved.set(date, { intake, weightKg, benchmarks });
  }

  return resolved;
}

const MEAL_PATTERN_LOOKBACK_DAYS = 28;
const MEAL_PATTERN_MIN_REFERENCE_DAYS = 6;
const MEAL_PATTERN_USUAL_SHARE = 0.8;
const MISSING_USUAL_MEAL_KCAL_SHARE = 0.85;

/** Slots logged on at least 80% of recent reference days (strictly causal). */
function usualMealSlots(
  history: ReadonlyArray<{ idx: number; slots: readonly CoachingMealSlot[] }>,
  idx: number,
): ReadonlySet<CoachingMealSlot> {
  const counts = new Map<CoachingMealSlot, number>();
  let days = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    if (entry.idx < idx - MEAL_PATTERN_LOOKBACK_DAYS) break;
    if (entry.idx >= idx) continue;
    days++;
    for (const slot of entry.slots)
      counts.set(slot, (counts.get(slot) ?? 0) + 1);
  }
  const usual = new Set<CoachingMealSlot>();
  if (days < MEAL_PATTERN_MIN_REFERENCE_DAYS) return usual;
  for (const [slot, count] of counts) {
    if (count / days >= MEAL_PATTERN_USUAL_SHARE) usual.add(slot);
  }
  return usual;
}

/** Remember a whole Diary day's meal slots as a future reference day. */
function recordMealPattern(
  history: Array<{ idx: number; slots: readonly CoachingMealSlot[] }>,
  idx: number,
  diary: DiaryDayInput | null,
  intake: {
    intakeSource: IntakeEvidenceSource | null;
    dayCompleteness: DayCompletenessKind;
  },
): void {
  if (
    !diary?.mealSlots ||
    intake.intakeSource !== "cubby_diary" ||
    intake.dayCompleteness !== "complete"
  ) {
    return;
  }
  history.push({ idx, slots: diary.mealSlots });
  while (
    history.length > 0 &&
    history[0]!.idx < idx - MEAL_PATTERN_LOOKBACK_DAYS
  ) {
    history.shift();
  }
}

function missingUsualSlots(
  diary: DiaryDayInput,
  usualSlots: ReadonlySet<CoachingMealSlot>,
): CoachingMealSlot[] {
  if (!diary.mealSlots || usualSlots.size === 0) return [];
  const present = new Set(diary.mealSlots);
  return [...usualSlots].filter((slot) => !present.has(slot));
}

function inferDiaryCompleteness(
  diary: DiaryDayInput,
  date: string,
  asOfToday: string,
  referenceKcal: number,
  usualSlots: ReadonlySet<CoachingMealSlot> = new Set(),
): {
  intakeKcal: number | null;
  completeness: DayCompletenessKind;
  needsReview: boolean;
  reviewReason: DayReviewReason | null;
} {
  const isPastDay = date < asOfToday;
  const missingSlots = missingUsualSlots(diary, usualSlots);
  const lowThreshold = Math.max(600, 0.45 * referenceKcal);

  if (diary.eatenFoodCount === 0) {
    const hasPlansOrSkips =
      diary.plannedFoodCount > 0 || diary.skippedFoodCount > 0;
    return {
      intakeKcal: null,
      completeness: "untracked",
      needsReview: isPastDay && hasPlansOrSkips,
      reviewReason:
        isPastDay && hasPlansOrSkips
          ? "no_eaten_foods_with_plans_or_skips"
          : null,
    };
  }

  if (
    diary.kcalStatus === "unavailable" ||
    diary.kcalStatus === "pending" ||
    diary.kcalStatus === "empty" ||
    diary.kcal == null
  ) {
    return {
      intakeKcal: null,
      completeness: "partial",
      needsReview: isPastDay,
      reviewReason: isPastDay ? "missing_kcal_data" : null,
    };
  }

  if (diary.kcalStatus === "partial") {
    return {
      intakeKcal: diary.kcal,
      completeness: "partial",
      needsReview: isPastDay,
      reviewReason: isPastDay ? "incomplete_food_nutrition" : null,
    };
  }

  if (!isPastDay) {
    return {
      intakeKcal: diary.kcal,
      completeness: "partial",
      needsReview: false,
      reviewReason: null,
    };
  }
  {
    if (diary.kcal < lowThreshold) {
      return {
        intakeKcal: diary.kcal,
        completeness: "uncertain",
        needsReview: true,
        reviewReason: "unusually_low_intake",
      };
    }
    if (diary.eatenFoodCount === 1 && diary.kcal < 0.65 * referenceKcal) {
      return {
        intakeKcal: diary.kcal,
        completeness: "uncertain",
        needsReview: true,
        reviewReason: "single_entry_low_intake",
      };
    }
    if (
      missingSlots.length > 0 &&
      diary.kcal < MISSING_USUAL_MEAL_KCAL_SHARE * referenceKcal
    ) {
      return {
        intakeKcal: diary.kcal,
        completeness: "uncertain",
        needsReview: true,
        reviewReason: "missing_usual_meal",
      };
    }
  }

  return {
    intakeKcal: diary.kcal,
    completeness: "complete",
    needsReview: false,
    reviewReason: null,
  };
}

/** Huber-damped EWMA trend weight step (strictly causal). */
function updateTrendWeight(
  prevTrend: number | null,
  scaleWeightKg: number | null,
  daysSinceLastWeighIn: number,
): number | null {
  if (scaleWeightKg == null) return prevTrend;
  if (prevTrend == null) return roundTo(scaleWeightKg, 4);

  const dt = Math.max(1, daysSinceLastWeighIn);
  const alpha = Math.min(MAX_GAP_ALPHA, 1 - Math.exp(-dt / TREND_TAU_DAYS));
  const residual = scaleWeightKg - prevTrend;
  const delta = Math.max(0.6, 0.008 * prevTrend);
  const absResidual = Math.abs(residual);

  let effectiveResidual = residual;
  if (absResidual > delta) {
    const huber = delta + HUBER_SLOPE * (absResidual - delta);
    const capped = Math.min(huber, HUBER_CAP_MULTIPLIER * delta);
    effectiveResidual = Math.sign(residual) * capped;
  }

  return roundTo(prevTrend + alpha * effectiveResidual, 4);
}

/**
 * Causal OLS slope of `trendWeightKg` over the trailing window (up to 14 days),
 * returned in kg/week when at least 2 real weigh-ins span >= 5 days.
 */
function computeCausalVelocityKgPerWeek(
  history: readonly ComputedDayState[],
  currentIndex: number,
): number | null {
  const start = Math.max(0, currentIndex - (VELOCITY_WINDOW_DAYS - 1));
  const slice = history.slice(start, currentIndex + 1);
  const weighInIndices: number[] = [];
  const trendPoints: Array<{ x: number; y: number }> = [];

  for (let i = 0; i < slice.length; i++) {
    const day = slice[i]!;
    if (day.scaleWeightKg != null) weighInIndices.push(i);
    if (day.trendWeightKg != null) {
      trendPoints.push({ x: i, y: day.trendWeightKg });
    }
  }

  if (weighInIndices.length < 2) return null;
  const weighSpan =
    weighInIndices[weighInIndices.length - 1]! - weighInIndices[0]!;
  if (weighSpan < 5 || trendPoints.length < 6) return null;

  let sumX = 0;
  let sumY = 0;
  for (const pt of trendPoints) {
    sumX += pt.x;
    sumY += pt.y;
  }
  const n = trendPoints.length;
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let den = 0;
  for (const pt of trendPoints) {
    const dx = pt.x - meanX;
    num += dx * (pt.y - meanY);
    den += dx * dx;
  }
  if (den <= 0) return null;
  return roundTo((num / den) * 7, 4);
}

function selectDayScaleWeight(
  precedence: CoachingSourcePrecedence,
  healthWeight: number | undefined,
  historicalWeight: number | null,
): { scaleWeightKg: number | null; weightSource: WeightEvidenceSource | null } {
  for (const candidate of precedence.weight) {
    if (
      candidate === "health_archive" &&
      healthWeight != null &&
      Number.isFinite(healthWeight) &&
      healthWeight > 0
    ) {
      return {
        scaleWeightKg: roundTo(healthWeight, 3),
        weightSource: "health_archive",
      };
    }
    if (
      candidate === "historical_import" &&
      historicalWeight != null &&
      Number.isFinite(historicalWeight) &&
      historicalWeight > 0
    ) {
      return {
        scaleWeightKg: roundTo(historicalWeight, 3),
        weightSource: "historical_import",
      };
    }
  }
  return { scaleWeightKg: null, weightSource: null };
}

interface SelectedDayIntake {
  intakeKcal: number | null;
  intakeProteinG: number | null;
  intakeCarbsG: number | null;
  intakeFatG: number | null;
  intakeFiberG: number | null;
  intakeSource: IntakeEvidenceSource | null;
  dayCompleteness: DayCompletenessKind;
  completenessSource: CompletenessSource;
  hasEstimates: boolean;
  needsReview: boolean;
  reviewReason: DayReviewReason | null;
}

function selectDayIntake(params: {
  date: string;
  asOfToday: string;
  cutoverDate: string | null;
  precedence: CoachingSourcePrecedence;
  referenceKcal: number;
  diary: DiaryDayInput | null;
  historical: ResolvedHistoricalDay | null;
  review: DayReviewInput | null;
  usualSlots?: ReadonlySet<CoachingMealSlot>;
}): SelectedDayIntake {
  const isBeforeCutover =
    params.cutoverDate != null && params.date < params.cutoverDate;
  const intakeOrder = isBeforeCutover
    ? params.precedence.beforeCutoverIntake
    : params.precedence.intake;

  let chosenDiary = false;
  let result: SelectedDayIntake = {
    intakeKcal: null,
    intakeProteinG: null,
    intakeCarbsG: null,
    intakeFatG: null,
    intakeFiberG: null,
    intakeSource: null,
    dayCompleteness: "untracked",
    completenessSource: "inferred",
    hasEstimates: false,
    needsReview: false,
    reviewReason: null,
  };

  for (const candidate of intakeOrder) {
    if (candidate === "cubby_diary" && params.diary) {
      const hasDiaryActivity =
        params.diary.eatenFoodCount > 0 ||
        params.diary.plannedFoodCount > 0 ||
        params.diary.skippedFoodCount > 0;
      if (hasDiaryActivity) {
        const inferred = inferDiaryCompleteness(
          params.diary,
          params.date,
          params.asOfToday,
          params.referenceKcal,
          params.usualSlots,
        );
        result = {
          intakeKcal: inferred.intakeKcal,
          intakeProteinG: params.diary.proteinG,
          intakeCarbsG: params.diary.carbsG,
          intakeFatG: params.diary.fatG,
          intakeFiberG: params.diary.fiberG,
          intakeSource: params.diary.eatenFoodCount > 0 ? "cubby_diary" : null,
          dayCompleteness: inferred.completeness,
          completenessSource: "inferred",
          hasEstimates: params.diary.hasEstimates,
          needsReview: inferred.needsReview,
          reviewReason: inferred.reviewReason,
        };
        chosenDiary = true;
        break;
      }
    } else if (candidate === "historical_import" && params.historical?.intake) {
      const hist = params.historical.intake;
      result = {
        intakeKcal: hist.kcal,
        intakeProteinG: hist.proteinG,
        intakeCarbsG: hist.carbsG,
        intakeFatG: hist.fatG,
        intakeFiberG: hist.fiberG,
        intakeSource:
          hist.completeness === "fasting"
            ? "fasting"
            : hist.completeness === "untracked"
              ? null
              : "historical_import",
        dayCompleteness: hist.completeness,
        completenessSource: "historical_import",
        hasEstimates: hist.hasEstimates,
        needsReview: false,
        reviewReason: null,
      };
      break;
    }
  }

  if (params.review) {
    result.dayCompleteness = params.review.completeness;
    result.completenessSource = "member_review";
    result.needsReview = false;
    result.reviewReason = null;
    if (params.review.completeness === "fasting") {
      result.intakeKcal = 0;
      result.intakeProteinG = 0;
      result.intakeCarbsG = 0;
      result.intakeFatG = 0;
      result.intakeFiberG = 0;
      result.intakeSource = "fasting";
    } else if (params.review.completeness === "untracked") {
      result.intakeKcal = null;
      result.intakeSource = null;
    } else if (
      params.review.completeness === "complete" &&
      result.intakeKcal == null &&
      chosenDiary &&
      params.diary?.kcal != null
    ) {
      result.intakeKcal = params.diary.kcal;
      result.intakeSource = "cubby_diary";
    }
  }

  return result;
}

function initializeExpenditurePrior(
  prevExpenditureKcal: number | null,
  baselineKcal: number | null,
  program: CoachingProgramConfig | null,
  trendWeightKg: number | null,
): number | null {
  if (prevExpenditureKcal != null) return prevExpenditureKcal;
  if (baselineKcal != null) {
    return clamp(baselineKcal, MIN_EXPENDITURE_KCAL, MAX_EXPENDITURE_KCAL);
  }
  if (trendWeightKg != null) {
    return clamp(
      roundTo(trendWeightKg * INITIAL_PRIOR_KCAL_PER_KG, 1),
      1400,
      3800,
    );
  }
  if (program?.activeTargetKcal != null) {
    return clamp(
      program.activeTargetKcal,
      MIN_EXPENDITURE_KCAL,
      MAX_EXPENDITURE_KCAL,
    );
  }
  return null;
}

function isValidIntakeDay(day: {
  dayCompleteness: DayCompletenessKind;
  intakeKcal: number | null;
}): boolean {
  if (day.dayCompleteness === "fasting") return day.intakeKcal != null;
  return (
    day.dayCompleteness === "complete" &&
    day.intakeKcal != null &&
    day.intakeKcal > 0
  );
}

interface WindowStats {
  fastingCount: number;
  validIntakeCount: number;
  validIntakeSum: number;
  partialOrUncertainCount: number;
  estimateDaysCount: number;
  weighInCount: number;
  earlyHalfWeighIns: number;
  recentHalfWeighIns: number;
}

function summarizeCausalWindow(
  windowSlice: readonly ComputedDayState[],
): WindowStats {
  const splitPoint = Math.floor(windowSlice.length / 2);
  const stats: WindowStats = {
    fastingCount: 0,
    validIntakeCount: 0,
    validIntakeSum: 0,
    partialOrUncertainCount: 0,
    estimateDaysCount: 0,
    weighInCount: 0,
    earlyHalfWeighIns: 0,
    recentHalfWeighIns: 0,
  };
  for (let i = 0; i < windowSlice.length; i++) {
    const day = windowSlice[i]!;
    if (day.dayCompleteness === "fasting") stats.fastingCount++;
    if (isValidIntakeDay(day)) {
      stats.validIntakeCount++;
      stats.validIntakeSum += day.intakeKcal!;
      if (day.hasEstimates) stats.estimateDaysCount++;
    } else if (
      day.dayCompleteness === "partial" ||
      day.dayCompleteness === "uncertain"
    ) {
      stats.partialOrUncertainCount++;
    }
    if (day.scaleWeightKg != null) {
      stats.weighInCount++;
      if (i < splitPoint) stats.earlyHalfWeighIns++;
      else stats.recentHalfWeighIns++;
    }
  }
  return stats;
}

/** Day indices of the evidence seen so far, by position in the replay. */
interface EvidenceIndices {
  firstEvidence: number | null;
  firstWeighIn: number | null;
  lastWeighIn: number | null;
  lastValidIntake: number | null;
}

/** Coverage as of the closed day at `idx`; `-1` when no day has closed. */
function measureCoverage(
  states: readonly ComputedDayState[],
  idx: number,
  evidence: EvidenceIndices,
): { coverage: CoachingCoverageSummary; stats: WindowStats } {
  const windowSlice = states.slice(
    Math.max(0, idx - (COVERAGE_WINDOW_DAYS - 1)),
    idx + 1,
  );
  const stats = summarizeCausalWindow(windowSlice);
  return {
    stats,
    coverage: {
      asOfClosedDate:
        evidence.firstEvidence != null ? (states[idx]?.date ?? null) : null,
      windowDays: COVERAGE_WINDOW_DAYS,
      historyAgeDays:
        evidence.firstEvidence != null ? idx - evidence.firstEvidence + 1 : 0,
      validIntakeDays: stats.validIntakeCount,
      // Before any evidence the replay start is arbitrary, so ask for the full minimum.
      minValidIntakeDays:
        evidence.firstEvidence != null
          ? Math.min(
              MIN_VALID_INTAKE_DAYS_14,
              Math.ceil(windowSlice.length * 0.6),
            )
          : MIN_VALID_INTAKE_DAYS_14,
      fastingDays: stats.fastingCount,
      partialOrUncertainDays: stats.partialOrUncertainCount,
      maxPartialOrUncertainDays: MAX_PARTIAL_OR_UNCERTAIN_DAYS_14,
      weighInDays: stats.weighInCount,
      minWeighInDays: MIN_WEIGH_INS_14,
      earlyHalfWeighIns: stats.earlyHalfWeighIns,
      recentHalfWeighIns: stats.recentHalfWeighIns,
      daysSinceValidIntake:
        evidence.lastValidIntake != null
          ? idx - evidence.lastValidIntake
          : null,
      maxDaysSinceValidIntake: MAX_DAYS_SINCE_VALID_INTAKE,
      daysSinceWeighIn:
        evidence.lastWeighIn != null ? idx - evidence.lastWeighIn : null,
      maxDaysSinceWeighIn: MAX_DAYS_SINCE_WEIGH_IN,
    },
  };
}

function detectHoldReason(
  coverage: CoachingCoverageSummary,
): CoachingHoldReason | null {
  if (coverage.historyAgeDays < MIN_HISTORY_DAYS) return "insufficient_history";
  if (coverage.partialOrUncertainDays > coverage.maxPartialOrUncertainDays) {
    return "excessive_partial_days";
  }
  if (
    coverage.validIntakeDays < coverage.minValidIntakeDays ||
    coverage.daysSinceValidIntake == null ||
    coverage.daysSinceValidIntake > coverage.maxDaysSinceValidIntake
  ) {
    return "sparse_intake";
  }
  if (
    coverage.weighInDays < coverage.minWeighInDays ||
    coverage.daysSinceWeighIn == null ||
    coverage.daysSinceWeighIn > coverage.maxDaysSinceWeighIn ||
    coverage.earlyHalfWeighIns === 0 ||
    coverage.recentHalfWeighIns === 0
  ) {
    return "sparse_weight";
  }
  return null;
}

/**
 * Confidence in an estimate updated today. A held or never-updated estimate is
 * always `low`, and a missing one `none`.
 */
function classifyUpdatedConfidence(params: {
  uncertaintyKcal: number;
  spanDays: number;
  recentClippedInnovations: number;
  coverage: CoachingCoverageSummary;
}): CoachingConfidence {
  const { coverage, uncertaintyKcal } = params;
  if (uncertaintyKcal > 220 || coverage.historyAgeDays < COVERAGE_WINDOW_DAYS) {
    return "low";
  }
  return uncertaintyKcal <= 130 &&
    params.recentClippedInnovations <= MAX_CLIPPED_INNOVATIONS_FOR_HIGH &&
    coverage.partialOrUncertainDays <= 1 &&
    coverage.validIntakeDays >= 11 &&
    coverage.weighInDays >= 5 &&
    params.spanDays >= TREND_CHANGE_WINDOW_DAYS
    ? "high"
    : "medium";
}

/** Expenditure filter state after a closed day, carried as-is on open days. */
interface ExpenditureState {
  expenditureKcal: number | null;
  variance: number;
  isHeld: boolean;
  holdReason: CoachingHoldReason | null;
  confidence: CoachingConfidence;
  lastExpenditureUpdateDate: string | null;
  updateBreakdown: CoachingUpdateBreakdown | null;
  wasInnovationClipped: boolean;
}

function expenditureStatusOf(
  state: Pick<
    ExpenditureState,
    "expenditureKcal" | "isHeld" | "lastExpenditureUpdateDate"
  >,
): CoachingExpenditureStatus {
  if (state.expenditureKcal == null) return "none";
  if (state.lastExpenditureUpdateDate == null) return "initial_baseline";
  return state.isHeld ? "held" : "active";
}

/** The day-state fields an expenditure state shows, rounded for display. */
function shownExpenditure(state: ExpenditureState) {
  const hasEstimate = state.expenditureKcal != null;
  return {
    expenditureKcal: hasEstimate ? roundTo(state.expenditureKcal!, 1) : null,
    expenditureUncertaintyKcal: hasEstimate
      ? roundTo(Math.sqrt(state.variance), 1)
      : null,
    isHeld: state.isHeld,
    holdReason: state.holdReason,
    confidence: state.confidence,
    expenditureStatus: expenditureStatusOf(state),
    lastExpenditureUpdateDate: state.lastExpenditureUpdateDate,
    updateBreakdown: state.updateBreakdown,
    wasInnovationClipped: state.wasInnovationClipped,
  } satisfies Partial<ComputedDayState>;
}

/** Advance the expenditure filter across the closed day at `idx`. */
function evaluateDayExpenditure(params: {
  results: readonly ComputedDayState[];
  idx: number;
  evidence: EvidenceIndices;
  prevExpenditureKcal: number | null;
  prevVariance: number;
  prevUpdateDate: string | null;
  trendWeightKg: number | null;
}): ExpenditureState {
  const { coverage, stats } = measureCoverage(
    params.results,
    params.idx,
    params.evidence,
  );
  const holdReason = detectHoldReason(coverage);

  const spanStartIdx = Math.max(
    params.evidence.firstEvidence ?? 0,
    params.idx - TREND_CHANGE_WINDOW_DAYS,
  );
  const spanDays = params.idx - spanStartIdx;
  const baselineTrendKg = params.results[spanStartIdx]?.trendWeightKg ?? null;

  if (
    holdReason != null ||
    params.prevExpenditureKcal == null ||
    params.trendWeightKg == null ||
    baselineTrendKg == null ||
    spanDays < MIN_HISTORY_DAYS
  ) {
    return {
      expenditureKcal: params.prevExpenditureKcal,
      variance: Math.min(
        DEFAULT_PRIOR_UNCERTAINTY_KCAL ** 2,
        params.prevVariance + (PROCESS_NOISE_STD_KCAL * 0.8) ** 2,
      ),
      isHeld: true,
      holdReason: holdReason ?? "insufficient_history",
      confidence: params.prevExpenditureKcal != null ? "low" : "none",
      lastExpenditureUpdateDate: params.prevUpdateDate,
      updateBreakdown: null,
      wasInnovationClipped: false,
    };
  }

  const date = params.results[params.idx]!.date;
  const meanValidIntake = stats.validIntakeSum / stats.validIntakeCount;
  const deltaTrendKg = params.trendWeightKg - baselineTrendKg;
  const impliedDailyStorageKcal =
    (deltaTrendKg * KCAL_PER_KG_WEIGHT_CHANGE) / spanDays;
  const observedTdee = meanValidIntake - impliedDailyStorageKcal;

  const rawInnovation = observedTdee - params.prevExpenditureKcal;
  const absInnovation = Math.abs(rawInnovation);
  const wasInnovationClipped = absInnovation > INNOVATION_HUBER_THRESHOLD_KCAL;
  const effectiveInnovation = wasInnovationClipped
    ? Math.sign(rawInnovation) *
      (INNOVATION_HUBER_THRESHOLD_KCAL +
        0.4 * (absInnovation - INNOVATION_HUBER_THRESHOLD_KCAL))
    : rawInnovation;

  const measurementSigma =
    170 +
    Math.max(0, TREND_CHANGE_WINDOW_DAYS - spanDays) * 18 +
    Math.max(0, COVERAGE_WINDOW_DAYS - stats.validIntakeCount) * 20 +
    Math.max(
      0,
      COVERAGE_WINDOW_DAYS -
        Math.min(COVERAGE_WINDOW_DAYS, stats.weighInCount * 2),
    ) *
      12 +
    stats.estimateDaysCount * 10;

  const predictedVariance = params.prevVariance + PROCESS_NOISE_STD_KCAL ** 2;
  const kalmanGain = clamp(
    predictedVariance / (predictedVariance + measurementSigma ** 2),
    MIN_KALMAN_GAIN,
    MAX_KALMAN_GAIN,
  );

  const nextExpenditure = clamp(
    params.prevExpenditureKcal + kalmanGain * effectiveInnovation,
    MIN_EXPENDITURE_KCAL,
    MAX_EXPENDITURE_KCAL,
  );
  const nextVariance = Math.max(65 ** 2, (1 - kalmanGain) * predictedVariance);

  const recentClippedInnovations =
    params.results
      .slice(
        Math.max(0, params.idx - (CLIPPED_INNOVATION_WINDOW_DAYS - 1)),
        params.idx,
      )
      .filter((day) => day.wasInnovationClipped).length +
    (wasInnovationClipped ? 1 : 0);

  // Derive differences from the rounded parts so the shown sums add up.
  const shownIntake = roundTo(meanValidIntake, 1);
  const shownStorage = roundTo(impliedDailyStorageKcal, 1);
  const shownPrevious = roundTo(params.prevExpenditureKcal, 1);
  const shownNext = roundTo(nextExpenditure, 1);

  return {
    expenditureKcal: nextExpenditure,
    variance: nextVariance,
    isHeld: false,
    holdReason: null,
    confidence: classifyUpdatedConfidence({
      uncertaintyKcal: roundTo(Math.sqrt(nextVariance), 1),
      spanDays,
      recentClippedInnovations,
      coverage,
    }),
    lastExpenditureUpdateDate: date,
    updateBreakdown: {
      date,
      windowDays: spanDays,
      validIntakeDays: stats.validIntakeCount,
      weighInDays: stats.weighInCount,
      meanValidIntakeKcal: shownIntake,
      trendWeightStartKg: baselineTrendKg,
      trendWeightEndKg: params.trendWeightKg,
      trendWeightDeltaKg: roundTo(deltaTrendKg, 4),
      impliedDailyStorageKcal: shownStorage,
      observedTdeeKcal: roundTo(shownIntake - shownStorage, 1),
      previousExpenditureKcal: shownPrevious,
      nextExpenditureKcal: shownNext,
      appliedDeltaKcal: roundTo(shownNext - shownPrevious, 1),
      kalmanGain: roundTo(kalmanGain, 4),
      innovationClipped: wasInnovationClipped,
    },
    wasInnovationClipped,
  };
}

/**
 * Compute causal daily coaching states over `[from, to]`.
 *
 * With the member’s replay policy fixed, later observations and decisions
 * cannot change an earlier day. Editing the intake switch reclassifies history.
 */
export function computeCoachingSeries(
  params: ComputeSeriesParams,
): ComputedDayState[] {
  const dates = enumeratePlainDates(params.from, params.to);
  if (dates.length === 0) return [];

  // The member chooses an intake source for replay, including dates before
  // their first program. Weight, expenditure and targets still use that day's program.
  const replayPolicy = selectProgramForDate(params.programs, params.asOfToday);
  const firstProgram = params.programs.reduce<CoachingProgramConfig | null>(
    (first, p) =>
      first == null || p.effectiveFrom < first.effectiveFrom ? p : first,
    null,
  );
  const historicalByDate = resolveHistoricalByDate(params.historicalRecords);
  const results: ComputedDayState[] = [];

  const evidence: EvidenceIndices = {
    firstEvidence: null,
    firstWeighIn: null,
    lastWeighIn: null,
    lastValidIntake: null,
  };
  let prevTrendKg: number | null = null;
  let expenditure: ExpenditureState = {
    expenditureKcal: null,
    variance: DEFAULT_PRIOR_UNCERTAINTY_KCAL ** 2,
    isHeld: true,
    holdReason: "insufficient_history",
    confidence: "none",
    lastExpenditureUpdateDate: null,
    updateBreakdown: null,
    wasInnovationClipped: false,
  };
  // Meal-slot pattern of recent whole Diary days, used to spot a missing meal.
  const slotHistory: Array<{
    idx: number;
    slots: readonly CoachingMealSlot[];
  }> = [];

  for (let idx = 0; idx < dates.length; idx++) {
    const date = dates[idx]!;
    const isClosedDay = date < params.asOfToday;
    const program = selectProgramForDate(params.programs, date);
    // Evidence can predate the first program; its starting estimate still applies.
    const baselineKcal =
      (program ?? firstProgram)?.initialExpenditureKcal ?? null;
    const precedence = program?.sourcePrecedence ?? DEFAULT_SOURCE_PRECEDENCE;
    const historical = historicalByDate.get(date) ?? null;
    const diary = params.diaryByDate.get(date) ?? null;
    const review = params.dayReviewsByDate.get(date) ?? null;

    const { scaleWeightKg, weightSource } = selectDayScaleWeight(
      precedence,
      params.healthWeightsByDate.get(date),
      historical?.weightKg ?? null,
    );

    const referenceKcal =
      expenditure.expenditureKcal ??
      baselineKcal ??
      program?.activeTargetKcal ??
      2000;

    const intakePolicy =
      date <= params.asOfToday ? (replayPolicy ?? program) : program;
    const cutoverDate = intakePolicy?.cutoverDate ?? null;
    const intake = selectDayIntake({
      date,
      asOfToday: params.asOfToday,
      cutoverDate,
      precedence: intakePolicy?.sourcePrecedence ?? DEFAULT_SOURCE_PRECEDENCE,
      referenceKcal,
      diary,
      historical,
      review,
      usualSlots: usualMealSlots(slotHistory, idx),
    });
    recordMealPattern(slotHistory, idx, diary, intake);

    const isValidIntake = isValidIntakeDay(intake);

    if (scaleWeightKg != null || isValidIntake) evidence.firstEvidence ??= idx;

    const trendWeightKg = updateTrendWeight(
      prevTrendKg,
      scaleWeightKg,
      evidence.lastWeighIn != null ? idx - evidence.lastWeighIn : 1,
    );
    if (scaleWeightKg != null) {
      evidence.firstWeighIn ??= idx;
      evidence.lastWeighIn = idx;
    }
    if (isValidIntake) evidence.lastValidIntake = idx;
    prevTrendKg = trendWeightKg;

    const priorKcal = initializeExpenditurePrior(
      expenditure.expenditureKcal,
      // Days before any evidence keep no estimate rather than a backdated one.
      program != null || evidence.firstEvidence != null ? baselineKcal : null,
      program,
      trendWeightKg,
    );

    const dayState: ComputedDayState = {
      date,
      algorithmVersion: COACHING_ALGORITHM_VERSION,
      scaleWeightKg,
      weightSource,
      trendWeightKg,
      weightVelocityKgPerWeek: null,
      intakeKcal:
        intake.intakeKcal != null ? roundTo(intake.intakeKcal, 1) : null,
      intakeProteinG:
        intake.intakeProteinG != null
          ? roundTo(intake.intakeProteinG, 1)
          : null,
      intakeCarbsG:
        intake.intakeCarbsG != null ? roundTo(intake.intakeCarbsG, 1) : null,
      intakeFatG:
        intake.intakeFatG != null ? roundTo(intake.intakeFatG, 1) : null,
      intakeFiberG:
        intake.intakeFiberG != null ? roundTo(intake.intakeFiberG, 1) : null,
      intakeSource: intake.intakeSource,
      dayCompleteness: intake.dayCompleteness,
      completenessSource: intake.completenessSource,
      hasEstimates: intake.hasEstimates,
      needsReview: intake.needsReview,
      reviewReason: intake.reviewReason,
      eatenFoodCount: diary?.eatenFoodCount ?? 0,
      plannedFoodCount: diary?.plannedFoodCount ?? 0,
      skippedFoodCount: diary?.skippedFoodCount ?? 0,
      expenditureKcal: null,
      expenditureUncertaintyKcal: null,
      isHeld: false,
      holdReason: null,
      confidence: "none",
      expenditureStatus: "none",
      lastExpenditureUpdateDate: null,
      updateBreakdown: null,
      wasInnovationClipped: false,
      benchmarks: historical?.benchmarks ?? null,
      inputFingerprint: "",
    };
    results.push(dayState);

    dayState.weightVelocityKgPerWeek = computeCausalVelocityKgPerWeek(
      results,
      idx,
    );

    if (isClosedDay) {
      expenditure = evaluateDayExpenditure({
        results,
        idx,
        evidence,
        prevExpenditureKcal: priorKcal,
        prevVariance: expenditure.variance,
        prevUpdateDate: expenditure.lastExpenditureUpdateDate,
        trendWeightKg,
      });
    } else if (expenditure.expenditureKcal == null && priorKcal != null) {
      // No closed day has produced an estimate, so show the starting one.
      expenditure = {
        ...expenditure,
        expenditureKcal: priorKcal,
        confidence: "low",
      };
    }
    // Any other open day carries the last closed day's state untouched.

    Object.assign(dayState, shownExpenditure(expenditure));

    const prevFp = idx > 0 ? results[idx - 1]!.inputFingerprint : "root";
    dayState.inputFingerprint = fingerprintString(
      JSON.stringify([
        prevFp,
        COACHING_ALGORITHM_VERSION,
        date,
        scaleWeightKg,
        weightSource,
        dayState.intakeKcal,
        intake.intakeSource,
        intake.dayCompleteness,
        intake.completenessSource,
        intake.hasEstimates,
        baselineKcal,
        cutoverDate,
        isClosedDay,
      ]),
    );
  }

  return results;
}

const RESUME_CRITERION_TEXT: Record<
  CoachingResumeCriterion["code"],
  { label: string; actionHint: string }
> = {
  history_days: {
    label: "Full days of history",
    actionHint:
      "Keep logging food and weighing in. This fills in as days pass.",
  },
  partial_days: {
    label: "Partial or uncertain days in the last 14",
    actionHint:
      "Add any missing foods to flagged days. If a day really was incomplete, leave it partial; it leaves the window on its own.",
  },
  valid_intake_days: {
    label: "Complete or fasting days in the last 14",
    actionHint:
      "Log all of what you eat on upcoming days. Missing days stay unknown and never count as zero.",
  },
  intake_recency: {
    label: "Days since the last complete day",
    actionHint: "One fully logged day brings this up to date once it ends.",
  },
  weigh_in_count: {
    label: "Weigh-ins in the last 14 days",
    actionHint: "Weigh in on a few different days when it suits you.",
  },
  weigh_in_recency: {
    label: "Days since the last weigh-in",
    actionHint: "A new weigh-in brings this up to date once the day ends.",
  },
  weigh_in_distribution: {
    label: "Halves of the window with a weigh-in",
    actionHint:
      "Spread weigh-ins out so both the earlier and later half of the window have one.",
  },
  manual_mode: {
    label: "Adaptive coaching turned on",
    actionHint:
      "Your target stays fixed in manual mode. Switch to adaptive in program settings if you want weekly adjustments.",
  },
};

function buildResumeCriteria(
  coverage: CoachingCoverageSummary,
  evidence: EvidenceIndices,
  closedIdx: number,
): CoachingResumeCriterion[] {
  const atLeast = (
    code: CoachingResumeCriterion["code"],
    current: number,
    required: number,
  ): CoachingResumeCriterion => ({
    code,
    satisfied: current >= required,
    current,
    required,
    ...RESUME_CRITERION_TEXT[code],
  });
  const atMost = (
    code: CoachingResumeCriterion["code"],
    current: number,
    required: number,
  ): CoachingResumeCriterion => ({
    ...atLeast(code, current, required),
    satisfied: current <= required,
  });

  // An update compares two trend weights. When weigh-ins began after the first
  // logged food, the earlier one exists only once the whole window has passed.
  const weightStartedLate =
    evidence.firstWeighIn != null &&
    evidence.firstEvidence != null &&
    evidence.firstWeighIn > evidence.firstEvidence;
  const history = weightStartedLate
    ? atLeast(
        "history_days",
        closedIdx - evidence.firstWeighIn!,
        TREND_CHANGE_WINDOW_DAYS,
      )
    : atLeast(
        "history_days",
        Math.max(0, coverage.historyAgeDays - 1),
        MIN_HISTORY_DAYS,
      );

  return [
    history,
    atMost(
      "partial_days",
      coverage.partialOrUncertainDays,
      coverage.maxPartialOrUncertainDays,
    ),
    atLeast(
      "valid_intake_days",
      coverage.validIntakeDays,
      coverage.minValidIntakeDays,
    ),
    // Recency means nothing before the first record; the counts cover that.
    ...(coverage.daysSinceValidIntake != null
      ? [
          atMost(
            "intake_recency",
            coverage.daysSinceValidIntake,
            coverage.maxDaysSinceValidIntake,
          ),
        ]
      : []),
    atLeast("weigh_in_count", coverage.weighInDays, coverage.minWeighInDays),
    ...(coverage.daysSinceWeighIn != null
      ? [
          atMost(
            "weigh_in_recency",
            coverage.daysSinceWeighIn,
            coverage.maxDaysSinceWeighIn,
          ),
        ]
      : []),
    atLeast(
      "weigh_in_distribution",
      (coverage.earlyHalfWeighIns > 0 ? 1 : 0) +
        (coverage.recentHalfWeighIns > 0 ? 1 : 0),
      2,
    ),
  ];
}

/**
 * Extend the trend at the program's own pace, stopping at the target weight.
 * This is the plan's arithmetic, not a forecast from recent weigh-ins.
 */
function projectGoalWeight(
  latest: ComputedDayState | null,
  program: CoachingProgramConfig | null,
): CoachingProjectedPoint[] {
  const startKg = latest?.trendWeightKg;
  if (latest == null || startKg == null || program == null) return [];
  const targetKg = program.targetWeightKg;
  if (program.goalKind === "maintain" && targetKg == null) return [];

  const dailyKg =
    computeGoalOffset({
      program,
      referenceWeightKg: startKg,
      trendWeightKg: startKg,
    }).deltaKcal / KCAL_PER_KG_WEIGHT_CHANGE;
  return Array.from({ length: PROJECTION_DAYS }, (_, i) => {
    let projectedKg = startKg + dailyKg * (i + 1);
    if (targetKg != null && dailyKg < 0) {
      projectedKg = Math.max(projectedKg, Math.min(startKg, targetKg));
    } else if (targetKg != null && dailyKg > 0) {
      projectedKg = Math.min(projectedKg, Math.max(startKg, targetKg));
    }
    return {
      date: shiftPlainDate(latest.date, i + 1),
      projectedWeightKg: roundTo(projectedKg, 3),
    };
  });
}

export interface CoachingDiagnostics {
  expenditureStatus: CoachingExpenditureStatus;
  lastExpenditureUpdateDate: string | null;
  latestUpdateBreakdown: CoachingUpdateBreakdown | null;
  coverageSummary: CoachingCoverageSummary;
  resumeCriteria: CoachingResumeCriterion[];
  projectedWeightPoints: CoachingProjectedPoint[];
}

/**
 * Explain the estimate at the end of a replay. Pass every replayed state, not
 * a chart slice: the last update can be older than the requested range.
 */
export function summarizeCoachingDiagnostics(params: {
  states: readonly ComputedDayState[];
  asOfToday: string;
  program: CoachingProgramConfig | null;
}): CoachingDiagnostics {
  const { states, program } = params;
  const latest = states[states.length - 1] ?? null;

  let closedIdx = states.length - 1;
  while (closedIdx >= 0 && states[closedIdx]!.date >= params.asOfToday) {
    closedIdx--;
  }
  const evidence: EvidenceIndices = {
    firstEvidence: null,
    firstWeighIn: null,
    lastWeighIn: null,
    lastValidIntake: null,
  };
  for (let i = 0; i <= closedIdx; i++) {
    const day = states[i]!;
    const hasWeighIn = day.scaleWeightKg != null;
    const hasIntake = isValidIntakeDay(day);
    if (hasWeighIn || hasIntake) evidence.firstEvidence ??= i;
    if (hasWeighIn) {
      evidence.firstWeighIn ??= i;
      evidence.lastWeighIn = i;
    }
    if (hasIntake) evidence.lastValidIntake = i;
  }
  const { coverage } = measureCoverage(states, closedIdx, evidence);

  const lastExpenditureUpdateDate = latest?.lastExpenditureUpdateDate ?? null;
  const updatedDay =
    lastExpenditureUpdateDate != null
      ? states.findLast((day) => day.date === lastExpenditureUpdateDate)
      : undefined;

  const criteria =
    latest == null || latest.isHeld
      ? buildResumeCriteria(coverage, evidence, closedIdx)
      : [];
  // Manual mode pauses target changes even while the estimate keeps updating.
  if (program?.coachingMode === "manual") {
    criteria.push({
      code: "manual_mode",
      satisfied: false,
      current: 0,
      required: 1,
      ...RESUME_CRITERION_TEXT.manual_mode,
    });
  }

  return {
    expenditureStatus: latest?.expenditureStatus ?? "none",
    lastExpenditureUpdateDate,
    latestUpdateBreakdown: updatedDay?.updateBreakdown ?? null,
    coverageSummary: coverage,
    resumeCriteria: [
      ...criteria.filter((c) => !c.satisfied),
      ...criteria.filter((c) => c.satisfied),
    ],
    projectedWeightPoints: projectGoalWeight(latest, program),
  };
}

/**
 * Distribute a weekly average daily calorie target into 7 weekday macro targets
 * while preserving the 7-day average, honoring weekday/weekend shifts, keeping
 * protein steady, and respecting calorie & essential-fat safety floors.
 */
export function buildWeeklyMacroTargets(params: {
  averageKcal: number;
  referenceWeightKg: number | null;
  calorieFloorKcal: number;
  proteinTargetMode: ProteinTargetMode;
  proteinTargetValue: number;
  fatSharePct: number;
  dayDistribution: DayCalorieDistribution;
}): {
  targets: WeeklyMacroTargets;
  safetyAdjustments: SafetyAdjustmentCode[];
} {
  const safetyAdjustments: SafetyAdjustmentCode[] = [];
  const effectiveFloor = Math.max(
    COACHING_MIN_CALORIE_FLOOR_KCAL,
    params.calorieFloorKcal,
  );
  const safeAverageKcal = clamp(
    roundToNearest5(params.averageKcal),
    effectiveFloor,
    COACHING_MAX_CALORIE_CEILING_KCAL,
  );

  const rawWeights: Record<DayOfWeek, number> = {
    sun: 1,
    mon: 1,
    tue: 1,
    wed: 1,
    thu: 1,
    fri: 1,
    sat: 1,
  };

  if (params.dayDistribution.mode === "weekday_weekend") {
    const weekendDays = new Set<DayOfWeek>(
      params.dayDistribution.weekendDays ?? ["sat", "sun"],
    );
    const shiftFraction = (params.dayDistribution.weekendShiftPct ?? 0) / 100;
    const weekendCount = weekendDays.size;
    const weekdayCount = 7 - weekendCount;
    if (weekendCount > 0 && weekdayCount > 0) {
      const weekendWeight = 1 + shiftFraction;
      const weekdayWeight = (7 - weekendCount * weekendWeight) / weekdayCount;
      for (const day of DAY_OF_WEEK_ORDER) {
        rawWeights[day] = weekendDays.has(day)
          ? Math.max(0.5, weekendWeight)
          : Math.max(0.5, weekdayWeight);
      }
    }
  } else if (
    params.dayDistribution.mode === "custom" &&
    params.dayDistribution.dayWeights
  ) {
    for (const day of DAY_OF_WEEK_ORDER) {
      rawWeights[day] = params.dayDistribution.dayWeights[day];
    }
  }

  const weightSum = DAY_OF_WEEK_ORDER.reduce(
    (sum, day) => sum + rawWeights[day],
    0,
  );
  const weeklyBudget = safeAverageKcal * 7;

  const dayKcals: Record<DayOfWeek, number> = {
    sun: safeAverageKcal,
    mon: safeAverageKcal,
    tue: safeAverageKcal,
    wed: safeAverageKcal,
    thu: safeAverageKcal,
    fri: safeAverageKcal,
    sat: safeAverageKcal,
  };

  let clampedAnyFloor = false;
  for (const day of DAY_OF_WEEK_ORDER) {
    const rawDayKcal = (weeklyBudget * rawWeights[day]) / weightSum;
    if (rawDayKcal < effectiveFloor) {
      dayKcals[day] = effectiveFloor;
      clampedAnyFloor = true;
    } else {
      dayKcals[day] = roundToNearest5(rawDayKcal);
    }
  }

  if (clampedAnyFloor) {
    safetyAdjustments.push("day_distribution_floor_clamped");
    let excess =
      DAY_OF_WEEK_ORDER.reduce((sum, d) => sum + dayKcals[d], 0) - weeklyBudget;
    const flexibleDays = DAY_OF_WEEK_ORDER.filter(
      (d) => dayKcals[d] > effectiveFloor,
    );
    if (excess > 0 && flexibleDays.length > 0) {
      const perDayTrim = Math.floor(excess / flexibleDays.length);
      for (const d of flexibleDays) {
        const reducible = Math.max(0, dayKcals[d] - effectiveFloor);
        const trim = Math.min(reducible, perDayTrim);
        dayKcals[d] -= trim;
        excess -= trim;
      }
    }
  }

  const baseWeightKg = params.referenceWeightKg ?? 75;
  const rawProteinG =
    params.proteinTargetMode === "fixed_grams"
      ? params.proteinTargetValue
      : baseWeightKg * params.proteinTargetValue;
  const rdaFloorProteinG = Math.max(40, Math.round(baseWeightKg * 0.8));
  const targetProteinG = clamp(
    Math.round(rawProteinG),
    Math.min(rdaFloorProteinG, 400),
    400,
  );

  let macroFloorAdjusted = false;
  const byDay = {} as Record<DayOfWeek, DailyMacroTarget>;
  for (const day of DAY_OF_WEEK_ORDER) {
    const kcal = dayKcals[day];
    let proteinG = targetProteinG;
    const minFatG = Math.max(
      MIN_FAT_GRAMS,
      Math.round((kcal * MIN_FAT_CALORIE_SHARE) / 9),
    );
    let fatG = Math.max(
      minFatG,
      Math.round((kcal * (params.fatSharePct / 100)) / 9),
    );

    if (proteinG * 4 + fatG * 9 > kcal) {
      macroFloorAdjusted = true;
      const remainingAfterProtein = kcal - proteinG * 4;
      if (remainingAfterProtein >= minFatG * 9) {
        fatG = Math.floor(remainingAfterProtein / 9);
      } else {
        fatG = Math.min(minFatG, Math.floor(kcal / 9));
        proteinG = Math.max(40, Math.floor((kcal - fatG * 9) / 4));
      }
    }

    const carbsG = Math.max(
      0,
      Math.round((kcal - proteinG * 4 - fatG * 9) / 4),
    );
    byDay[day] = { kcal, proteinG, carbsG, fatG };
  }

  if (macroFloorAdjusted) {
    safetyAdjustments.push("macro_floor_adjusted");
  }

  const average: DailyMacroTarget = {
    kcal: Math.round(
      DAY_OF_WEEK_ORDER.reduce((sum, d) => sum + byDay[d].kcal, 0) / 7,
    ),
    proteinG: Math.round(
      DAY_OF_WEEK_ORDER.reduce((sum, d) => sum + byDay[d].proteinG, 0) / 7,
    ),
    carbsG: Math.round(
      DAY_OF_WEEK_ORDER.reduce((sum, d) => sum + byDay[d].carbsG, 0) / 7,
    ),
    fatG: Math.round(
      DAY_OF_WEEK_ORDER.reduce((sum, d) => sum + byDay[d].fatG, 0) / 7,
    ),
  };

  return {
    targets: { average, byDay },
    safetyAdjustments,
  };
}

interface ProposalBaseContext {
  checkInDate: string;
  windowFrom: string;
  windowTo: string;
  program: CoachingProgramConfig;
  previousTargetKcal: number | null;
  effectiveFloor: number;
  referenceWeightKg: number;
  latest: ComputedDayState | null;
  startOfWindow7: ComputedDayState | null;
  validIntakeDays14: number;
  fastingDays14: number;
  partialOrUncertainDays14: number;
  weighInDays14: number;
  uncertainDays: CoachingUncertainDay[];
  explanationSteps: CoachingExplanationStep[];
}

function buildStaticCheckInProposal(
  ctx: ProposalBaseContext,
  options: {
    recommendation: "manual" | "hold";
    holdReason: CoachingHoldReason;
    targetKcal: number | null;
    step: CoachingExplanationStep;
  },
): CheckInProposalSnapshot {
  const safetyAdjustments: SafetyAdjustmentCode[] = [];
  const macroResult =
    options.targetKcal != null
      ? buildWeeklyMacroTargets({
          averageKcal: options.targetKcal,
          referenceWeightKg: ctx.referenceWeightKg,
          calorieFloorKcal: ctx.effectiveFloor,
          proteinTargetMode: ctx.program.proteinTargetMode,
          proteinTargetValue: ctx.program.proteinTargetValue,
          fatSharePct: ctx.program.fatSharePct,
          dayDistribution: ctx.program.dayDistribution,
        })
      : null;
  if (macroResult) safetyAdjustments.push(...macroResult.safetyAdjustments);
  const proposedTargetKcal =
    macroResult?.targets.average.kcal ?? options.targetKcal;
  const deltaKcal =
    proposedTargetKcal != null && ctx.previousTargetKcal != null
      ? proposedTargetKcal - ctx.previousTargetKcal
      : options.recommendation === "hold"
        ? 0
        : null;

  return {
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    checkInDate: ctx.checkInDate,
    windowFrom: ctx.windowFrom,
    windowTo: ctx.windowTo,
    recommendation: options.recommendation,
    isHeld: true,
    holdReason: options.holdReason,
    confidence: ctx.latest?.confidence ?? "none",
    previousTargetKcal: ctx.previousTargetKcal,
    proposedTargetKcal,
    deltaKcal,
    proposedMacroTargets: macroResult?.targets ?? null,
    trendWeightKg: ctx.latest?.trendWeightKg ?? null,
    trendWeightStartKg: ctx.startOfWindow7?.trendWeightKg ?? null,
    weightVelocityKgPerWeek: ctx.latest?.weightVelocityKgPerWeek ?? null,
    expenditureKcal: ctx.latest?.expenditureKcal ?? null,
    expenditureUncertaintyKcal: ctx.latest?.expenditureUncertaintyKcal ?? null,
    validIntakeDays14: ctx.validIntakeDays14,
    fastingDays14: ctx.fastingDays14,
    partialOrUncertainDays14: ctx.partialOrUncertainDays14,
    weighInDays14: ctx.weighInDays14,
    safetyAdjustments,
    uncertainDays: ctx.uncertainDays,
    explanationSteps: [...ctx.explanationSteps, options.step],
    disclaimer: COACHING_DISCLAIMER,
  };
}

function computeGoalOffset(params: {
  program: CoachingProgramConfig;
  referenceWeightKg: number;
  trendWeightKg: number | null;
}): {
  deltaKcal: number;
  step: CoachingExplanationStep;
  rateCapped: boolean;
} {
  const { program, referenceWeightKg, trendWeightKg } = params;
  if (program.goalKind === "lose") {
    const cappedRate = Math.min(
      program.weeklyRatePct,
      COACHING_MAX_LOSS_RATE_PCT,
    );
    const weeklyKg = -(referenceWeightKg * cappedRate) / 100;
    const deltaKcal = (weeklyKg * KCAL_PER_KG_WEIGHT_CHANGE) / 7;
    return {
      deltaKcal,
      rateCapped: cappedRate < program.weeklyRatePct,
      step: {
        key: "goal_pace",
        title: "Weight-loss goal offset",
        // oxlint-disable-next-line cubby/no-raw-to-fixed -- algorithmic explanation text outside web UI
        detail: `Target pace -${cappedRate.toFixed(2)}%/week (${kgToLb(weeklyKg).toFixed(2)} lb/week) implies ${Math.round(deltaKcal)} kcal/day relative to expenditure.`,
        value: Math.round(deltaKcal),
        unit: "kcal/day",
      },
    };
  }
  if (program.goalKind === "gain") {
    const cappedRate = Math.min(
      program.weeklyRatePct,
      COACHING_MAX_GAIN_RATE_PCT,
    );
    const weeklyKg = (referenceWeightKg * cappedRate) / 100;
    const deltaKcal = (weeklyKg * KCAL_PER_KG_WEIGHT_CHANGE) / 7;
    return {
      deltaKcal,
      rateCapped: cappedRate < program.weeklyRatePct,
      step: {
        key: "goal_pace",
        title: "Weight-gain goal offset",
        // oxlint-disable-next-line cubby/no-raw-to-fixed -- algorithmic explanation text outside web UI
        detail: `Target pace +${cappedRate.toFixed(2)}%/week (+${kgToLb(weeklyKg).toFixed(2)} lb/week) implies +${Math.round(deltaKcal)} kcal/day relative to expenditure.`,
        value: Math.round(deltaKcal),
        unit: "kcal/day",
      },
    };
  }
  if (program.targetWeightKg != null && trendWeightKg != null) {
    const driftKg = program.targetWeightKg - trendWeightKg;
    if (Math.abs(driftKg) > 1.0) {
      const nudge = clamp(driftKg * 100, -150, 150);
      return {
        deltaKcal: nudge,
        rateCapped: false,
        step: {
          key: "maintenance_drift",
          title: "Maintenance range nudge",
          // oxlint-disable-next-line cubby/no-raw-to-fixed -- algorithmic explanation text outside web UI
          detail: `Trend weight is ${kgToLb(Math.abs(driftKg)).toFixed(2)} lb ${driftKg > 0 ? "below" : "above"} target ${kgToLb(program.targetWeightKg).toFixed(1)} lb; applying a gentle ${nudge >= 0 ? "+" : ""}${Math.round(nudge)} kcal/day nudge.`,
          value: Math.round(nudge),
          unit: "kcal/day",
        },
      };
    }
  }
  return {
    deltaKcal: 0,
    rateCapped: false,
    step: {
      key: "goal_pace",
      title: "Maintenance target",
      detail: "Maintaining weight matches estimated daily expenditure.",
      value: 0,
      unit: "kcal/day",
    },
  };
}

function applyCalorieSafetyBounds(params: {
  rawTargetKcal: number;
  previousTargetKcal: number | null;
  effectiveFloor: number;
}): {
  kcal: number;
  adjustments: SafetyAdjustmentCode[];
  steps: CoachingExplanationStep[];
} {
  const adjustments: SafetyAdjustmentCode[] = [];
  const steps: CoachingExplanationStep[] = [];
  let proposed = params.rawTargetKcal;

  if (params.previousTargetKcal != null) {
    const maxStep = Math.min(
      MAX_WEEKLY_STEP_KCAL,
      Math.round(params.previousTargetKcal * MAX_WEEKLY_STEP_FRACTION),
    );
    const step = proposed - params.previousTargetKcal;
    if (Math.abs(step) > maxStep) {
      proposed = params.previousTargetKcal + Math.sign(step) * maxStep;
      adjustments.push("weekly_step_clamped");
      steps.push({
        key: "weekly_step_clamp",
        title: "Weekly step boundary",
        detail: `Single check-in change limited to ±${maxStep} kcal/day from prior ${params.previousTargetKcal} kcal/day target.`,
        value: Math.round(proposed),
        unit: "kcal/day",
      });
    }
  }

  if (proposed < params.effectiveFloor) {
    proposed = params.effectiveFloor;
    adjustments.push("calorie_floor_applied");
    steps.push({
      key: "calorie_floor",
      title: "Safety calorie floor",
      detail: `Target floored at ${params.effectiveFloor} kcal/day safety minimum.`,
      value: params.effectiveFloor,
      unit: "kcal/day",
    });
  } else if (proposed > COACHING_MAX_CALORIE_CEILING_KCAL) {
    proposed = COACHING_MAX_CALORIE_CEILING_KCAL;
    adjustments.push("calorie_ceiling_applied");
  }

  return { kcal: roundToNearest5(proposed), adjustments, steps };
}

/**
 * Build a transparent weekly check-in proposal using strictly causal states
 * ending the day before check-in. A morning log is still in progress.
 */
export function buildCheckInProposal(params: {
  checkInDate: string;
  program: CoachingProgramConfig;
  seriesUpToCheckIn: readonly ComputedDayState[];
  previousTargetKcal: number | null;
}): CheckInProposalSnapshot {
  const { checkInDate, program, previousTargetKcal } = params;
  const causalSeries = params.seriesUpToCheckIn.filter(
    (d) => d.date < checkInDate,
  );
  const windowFrom = shiftPlainDate(checkInDate, -7);
  const windowTo = shiftPlainDate(checkInDate, -1);
  const window14From = shiftPlainDate(checkInDate, -14);

  const latest = causalSeries[causalSeries.length - 1] ?? null;
  const window7 = causalSeries.filter(
    (d) => d.date >= windowFrom && d.date <= windowTo,
  );
  const window14 = causalSeries.filter(
    (d) => d.date >= window14From && d.date <= checkInDate,
  );
  const startOfWindow7 = window7[0] ?? null;

  const validIntakeDays14 = window14.filter(
    (d) =>
      (d.dayCompleteness === "complete" || d.dayCompleteness === "fasting") &&
      d.intakeKcal != null,
  ).length;
  const fastingDays14 = window14.filter(
    (d) => d.dayCompleteness === "fasting",
  ).length;
  const partialOrUncertainDays14 = window14.filter(
    (d) => d.dayCompleteness === "partial" || d.dayCompleteness === "uncertain",
  ).length;
  const weighInDays14 = window14.filter((d) => d.scaleWeightKg != null).length;

  const uncertainDays: CoachingUncertainDay[] = window7
    .filter((d) => d.needsReview)
    .map((d) => ({
      date: d.date,
      completeness: d.dayCompleteness,
      reason: d.reviewReason,
      loggedKcal: d.intakeKcal,
      eatenFoodCount: d.eatenFoodCount,
      plannedFoodCount: d.plannedFoodCount,
      skippedFoodCount: d.skippedFoodCount,
      hasEstimates: d.hasEstimates,
    }));

  const explanationSteps: CoachingExplanationStep[] = [
    {
      key: "data_coverage",
      title: "14-day data coverage",
      detail: `${validIntakeDays14}/14 complete intake days (${fastingDays14} fasting, ${partialOrUncertainDays14} partial/uncertain) and ${weighInDays14} scale weigh-ins.`,
      value: validIntakeDays14,
      unit: "days",
    },
  ];
  if (latest?.trendWeightKg != null) {
    const vel = latest.weightVelocityKgPerWeek;
    explanationSteps.push({
      key: "trend_weight",
      title: "Trend weight",
      detail:
        vel != null
          ? // oxlint-disable-next-line cubby/no-raw-to-fixed -- algorithmic explanation text outside web UI
            `Smoothed trend weight is ${kgToLb(latest.trendWeightKg).toFixed(2)} lb (${vel >= 0 ? "+" : ""}${kgToLb(vel).toFixed(2)} lb/week causal pace).`
          : // oxlint-disable-next-line cubby/no-raw-to-fixed -- algorithmic explanation text outside web UI
            `Smoothed trend weight is ${kgToLb(latest.trendWeightKg).toFixed(2)} lb (insufficient span for weekly velocity).`,
      value: roundTo(kgToLb(latest.trendWeightKg), 2),
      unit: "lb",
    });
  }

  const effectiveFloor = Math.max(
    COACHING_MIN_CALORIE_FLOOR_KCAL,
    program.calorieFloorKcal,
  );
  const referenceWeightKg =
    latest?.trendWeightKg ?? program.targetWeightKg ?? 75;

  const ctx: ProposalBaseContext = {
    checkInDate,
    windowFrom,
    windowTo,
    program,
    previousTargetKcal,
    effectiveFloor,
    referenceWeightKg,
    latest,
    startOfWindow7,
    validIntakeDays14,
    fastingDays14,
    partialOrUncertainDays14,
    weighInDays14,
    uncertainDays,
    explanationSteps,
  };

  if (program.coachingMode === "manual") {
    const manualKcal = previousTargetKcal ?? program.activeTargetKcal;
    return buildStaticCheckInProposal(ctx, {
      recommendation: "manual",
      holdReason: "manual_mode",
      targetKcal: manualKcal,
      step: {
        key: "manual_mode",
        title: "Manual coaching mode",
        detail:
          "Adaptive adjustments are disabled. The existing target is the basis for the proposed weekly schedule.",
        value: manualKcal,
        unit: "kcal/day",
      },
    });
  }

  if (latest == null || latest.isHeld || latest.expenditureKcal == null) {
    const holdReason: CoachingHoldReason =
      latest?.holdReason ?? "insufficient_history";
    const heldKcal =
      previousTargetKcal ??
      program.activeTargetKcal ??
      (latest?.expenditureKcal != null
        ? clamp(
            roundToNearest5(latest.expenditureKcal),
            effectiveFloor,
            COACHING_MAX_CALORIE_CEILING_KCAL,
          )
        : null);
    return buildStaticCheckInProposal(ctx, {
      recommendation: "hold",
      holdReason,
      targetKcal: heldKcal,
      step: {
        key: "hold_reason",
        title: "Targets held",
        detail: describeHoldReason(
          holdReason,
          validIntakeDays14,
          weighInDays14,
          partialOrUncertainDays14,
        ),
        value: heldKcal,
        unit: "kcal/day",
      },
    });
  }

  const expenditureKcal = latest.expenditureKcal;
  explanationSteps.push({
    key: "adaptive_expenditure",
    title: "Adaptive expenditure",
    detail: `Estimated daily expenditure is ${Math.round(expenditureKcal)} kcal/day (±${Math.round(latest.expenditureUncertaintyKcal ?? 0)} kcal uncertainty) from logged intake and trend weight (7,700 kcal/kg model; wearable active energy not double-counted).`,
    value: Math.round(expenditureKcal),
    unit: "kcal/day",
  });

  const goalOffset = computeGoalOffset({
    program,
    referenceWeightKg,
    trendWeightKg: latest.trendWeightKg,
  });
  explanationSteps.push(goalOffset.step);

  const bounded = applyCalorieSafetyBounds({
    rawTargetKcal: expenditureKcal + goalOffset.deltaKcal,
    previousTargetKcal,
    effectiveFloor,
  });
  explanationSteps.push(...bounded.steps);

  const macroResult = buildWeeklyMacroTargets({
    averageKcal: bounded.kcal,
    referenceWeightKg,
    calorieFloorKcal: effectiveFloor,
    proteinTargetMode: program.proteinTargetMode,
    proteinTargetValue: program.proteinTargetValue,
    fatSharePct: program.fatSharePct,
    dayDistribution: program.dayDistribution,
  });

  const safetyAdjustments: SafetyAdjustmentCode[] = [
    ...(goalOffset.rateCapped ? (["rate_capped"] as const) : []),
    ...bounded.adjustments,
    ...macroResult.safetyAdjustments,
  ];
  const finalKcal = macroResult.targets.average.kcal;
  const deltaKcal =
    previousTargetKcal != null ? finalKcal - previousTargetKcal : null;
  const recommendation: CheckInRecommendation =
    deltaKcal == null || Math.abs(deltaKcal) >= 20 ? "adjust" : "maintain";

  return {
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    checkInDate,
    windowFrom,
    windowTo,
    recommendation,
    isHeld: false,
    holdReason: null,
    confidence: latest.confidence,
    previousTargetKcal,
    proposedTargetKcal: finalKcal,
    deltaKcal,
    proposedMacroTargets: macroResult.targets,
    trendWeightKg: latest.trendWeightKg,
    trendWeightStartKg: startOfWindow7?.trendWeightKg ?? null,
    weightVelocityKgPerWeek: latest.weightVelocityKgPerWeek,
    expenditureKcal: latest.expenditureKcal,
    expenditureUncertaintyKcal: latest.expenditureUncertaintyKcal,
    validIntakeDays14,
    fastingDays14,
    partialOrUncertainDays14,
    weighInDays14,
    safetyAdjustments,
    uncertainDays,
    explanationSteps,
    disclaimer: COACHING_DISCLAIMER,
  };
}

function describeHoldReason(
  reason: CoachingHoldReason,
  validIntakeDays14: number,
  weighInDays14: number,
  partialOrUncertainDays14: number,
): string {
  switch (reason) {
    case "insufficient_history":
      return "Holding targets until at least 7 days of intake and scale history are recorded.";
    case "sparse_intake":
      return `Holding targets because only ${validIntakeDays14} of the last 14 days have complete or fasting intake (minimum ${MIN_VALID_INTAKE_DAYS_14} required).`;
    case "sparse_weight":
      return `Holding targets because only ${weighInDays14} scale weigh-ins were recorded across the last 14 days (minimum ${MIN_WEIGH_INS_14} across both halves required).`;
    case "excessive_partial_days":
      return `Holding targets because ${partialOrUncertainDays14} days in the last 14 days are partial or uncertain; review uncertain days to resume adaptation.`;
    case "manual_mode":
      return "Holding targets because coaching mode is set to manual.";
  }
}

/** Most recent check-in date on or before `asOfDate` matching `checkInWeekday` (0..6). */
export function mostRecentCheckInDate(
  asOfDate: string,
  checkInWeekday: number,
): string {
  const currentWeekday = plainDateWeekday(asOfDate);
  const delta = (currentWeekday - checkInWeekday + 7) % 7;
  return shiftPlainDate(asOfDate, -delta);
}
