import {
  CHECK_IN_RECOMMENDATION_LABELS,
  CHECK_IN_STATUS_LABELS,
  COACHING_MODE_LABELS,
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  DAY_OF_WEEK_LABELS,
  DAY_REVIEW_REASON_LABELS,
  EXPENDITURE_STATUS_LABELS,
  GOAL_KIND_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  SAFETY_ADJUSTMENT_LABELS,
  WEIGHT_SOURCE_LABELS,
  type CheckInDecisionStatus,
  type CheckInProposalSnapshot,
  type CoachingCheckInPresentation,
  type CoachingConfidence,
  type CoachingDailyStateOut,
  type CoachingExpenditureStatus,
  type CoachingOverviewOut,
  type CoachingOverviewPresentation,
  type CoachingUpdateBreakdown,
  type CompletenessSource,
  type DayCalorieDistribution,
  type DayCompletenessKind,
} from "@cubby/schemas/coaching";

import { BODY_WEIGHT_UNIT } from "~/lib/body-weight";
import {
  formatKcal,
  formatResumeCriterionCounts,
  formatWeight,
  weekdayLabelFromIndex,
} from "~/lib/coaching-format";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal } from "~/lib/number-format";

export { formatResumeCriterionCounts };

const MODEL_MARGIN_NOTE =
  "The model margin follows fixed rules about recent days, weigh-ins and estimated foods. It is not a probability.";
const POINT_INTAKE_NOTE =
  "The estimate reads one calorie figure per day and leaves out partial and untracked days.";
const DEFAULT_HOLD_REASON = "Keeping your current estimate steady.";

type Tone = "positive" | "warning" | "neutral";
const CONFIDENCE_TONE: Record<CoachingConfidence, Tone> = {
  high: "positive",
  medium: "neutral",
  low: "warning",
  none: "warning",
};
const COMPLETENESS_TONE: Record<DayCompletenessKind, Tone> = {
  complete: "positive",
  partial: "warning",
  uncertain: "warning",
  fasting: "neutral",
  untracked: "neutral",
};
const COMPLETENESS_SOURCE_LABEL: Record<CompletenessSource, string> = {
  inferred: "Inferred",
  member_review: "Reviewed",
  historical_import: "Imported",
};
const RECOMMENDATION_TONE: Record<
  CheckInProposalSnapshot["recommendation"],
  Tone
> = {
  adjust: "positive",
  maintain: "positive",
  hold: "warning",
  manual: "neutral",
};
const CHECK_IN_STATUS_TONE: Record<CheckInDecisionStatus, Tone> = {
  accepted: "positive",
  proposed: "warning",
  held: "warning",
  edited: "neutral",
  skipped: "neutral",
};

const fixedWeight = (kg: number | null | undefined): string =>
  formatWeight(kg, 1, { fixed: true });
const signedWeightDelta = (kg: number | null | undefined): string =>
  formatWeight(kg, 2, { fixed: true, signed: true });
const weightVelocity = (kgPerWeek: number | null | undefined): string =>
  formatWeight(kgPerWeek, 2, { fixed: true, signed: true, suffix: "/wk" });
const macroGrams = (value: number | null | undefined): string =>
  value == null || !Number.isFinite(value)
    ? "—"
    : `${formatCount(Math.round(value), 0)} g`;
const modelMargin = (kcal: number): string =>
  `model margin ±${formatKcal(kcal)}`;
const holdBadge = (reason: CheckInProposalSnapshot["holdReason"]): string =>
  reason ? `Paused · ${HOLD_REASON_LABELS[reason]}` : "Paused";

export function formatDistributionSummary(
  distribution: DayCalorieDistribution,
): string {
  if (distribution.mode === "even") return "Even every day";
  if (distribution.mode === "custom") return "Custom daily split";
  const shift = distribution.weekendShiftPct ?? 0;
  const days = (distribution.weekendDays ?? ["sat", "sun"])
    .map((day) => DAY_OF_WEEK_LABELS[day] ?? day)
    .join(", ");
  return `${shift > 0 ? "+" : ""}${formatCount(Math.round(shift), 0)}% on ${days}`;
}

function formatExpenditureCaption(
  status: CoachingExpenditureStatus,
  updatedOn: string | null,
  state: CoachingDailyStateOut | null,
): string {
  if (status === "none" || status === "initial_baseline")
    return EXPENDITURE_STATUS_LABELS[status];
  const date = updatedOn ? formatCalendarDay(updatedOn, "dateShort") : null;
  if (status === "held") {
    return ["Paused", date && `Last updated ${date}`]
      .filter(Boolean)
      .join(" · ");
  }
  const updated = date ? `Updated ${date}` : "Active";
  if (!state) return updated;
  return [
    updated,
    CONFIDENCE_LABELS[state.confidence],
    state.expenditureUncertaintyKcal != null &&
      modelMargin(state.expenditureUncertaintyKcal),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatCoachingUpdateExplanation(
  update: CoachingUpdateBreakdown,
): string {
  const days = update.windowDays === 1 ? "1 day" : `${update.windowDays} days`;
  const storage = update.impliedDailyStorageKcal;
  const storageDetail =
    storage > 0
      ? `the body stored about ${formatKcal(storage)}/day`
      : storage < 0
        ? `the body drew about ${formatKcal(-storage)}/day from stored energy`
        : "there was no estimated change in stored energy";
  return (
    `Intake averaged ${formatKcal(update.meanValidIntakeKcal)}/day on complete or fasting days. ` +
    `Trend weight changed by ${signedWeightDelta(update.trendWeightDeltaKg)} over ${days}, suggesting ${storageDetail}. ` +
    `That put estimated energy use at ${formatKcal(update.observedTdeeKcal)}/day. ` +
    `After smoothing, the expenditure estimate changed by ${formatKcal(update.appliedDeltaKcal, { signed: true })}/day.`
  );
}

export function buildCoachingCheckInPresentation(
  proposal: CheckInProposalSnapshot,
  status: CheckInDecisionStatus | null = null,
): CoachingCheckInPresentation {
  const holdDetail = proposal.explanationSteps.find(
    (step) => step.key === "hold_reason",
  )?.detail;
  return {
    recommendationLabel:
      CHECK_IN_RECOMMENDATION_LABELS[proposal.recommendation],
    recommendationTone: RECOMMENDATION_TONE[proposal.recommendation],
    statusLabel: status ? CHECK_IN_STATUS_LABELS[status] : null,
    statusTone: status ? CHECK_IN_STATUS_TONE[status] : null,
    safetyAdjustmentLabels: proposal.safetyAdjustments.map(
      (code) => SAFETY_ADJUSTMENT_LABELS[code],
    ),
    holdReasonLabel: proposal.isHeld
      ? (holdDetail ??
        (proposal.holdReason
          ? HOLD_REASON_LABELS[proposal.holdReason]
          : DEFAULT_HOLD_REASON))
      : null,
    holdBadgeLabel: proposal.isHeld ? holdBadge(proposal.holdReason) : null,
    confidenceLabel: CONFIDENCE_LABELS[proposal.confidence],
    confidenceDetail: CONFIDENCE_DETAILS[proposal.confidence],
    confidenceTone: CONFIDENCE_TONE[proposal.confidence],
    previousTargetLabel: formatKcal(proposal.previousTargetKcal),
    proposedTargetLabel: formatKcal(proposal.proposedTargetKcal),
    deltaLabel: formatKcal(proposal.deltaKcal, { signed: true }),
    trendWeightLabel: fixedWeight(proposal.trendWeightKg),
    velocityLabel: weightVelocity(proposal.weightVelocityKgPerWeek),
    expenditureLabel: formatKcal(proposal.expenditureKcal),
    windowRangeLabel: `${formatCalendarDay(proposal.windowFrom, "monthDay")} – ${formatCalendarDay(proposal.windowTo, "monthDay")}`,
  };
}

function buildProgramPresentation(
  program: NonNullable<CoachingOverviewOut["program"]>,
): NonNullable<CoachingOverviewPresentation["program"]> {
  return {
    goalLabel: GOAL_KIND_LABELS[program.goalKind],
    coachingModeLabel: COACHING_MODE_LABELS[program.coachingMode],
    proteinTargetSummary:
      program.proteinTargetMode === "g_per_kg"
        ? `${formatDecimal(program.proteinTargetValue, 2)} g/kg`
        : `${formatCount(Math.round(program.proteinTargetValue), 0)} g fixed`,
    distributionSummary: formatDistributionSummary(program.dayDistribution),
    checkInWeekdayName: weekdayLabelFromIndex(
      program.checkInWeekday,
      `Day ${program.checkInWeekday}`,
    ),
    targetWeightLabel: fixedWeight(program.targetWeightKg),
    weeklyRateLabel: `${formatDecimal(program.weeklyRatePct, 1)}%`,
    activeTargetLabel: formatKcal(program.activeTargetKcal),
  };
}

function buildLatestStatePresentation(
  latest: CoachingDailyStateOut,
): NonNullable<CoachingOverviewPresentation["latestState"]> {
  return {
    scaleWeightLabel: fixedWeight(latest.scaleWeightKg),
    trendWeightLabel: fixedWeight(latest.trendWeightKg),
    velocityLabel: weightVelocity(latest.weightVelocityKgPerWeek),
    expenditureLabel: formatKcal(latest.expenditureKcal),
    intakeKcalLabel: formatKcal(latest.intakeKcal),
    completenessLabel: COMPLETENESS_LABELS[latest.dayCompleteness],
    completenessTone: COMPLETENESS_TONE[latest.dayCompleteness],
    completenessSourceLabel:
      COMPLETENESS_SOURCE_LABEL[latest.completenessSource],
    intakeSourceLabel: latest.intakeSource
      ? INTAKE_SOURCE_LABELS[latest.intakeSource]
      : "None",
    weightSourceLabel: latest.weightSource
      ? WEIGHT_SOURCE_LABELS[latest.weightSource]
      : "None",
  };
}

function hasImportedHistory(
  overview: Omit<CoachingOverviewOut, "presentation">,
): boolean {
  return (
    overview.historySummary.hasHistoricalData ||
    overview.program?.cutoverDate != null ||
    overview.series.some(
      ({ benchmarks: b }) =>
        b != null &&
        (b.trendWeightKg != null ||
          b.expenditureKcal != null ||
          b.historicalTargetKcal != null),
    )
  );
}

/**
 * Pure server builder replacing Swift's `CoachingFormatting` & Web's
 * `coaching-model` formatting helpers.
 */
export function buildCoachingOverviewPresentation(
  overview: Omit<CoachingOverviewOut, "presentation">,
): CoachingOverviewPresentation {
  const { latestState: latest, program, todayTarget } = overview;
  const holdReason = latest?.isHeld ? latest.holdReason : null;

  return {
    weightUnitLabel: BODY_WEIGHT_UNIT,
    hasImportedHistoryContext: hasImportedHistory(overview),
    expenditureCaption: formatExpenditureCaption(
      overview.expenditureStatus,
      overview.lastExpenditureUpdateDate,
      latest,
    ),
    modelMarginLabel:
      latest?.expenditureUncertaintyKcal != null
        ? modelMargin(latest.expenditureUncertaintyKcal)
        : null,
    modelMarginNote: MODEL_MARGIN_NOTE,
    pointIntakeNote: POINT_INTAKE_NOTE,
    updateExplanation: overview.latestUpdateBreakdown
      ? formatCoachingUpdateExplanation(overview.latestUpdateBreakdown)
      : null,
    holdReasonLabel: latest?.isHeld
      ? holdReason
        ? HOLD_REASON_LABELS[holdReason]
        : DEFAULT_HOLD_REASON
      : null,
    holdBadgeLabel: latest?.isHeld ? holdBadge(holdReason) : null,
    confidenceLabel: latest ? CONFIDENCE_LABELS[latest.confidence] : null,
    confidenceDetail: latest ? CONFIDENCE_DETAILS[latest.confidence] : null,
    confidenceTone: latest ? CONFIDENCE_TONE[latest.confidence] : null,
    program: program ? buildProgramPresentation(program) : null,
    todayTarget: todayTarget
      ? {
          kcalLabel: formatKcal(todayTarget.kcal),
          proteinLabel: macroGrams(todayTarget.proteinG),
          carbsLabel: macroGrams(todayTarget.carbsG),
          fatLabel: macroGrams(todayTarget.fatG),
        }
      : null,
    latestState: latest ? buildLatestStatePresentation(latest) : null,
    resumeCriteriaCounts: Object.fromEntries(
      overview.resumeCriteria.map((c) => [
        c.code,
        formatResumeCriterionCounts(c),
      ]),
    ),
    uncertainDays: overview.uncertainDays.map((day) => ({
      date: day.date,
      completenessLabel: COMPLETENESS_LABELS[day.completeness],
      completenessTone: COMPLETENESS_TONE[day.completeness],
      reviewReasonLabel: day.reason
        ? DAY_REVIEW_REASON_LABELS[day.reason]
        : null,
      loggedKcalLabel: formatKcal(day.loggedKcal),
    })),
    pendingCheckIn: overview.pendingCheckIn
      ? buildCoachingCheckInPresentation(overview.pendingCheckIn, "proposed")
      : null,
    recentCheckIns: overview.recentCheckIns.map((c) => ({
      checkInDate: c.checkInDate,
      ...buildCoachingCheckInPresentation(c.proposal, c.status),
    })),
  };
}

export const attachCoachingOverviewPresentation = (
  overview: Omit<CoachingOverviewOut, "presentation">,
): CoachingOverviewOut => ({
  ...overview,
  presentation: buildCoachingOverviewPresentation(overview),
});
