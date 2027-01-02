import {
  CHECK_IN_RECOMMENDATION_LABELS,
  CHECK_IN_STATUS_LABELS,
  COACHING_MODE_LABELS,
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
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
  type CoachingResumeCriterion,
  type CoachingUpdateBreakdown,
  type CompletenessSource,
  type DayCalorieDistribution,
  type DayCompletenessKind,
  type ProteinTargetMode,
} from "@cubby/schemas/coaching";

import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal } from "~/lib/number-format";

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const WEEKDAY_SHORT: Record<string, string> = {
  sun: "Sun",
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
};

const MODEL_MARGIN_NOTE =
  "The model margin follows fixed rules about recent days, weigh-ins and estimated foods. It is not a probability.";

const POINT_INTAKE_NOTE =
  "The estimate reads one calorie figure per day and leaves out partial and untracked days.";

type Tone = "positive" | "warning" | "neutral";

function formatCoachingWeight(kg: number | null | undefined): string {
  if (kg == null || !Number.isFinite(kg)) return "—";
  return `${formatDecimal(kgToLb(kg), 1)} ${BODY_WEIGHT_UNIT}`;
}

function formatCoachingSignedWeightDelta(
  kg: number | null | undefined,
  suffix = "",
): string {
  if (kg == null || !Number.isFinite(kg)) return "—";
  const value = Math.round(kgToLb(kg) * 100) / 100;
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatDecimal(value, 2)} ${BODY_WEIGHT_UNIT}${suffix}`;
}

function formatCoachingVelocity(kgPerWeek: number | null | undefined): string {
  return formatCoachingSignedWeightDelta(kgPerWeek, "/wk");
}

function formatCoachingKcal(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${formatCount(Math.round(value), 0)} kcal`;
}

function formatCoachingSignedKcal(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value);
  if (rounded === 0) return "0 kcal";
  const sign = rounded > 0 ? "+" : "-";
  return `${sign}${formatCount(Math.abs(rounded), 0)} kcal`;
}

function formatCoachingGrams(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${formatCount(Math.round(value), 0)} g`;
}

function formatProteinTargetSummary(
  mode: ProteinTargetMode,
  value: number,
): string {
  return mode === "g_per_kg"
    ? `${formatDecimal(value, 2)} g/kg`
    : `${formatCount(Math.round(value), 0)} g fixed`;
}

export function formatDistributionSummary(
  distribution: DayCalorieDistribution,
): string {
  if (distribution.mode === "even") return "Even every day";
  if (distribution.mode === "custom") return "Custom daily split";
  const shift = distribution.weekendShiftPct ?? 0;
  const sign = shift > 0 ? "+" : "";
  const days = (distribution.weekendDays ?? ["sat", "sun"])
    .map((day) => WEEKDAY_SHORT[day] ?? day)
    .join(", ");
  return `${sign}${formatCount(Math.round(shift), 0)}% on ${days}`;
}

function formatModelMargin(kcalPerDay: number): string {
  return `model margin ±${formatCoachingKcal(kcalPerDay)}`;
}

function formatCoachingExpenditureCaption(params: {
  status: CoachingExpenditureStatus;
  updatedOn: string | null;
  state: CoachingDailyStateOut | null;
}): string {
  if (params.status === "none" || params.status === "initial_baseline") {
    return EXPENDITURE_STATUS_LABELS[params.status];
  }
  if (params.status === "held") {
    return [
      "Paused",
      params.updatedOn
        ? `Last updated ${formatCalendarDay(params.updatedOn, "dateShort")}`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const updated = params.updatedOn
    ? `Updated ${formatCalendarDay(params.updatedOn, "dateShort")}`
    : "Active";
  if (!params.state) return updated;
  const margin =
    params.state.expenditureUncertaintyKcal != null
      ? formatModelMargin(params.state.expenditureUncertaintyKcal)
      : null;
  return [updated, CONFIDENCE_LABELS[params.state.confidence], margin]
    .filter(Boolean)
    .join(" · ");
}

export function formatCoachingUpdateExplanation(
  update: CoachingUpdateBreakdown,
): string {
  const change = formatCoachingSignedWeightDelta(update.trendWeightDeltaKg);
  const dayCount =
    update.windowDays === 1 ? "1 day" : `${update.windowDays} days`;
  const storage = update.impliedDailyStorageKcal;
  const storageDetail =
    storage > 0
      ? `the body stored about ${formatCoachingKcal(storage)}/day`
      : storage < 0
        ? `the body drew about ${formatCoachingKcal(-storage)}/day from stored energy`
        : "there was no estimated change in stored energy";
  return (
    `Intake averaged ${formatCoachingKcal(update.meanValidIntakeKcal)}/day on complete or fasting days. ` +
    `Trend weight changed by ${change} over ${dayCount}, suggesting ${storageDetail}. ` +
    `That put estimated energy use at ${formatCoachingKcal(update.observedTdeeKcal)}/day. ` +
    `After smoothing, the expenditure estimate changed by ${formatCoachingSignedKcal(update.appliedDeltaKcal)}/day.`
  );
}

export function formatResumeCriterionCounts(
  criterion: CoachingResumeCriterion,
): string {
  if (
    criterion.code === "partial_days" ||
    criterion.code === "intake_recency" ||
    criterion.code === "weigh_in_recency"
  ) {
    return `${criterion.current} / ${criterion.required} maximum`;
  }
  return `${criterion.current} / ${criterion.required} minimum`;
}

function confidenceTone(confidence: CoachingConfidence): Tone {
  if (confidence === "high") return "positive";
  if (confidence === "medium") return "neutral";
  return "warning";
}

function completenessTone(kind: DayCompletenessKind): Tone {
  if (kind === "complete") return "positive";
  if (kind === "partial" || kind === "uncertain") return "warning";
  return "neutral";
}

function completenessSourceLabel(source: CompletenessSource): string {
  if (source === "inferred") return "Inferred";
  if (source === "member_review") return "Reviewed";
  return "Imported";
}

function recommendationTone(
  rec: CheckInProposalSnapshot["recommendation"],
): Tone {
  if (rec === "adjust" || rec === "maintain") return "positive";
  if (rec === "hold") return "warning";
  return "neutral";
}

function checkInStatusTone(status: CheckInDecisionStatus): Tone {
  if (status === "accepted") return "positive";
  if (status === "proposed" || status === "held") return "warning";
  return "neutral";
}

function holdBadgeLabel(
  reason: CheckInProposalSnapshot["holdReason"],
): string | null {
  if (!reason) return null;
  const label = HOLD_REASON_LABELS[reason];
  return `Paused · ${label}`;
}

export function buildCoachingCheckInPresentation(
  proposal: CheckInProposalSnapshot,
  status: CheckInDecisionStatus | null = null,
): CoachingCheckInPresentation {
  const holdStepDetail =
    proposal.explanationSteps.find((step) => step.key === "hold_reason")
      ?.detail ?? null;
  const holdReasonLabel = proposal.isHeld
    ? (holdStepDetail ??
      (proposal.holdReason
        ? HOLD_REASON_LABELS[proposal.holdReason]
        : "Keeping your current estimate steady."))
    : null;
  return {
    recommendationLabel:
      CHECK_IN_RECOMMENDATION_LABELS[proposal.recommendation],
    recommendationTone: recommendationTone(proposal.recommendation),
    statusLabel: status ? CHECK_IN_STATUS_LABELS[status] : null,
    statusTone: status ? checkInStatusTone(status) : null,
    safetyAdjustmentLabels: proposal.safetyAdjustments.map(
      (code) => SAFETY_ADJUSTMENT_LABELS[code],
    ),
    holdReasonLabel,
    holdBadgeLabel: proposal.isHeld
      ? (holdBadgeLabel(proposal.holdReason) ?? "Paused")
      : null,
    confidenceLabel: CONFIDENCE_LABELS[proposal.confidence],
    confidenceDetail: CONFIDENCE_DETAILS[proposal.confidence],
    confidenceTone: confidenceTone(proposal.confidence),
    previousTargetLabel: formatCoachingKcal(proposal.previousTargetKcal),
    proposedTargetLabel: formatCoachingKcal(proposal.proposedTargetKcal),
    deltaLabel: formatCoachingSignedKcal(proposal.deltaKcal),
    trendWeightLabel: formatCoachingWeight(proposal.trendWeightKg),
    velocityLabel: formatCoachingVelocity(proposal.weightVelocityKgPerWeek),
    expenditureLabel: formatCoachingKcal(proposal.expenditureKcal),
    windowRangeLabel: `${formatCalendarDay(proposal.windowFrom, "monthDay")} – ${formatCalendarDay(proposal.windowTo, "monthDay")}`,
  };
}

/**
 * Pure server builder replacing Swift's `CoachingFormatting` & Web's
 * `coaching-model` formatting helpers.
 */
export function buildCoachingOverviewPresentation(
  overview: Omit<CoachingOverviewOut, "presentation">,
): CoachingOverviewPresentation {
  const hasImportedHistoryContext =
    overview.historySummary.hasHistoricalData ||
    overview.program?.cutoverDate != null ||
    overview.series.some(
      (day) =>
        day.benchmarks != null &&
        (day.benchmarks.trendWeightKg != null ||
          day.benchmarks.expenditureKcal != null ||
          day.benchmarks.historicalTargetKcal != null),
    );
  const latest = overview.latestState;
  const holdReason = latest?.isHeld ? latest.holdReason : null;
  const resumeCriteriaCounts = Object.fromEntries(
    overview.resumeCriteria.map((criterion) => [
      criterion.code,
      formatResumeCriterionCounts(criterion),
    ]),
  );

  return {
    weightUnitLabel: BODY_WEIGHT_UNIT,
    hasImportedHistoryContext,
    expenditureCaption: formatCoachingExpenditureCaption({
      status: overview.expenditureStatus,
      updatedOn: overview.lastExpenditureUpdateDate,
      state: latest,
    }),
    modelMarginLabel:
      latest?.expenditureUncertaintyKcal != null
        ? formatModelMargin(latest.expenditureUncertaintyKcal)
        : null,
    modelMarginNote: MODEL_MARGIN_NOTE,
    pointIntakeNote: POINT_INTAKE_NOTE,
    updateExplanation: overview.latestUpdateBreakdown
      ? formatCoachingUpdateExplanation(overview.latestUpdateBreakdown)
      : null,
    holdReasonLabel: latest?.isHeld
      ? holdReason
        ? HOLD_REASON_LABELS[holdReason]
        : "Keeping your current estimate steady."
      : null,
    holdBadgeLabel: latest?.isHeld
      ? (holdBadgeLabel(holdReason) ?? "Paused")
      : null,
    confidenceLabel: latest ? CONFIDENCE_LABELS[latest.confidence] : null,
    confidenceDetail: latest ? CONFIDENCE_DETAILS[latest.confidence] : null,
    confidenceTone: latest ? confidenceTone(latest.confidence) : null,
    program: overview.program
      ? {
          goalLabel: GOAL_KIND_LABELS[overview.program.goalKind],
          coachingModeLabel:
            COACHING_MODE_LABELS[overview.program.coachingMode],
          proteinTargetSummary: formatProteinTargetSummary(
            overview.program.proteinTargetMode,
            overview.program.proteinTargetValue,
          ),
          distributionSummary: formatDistributionSummary(
            overview.program.dayDistribution,
          ),
          checkInWeekdayName:
            WEEKDAY_NAMES[overview.program.checkInWeekday] ??
            `Day ${overview.program.checkInWeekday}`,
          targetWeightLabel: formatCoachingWeight(
            overview.program.targetWeightKg,
          ),
          weeklyRateLabel: `${formatDecimal(overview.program.weeklyRatePct, 1)}%`,
          activeTargetLabel: formatCoachingKcal(
            overview.program.activeTargetKcal,
          ),
        }
      : null,
    todayTarget: overview.todayTarget
      ? {
          kcalLabel: formatCoachingKcal(overview.todayTarget.kcal),
          proteinLabel: formatCoachingGrams(overview.todayTarget.proteinG),
          carbsLabel: formatCoachingGrams(overview.todayTarget.carbsG),
          fatLabel: formatCoachingGrams(overview.todayTarget.fatG),
        }
      : null,
    latestState: latest
      ? {
          scaleWeightLabel: formatCoachingWeight(latest.scaleWeightKg),
          trendWeightLabel: formatCoachingWeight(latest.trendWeightKg),
          velocityLabel: formatCoachingVelocity(latest.weightVelocityKgPerWeek),
          expenditureLabel: formatCoachingKcal(latest.expenditureKcal),
          intakeKcalLabel: formatCoachingKcal(latest.intakeKcal),
          completenessLabel: COMPLETENESS_LABELS[latest.dayCompleteness],
          completenessTone: completenessTone(latest.dayCompleteness),
          completenessSourceLabel: completenessSourceLabel(
            latest.completenessSource,
          ),
          intakeSourceLabel: latest.intakeSource
            ? INTAKE_SOURCE_LABELS[latest.intakeSource]
            : "None",
          weightSourceLabel: latest.weightSource
            ? WEIGHT_SOURCE_LABELS[latest.weightSource]
            : "None",
        }
      : null,
    resumeCriteriaCounts,
    uncertainDays: overview.uncertainDays.map((day) => ({
      date: day.date,
      completenessLabel: COMPLETENESS_LABELS[day.completeness],
      completenessTone: completenessTone(day.completeness),
      reviewReasonLabel: day.reason
        ? DAY_REVIEW_REASON_LABELS[day.reason]
        : null,
      loggedKcalLabel: formatCoachingKcal(day.loggedKcal),
    })),
    pendingCheckIn: overview.pendingCheckIn
      ? buildCoachingCheckInPresentation(overview.pendingCheckIn, "proposed")
      : null,
    recentCheckIns: overview.recentCheckIns.map((checkIn) => ({
      checkInDate: checkIn.checkInDate,
      ...buildCoachingCheckInPresentation(checkIn.proposal, checkIn.status),
    })),
  };
}

export function attachCoachingOverviewPresentation(
  overview: Omit<CoachingOverviewOut, "presentation">,
): CoachingOverviewOut {
  return {
    ...overview,
    presentation: buildCoachingOverviewPresentation(overview),
  };
}
