import {
  DAY_OF_WEEK_ORDER,
  type CheckInDecisionStatus,
  type CheckInRecommendation,
  type CoachingConfidence,
  type CoachingDailyStateOut,
  type CoachingGoalKind,
  type CoachingHoldReason,
  type CoachingMode,
  type CoachingOverviewOut,
  type DayCompletenessKind,
  type DayCompletenessReview,
  type DayOfWeek,
  type DayReviewReason,
  type IntakeEvidenceSource,
  type ProteinTargetMode,
  type SafetyAdjustmentCode,
  type WeightEvidenceSource,
} from "@cubby/schemas/coaching";

import { formatCount } from "~/lib/number-format";

export type WeightUnit = "kg" | "lb";

const LB_PER_KG = 2.2046226218;

export function kgToUnit(kg: number, unit: WeightUnit): number {
  return unit === "lb" ? kg * LB_PER_KG : kg;
}

export function unitToKg(value: number, unit: WeightUnit): number {
  return unit === "lb" ? value / LB_PER_KG : value;
}

export function formatWeight(
  kg: number | null | undefined,
  unit: WeightUnit,
  decimals = 1,
): string {
  if (kg == null || !Number.isFinite(kg)) return "—";
  return `${formatCount(kgToUnit(kg, unit), decimals)} ${unit}`;
}

export function formatSignedWeightDelta(
  deltaKg: number | null | undefined,
  unit: WeightUnit,
  decimals = 2,
): string {
  if (deltaKg == null || !Number.isFinite(deltaKg)) return "—";
  const converted = kgToUnit(deltaKg, unit);
  const formatted = formatCount(Math.abs(converted), decimals);
  if (formatted === "0") return `0 ${unit}`;
  const sign = converted > 0 ? "+" : "-";
  return `${sign}${formatted} ${unit}`;
}

export function formatWeightVelocity(
  kgPerWeek: number | null | undefined,
  unit: WeightUnit,
): string {
  if (kgPerWeek == null || !Number.isFinite(kgPerWeek)) return "—";
  return `${formatSignedWeightDelta(kgPerWeek, unit, 2)}/wk`;
}

export function formatKcal(
  kcal: number | null | undefined,
  options: { withUnit?: boolean; signed?: boolean } = {},
): string {
  if (kcal == null || !Number.isFinite(kcal)) return "—";
  const rounded = Math.round(kcal);
  const absText = formatCount(Math.abs(rounded), 0);
  const prefix = rounded < 0 ? "-" : options.signed && rounded > 0 ? "+" : "";
  return options.withUnit === false
    ? `${prefix}${absText}`
    : `${prefix}${absText} kcal`;
}

export function formatGrams(grams: number | null | undefined): string {
  if (grams == null || !Number.isFinite(grams)) return "—";
  return `${formatCount(Math.round(grams), 0)} g`;
}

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

export function weekdayLabelFromIndex(index: number): string {
  const key = DAY_OF_WEEK_ORDER[index];
  return key ? DAY_OF_WEEK_FULL_LABELS[key] : "Monday";
}

export const GOAL_KIND_LABELS: Record<CoachingGoalKind, string> = {
  lose: "Lose weight",
  maintain: "Maintain weight",
  gain: "Gain weight",
};

export const COACHING_MODE_LABELS: Record<CoachingMode, string> = {
  adaptive: "Adaptive",
  manual: "Manual",
};

export const PROTEIN_MODE_LABELS: Record<ProteinTargetMode, string> = {
  g_per_kg: "g/kg body weight",
  fixed_grams: "Fixed grams/day",
};

export const CONFIDENCE_LABELS: Record<CoachingConfidence, string> = {
  high: "High confidence",
  medium: "Moderate confidence",
  low: "Early estimate",
  none: "No estimate yet",
};

export const CONFIDENCE_DETAILS: Record<CoachingConfidence, string> = {
  high: "Steady recent intake and weigh-ins.",
  medium: "Good recent coverage; uncertainty narrows with more days.",
  low: "Building baseline; wide uncertainty range.",
  none: "Needs paired intake and weigh-ins to estimate.",
};

export type ConfidenceTone = "positive" | "secondary" | "warning" | "outline";

export function confidenceBadgeVariant(
  confidence: CoachingConfidence,
): ConfidenceTone {
  switch (confidence) {
    case "high":
      return "positive";
    case "medium":
      return "secondary";
    case "low":
      return "warning";
    case "none":
      return "outline";
  }
}

export const HOLD_REASON_LABELS: Record<CoachingHoldReason, string> = {
  insufficient_history: "Building 7-day baseline",
  sparse_intake: "Not enough logged days",
  sparse_weight: "Not enough weigh-ins",
  excessive_partial_days: "Partial days need review",
  manual_mode: "Manual targets active",
};

export const HOLD_REASON_DETAILS: Record<CoachingHoldReason, string> = {
  insufficient_history:
    "Keeping your current estimate steady until at least 7 days of intake and weigh-ins are logged.",
  sparse_intake:
    "Keeping your current estimate steady until at least 8 complete or fasting days are logged in the last 14 days (including one within 4 days).",
  sparse_weight:
    "Keeping your current estimate steady until at least 3 weigh-ins span the last 14 days (including one within 7 days).",
  excessive_partial_days:
    "Four or more recent days are marked partial or uncertain. Classify them below to resume automatic updates.",
  manual_mode:
    "Manual mode is on, so daily targets stay fixed until you edit them.",
};

export const COMPLETENESS_LABELS: Record<DayCompletenessKind, string> = {
  complete: "Complete",
  partial: "Partial",
  uncertain: "Uncertain",
  fasting: "Fasting (0 kcal)",
  untracked: "Untracked",
};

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

export const DAY_REVIEW_REASON_LABELS: Record<DayReviewReason, string> = {
  unusually_low_intake: "Well below usual intake",
  single_entry_low_intake: "Single low-calorie item",
  incomplete_food_nutrition: "Some items missing calories",
  missing_kcal_data: "Logged items missing calories",
  no_eaten_foods_with_plans_or_skips: "Only planned or skipped items",
  missing_usual_meal: "A usual meal is missing",
};

export const CHECK_IN_STATUS_LABELS: Record<CheckInDecisionStatus, string> = {
  proposed: "Pending",
  accepted: "Accepted",
  edited: "Edited",
  skipped: "Skipped",
  held: "Held",
};

export const CHECK_IN_RECOMMENDATION_LABELS: Record<
  CheckInRecommendation,
  string
> = {
  adjust: "Adjust target",
  maintain: "Keep target",
  hold: "Hold target",
  manual: "Manual target",
};

export const SAFETY_ADJUSTMENT_LABELS: Record<SafetyAdjustmentCode, string> = {
  rate_capped: "Weekly pace capped",
  weekly_step_clamped: "Weekly step bounded",
  calorie_floor_applied: "Calorie floor applied",
  calorie_ceiling_applied: "Calorie ceiling applied",
  macro_floor_adjusted: "Essential macro floor adjusted",
  day_distribution_floor_clamped: "Low-day floor clamped",
};

export const INTAKE_SOURCE_LABELS: Record<IntakeEvidenceSource, string> = {
  cubby_diary: "Cubby diary",
  historical_import: "Historical import",
  fasting: "Intentional fasting",
};

export const WEIGHT_SOURCE_LABELS: Record<WeightEvidenceSource, string> = {
  health_archive: "Apple Health",
  historical_import: "Historical import",
};

export function hasImportedHistoryContext(
  overview: CoachingOverviewOut,
): boolean {
  if (overview.historySummary.hasHistoricalData) return true;
  if (overview.program?.cutoverDate != null) return true;
  return overview.series.some(
    (day) =>
      day.benchmarks != null &&
      (day.benchmarks.trendWeightKg != null ||
        day.benchmarks.expenditureKcal != null ||
        day.benchmarks.historicalTargetKcal != null),
  );
}

export interface WindowCoverageSummary {
  windowDays: number;
  validIntakeDays: number;
  fastingDays: number;
  partialOrUncertainDays: number;
  untrackedDays: number;
  weighInDays: number;
  earlyHalfWeighIns: number;
  recentHalfWeighIns: number;
  diaryDays: number;
  historicalIntakeDays: number;
  healthWeightDays: number;
  historicalWeightDays: number;
}

export function summarizeWindowCoverage(
  series: readonly CoachingDailyStateOut[],
  windowLength = 14,
): WindowCoverageSummary {
  const slice = series.slice(-windowLength);
  const split = Math.floor(slice.length / 2);
  const summary: WindowCoverageSummary = {
    windowDays: slice.length,
    validIntakeDays: 0,
    fastingDays: 0,
    partialOrUncertainDays: 0,
    untrackedDays: 0,
    weighInDays: 0,
    earlyHalfWeighIns: 0,
    recentHalfWeighIns: 0,
    diaryDays: 0,
    historicalIntakeDays: 0,
    healthWeightDays: 0,
    historicalWeightDays: 0,
  };

  for (let i = 0; i < slice.length; i++) {
    const day = slice[i]!;
    if (
      (day.dayCompleteness === "complete" ||
        day.dayCompleteness === "fasting") &&
      day.intakeKcal != null
    ) {
      summary.validIntakeDays++;
    }
    if (day.dayCompleteness === "fasting") summary.fastingDays++;
    else if (
      day.dayCompleteness === "partial" ||
      day.dayCompleteness === "uncertain"
    ) {
      summary.partialOrUncertainDays++;
    } else if (day.dayCompleteness === "untracked") {
      summary.untrackedDays++;
    }

    if (day.intakeSource === "cubby_diary") summary.diaryDays++;
    else if (day.intakeSource === "historical_import") {
      summary.historicalIntakeDays++;
    }

    if (day.scaleWeightKg != null) {
      summary.weighInDays++;
      if (i < split) summary.earlyHalfWeighIns++;
      else summary.recentHalfWeighIns++;
      if (day.weightSource === "health_archive") summary.healthWeightDays++;
      else if (day.weightSource === "historical_import") {
        summary.historicalWeightDays++;
      }
    }
  }

  return summary;
}

interface ReplayComparisonRow {
  date: string;
  computedTrendKg: number | null;
  importedTrendKg: number | null;
  trendDeltaKg: number | null;
  trendSource: string | null;
  computedExpenditureKcal: number | null;
  importedExpenditureKcal: number | null;
  expenditureDeltaKcal: number | null;
  expenditureSource: string | null;
  historicalTargetKcal: number | null;
  historicalTargetSource: string | null;
}

export interface ReplayComparisonSummary {
  rows: ReplayComparisonRow[];
  trendPairedCount: number;
  trendMeanDeltaKg: number | null;
  trendMaeKg: number | null;
  trendMaxAbsDeltaKg: number | null;
  expenditurePairedCount: number;
  expenditureMeanDeltaKcal: number | null;
  expenditureMaeKcal: number | null;
  expenditureMaxAbsDeltaKcal: number | null;
  targetSnapshotDays: number;
  sources: string[];
}

export function summarizeReplayComparison(
  series: readonly CoachingDailyStateOut[],
): ReplayComparisonSummary {
  const rows: ReplayComparisonRow[] = [];
  const sourceSet = new Set<string>();

  let trendSignedSum = 0;
  let trendAbsSum = 0;
  let trendMaxAbs = 0;
  let trendPairedCount = 0;

  let expSignedSum = 0;
  let expAbsSum = 0;
  let expMaxAbs = 0;
  let expenditurePairedCount = 0;

  let targetSnapshotDays = 0;

  for (const day of series) {
    const b = day.benchmarks;
    if (!b) continue;
    const hasAny =
      b.trendWeightKg != null ||
      b.expenditureKcal != null ||
      b.historicalTargetKcal != null;
    if (!hasAny) continue;

    if (b.trendSource) sourceSet.add(b.trendSource);
    if (b.expenditureSource) sourceSet.add(b.expenditureSource);
    if (b.historicalTargetSource) sourceSet.add(b.historicalTargetSource);

    const trendDeltaKg =
      day.trendWeightKg != null && b.trendWeightKg != null
        ? day.trendWeightKg - b.trendWeightKg
        : null;
    if (trendDeltaKg != null) {
      trendPairedCount++;
      trendSignedSum += trendDeltaKg;
      const abs = Math.abs(trendDeltaKg);
      trendAbsSum += abs;
      if (abs > trendMaxAbs) trendMaxAbs = abs;
    }

    const expenditureDeltaKcal =
      day.expenditureKcal != null && b.expenditureKcal != null
        ? day.expenditureKcal - b.expenditureKcal
        : null;
    if (expenditureDeltaKcal != null) {
      expenditurePairedCount++;
      expSignedSum += expenditureDeltaKcal;
      const abs = Math.abs(expenditureDeltaKcal);
      expAbsSum += abs;
      if (abs > expMaxAbs) expMaxAbs = abs;
    }

    if (b.historicalTargetKcal != null) targetSnapshotDays++;

    rows.push({
      date: day.date,
      computedTrendKg: day.trendWeightKg,
      importedTrendKg: b.trendWeightKg,
      trendDeltaKg,
      trendSource: b.trendSource,
      computedExpenditureKcal: day.expenditureKcal,
      importedExpenditureKcal: b.expenditureKcal,
      expenditureDeltaKcal,
      expenditureSource: b.expenditureSource,
      historicalTargetKcal: b.historicalTargetKcal,
      historicalTargetSource: b.historicalTargetSource,
    });
  }

  return {
    rows: rows.reverse(),
    trendPairedCount,
    trendMeanDeltaKg:
      trendPairedCount > 0 ? trendSignedSum / trendPairedCount : null,
    trendMaeKg: trendPairedCount > 0 ? trendAbsSum / trendPairedCount : null,
    trendMaxAbsDeltaKg: trendPairedCount > 0 ? trendMaxAbs : null,
    expenditurePairedCount,
    expenditureMeanDeltaKcal:
      expenditurePairedCount > 0 ? expSignedSum / expenditurePairedCount : null,
    expenditureMaeKcal:
      expenditurePairedCount > 0 ? expAbsSum / expenditurePairedCount : null,
    expenditureMaxAbsDeltaKcal: expenditurePairedCount > 0 ? expMaxAbs : null,
    targetSnapshotDays,
    sources: [...sourceSet].sort((a, b) => a.localeCompare(b)),
  };
}

export type ReadinessCheckStatus = "ready" | "attention" | "optional";

interface SwitchReadinessItem {
  key: string;
  label: string;
  status: ReadinessCheckStatus;
  detail: string;
}

export interface SwitchReadinessAssessment {
  overall: "ready" | "in_progress" | "setup_needed";
  readyRequiredCount: number;
  totalRequiredCount: number;
  items: SwitchReadinessItem[];
}

export function evaluateSwitchReadiness(
  overview: CoachingOverviewOut,
  options: { healthConnected?: boolean | null; unit?: WeightUnit } = {},
): SwitchReadinessAssessment {
  const unit = options.unit ?? "kg";
  const coverage = summarizeWindowCoverage(overview.series, 14);
  const replay = summarizeReplayComparison(overview.series);
  const latest = overview.latestState;
  const program = overview.program;

  const hasProgram = program != null;
  const weightReady =
    coverage.weighInDays >= 3 &&
    coverage.earlyHalfWeighIns > 0 &&
    coverage.recentHalfWeighIns > 0;
  const intakeReady =
    coverage.validIntakeDays >= 8 && coverage.partialOrUncertainDays < 4;
  const reviewsClear = overview.uncertainDays.length === 0;
  const adaptiveStable =
    program?.coachingMode === "manual"
      ? true
      : latest != null &&
        !latest.isHeld &&
        (latest.confidence === "medium" || latest.confidence === "high");

  const items: SwitchReadinessItem[] = [
    {
      key: "program",
      label: "Per-member program configured",
      status: hasProgram ? "ready" : "attention",
      detail: hasProgram
        ? `${GOAL_KIND_LABELS[program.goalKind]} · ${COACHING_MODE_LABELS[program.coachingMode]} mode · ${weekdayLabelFromIndex(program.checkInWeekday)} check-ins.`
        : "Set this member’s goal, pace, protein target, and weekday/weekend distribution.",
    },
    {
      key: "weight_stream",
      label: "Recent scale weight cadence",
      status: weightReady ? "ready" : "attention",
      detail: weightReady
        ? `${coverage.weighInDays} weigh-ins across the last 14 days (${coverage.healthWeightDays} Apple Health, ${coverage.historicalWeightDays} imported). Does not wait for full archive backfill.`
        : `${coverage.weighInDays}/3 recent weigh-ins spanning both halves of the last 14 days.${options.healthConnected === false ? " Connect Apple Health on iPhone for automatic InBody scale reads." : ""}`,
    },
    {
      key: "intake_stream",
      label: "Recent complete intake logging",
      status: intakeReady ? "ready" : "attention",
      detail: intakeReady
        ? `${coverage.validIntakeDays}/14 complete or fasting days (${coverage.diaryDays} Cubby diary, ${coverage.historicalIntakeDays} imported).`
        : `${coverage.validIntakeDays}/8 required complete or fasting intake days in the last 14 days (${coverage.partialOrUncertainDays} partial/uncertain).`,
    },
    {
      key: "uncertain_days",
      label: "Uncertain days resolved",
      status: reviewsClear ? "ready" : "attention",
      detail: reviewsClear
        ? "No unreviewed uncertain days in the current check-in window."
        : `${overview.uncertainDays.length} uncertain ${overview.uncertainDays.length === 1 ? "day needs" : "days need"} owner classification.`,
    },
    {
      key: "expenditure_stability",
      label:
        program?.coachingMode === "manual"
          ? "Manual target mode"
          : "Adaptive expenditure active",
      status: adaptiveStable ? "ready" : "attention",
      detail:
        program?.coachingMode === "manual"
          ? "Manual mode is selected; adaptive updates stay paused by choice."
          : adaptiveStable && latest?.expenditureKcal != null
            ? `${formatKcal(latest.expenditureKcal)}/day (±${formatCount(Math.round(latest.expenditureUncertaintyKcal ?? 0))} kcal · ${CONFIDENCE_LABELS[latest.confidence]}).`
            : latest?.holdReason
              ? HOLD_REASON_DETAILS[latest.holdReason]
              : "Waiting for enough recent intake and scale weight to establish an adaptive estimate.",
    },
    {
      key: "replay_benchmarks",
      label: "Historical benchmark replay (optional)",
      status:
        replay.trendPairedCount > 0 || replay.expenditurePairedCount > 0
          ? "ready"
          : "optional",
      detail:
        replay.trendPairedCount > 0 || replay.expenditurePairedCount > 0
          ? `${replay.trendPairedCount} trend days (MAE ${formatWeight(replay.trendMaeKg, unit, 2)}) and ${replay.expenditurePairedCount} expenditure days (MAE ${formatKcal(replay.expenditureMaeKcal)}).`
          : "Not required to switch. Optional historical benchmarks can be replayed via authorized MCP batches to compare before cutting over.",
    },
    {
      key: "cutover_date",
      label: "Independent cutover date (optional)",
      status: program?.cutoverDate ? "ready" : "optional",
      detail: program?.cutoverDate
        ? `Set to ${program.cutoverDate}. Before cutover uses historical intake first; on/after uses Cubby diary first. Independent of other household members.`
        : "Not set — defaults to Cubby diary first, falling back to imported history without summing sources. Each member sets their own cutover independently.",
    },
  ];

  const requiredItems = items.filter((item) => item.status !== "optional");
  const readyRequiredCount = requiredItems.filter(
    (item) => item.status === "ready",
  ).length;
  const totalRequiredCount = requiredItems.length;

  const overall: SwitchReadinessAssessment["overall"] = !hasProgram
    ? "setup_needed"
    : readyRequiredCount === totalRequiredCount
      ? "ready"
      : "in_progress";

  return {
    overall,
    readyRequiredCount,
    totalRequiredCount,
    items,
  };
}
