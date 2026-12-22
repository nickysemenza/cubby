import {
  COACHING_MODE_LABELS,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
  type CoachingReadiness,
  type CoachingReadinessItem,
  type CoachingReplayMetric,
  type CoachingReplaySummary,
  CONFIDENCE_LABELS,
  GOAL_KIND_LABELS,
} from "@cubby/schemas/coaching";

import {
  formatKcal,
  formatResumeCriterion,
  formatWeight,
  weekdayLabelFromIndex,
} from "~/lib/coaching-format";
import { formatCalendarDay } from "~/lib/date-format";

interface ReplayPair {
  date: string;
  computed: number;
  imported: number;
  source: string | null;
}

function summarizePairs(
  pairs: readonly ReplayPair[],
): CoachingReplayMetric | null {
  const latest = pairs.at(-1);
  if (!latest) return null;
  const deltas = pairs.map((pair) => pair.computed - pair.imported);
  const mean = (values: readonly number[]) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    pairedDays: pairs.length,
    latestDate: latest.date,
    latestComputed: latest.computed,
    latestImported: latest.imported,
    meanDelta: mean(deltas),
    meanAbsoluteDelta: mean(deltas.map(Math.abs)),
    latestSource: latest.source,
  };
}

/** Imported benchmarks against computed figures. Never feeds a target. */
export function summarizeReplay(
  series: readonly CoachingDailyStateOut[],
): CoachingReplaySummary {
  const trend: ReplayPair[] = [];
  const expenditure: ReplayPair[] = [];
  const sources = new Set<string>();
  let targetDays = 0;
  let latestTargetKcal: number | null = null;
  let latestTargetSource: string | null = null;
  for (const { date, benchmarks, ...day } of series) {
    if (!benchmarks) continue;
    if (benchmarks.trendWeightKg != null) {
      if (benchmarks.trendSource) sources.add(benchmarks.trendSource);
      if (day.trendWeightKg != null)
        trend.push({
          date,
          computed: day.trendWeightKg,
          imported: benchmarks.trendWeightKg,
          source: benchmarks.trendSource,
        });
    }
    if (benchmarks.expenditureKcal != null) {
      if (benchmarks.expenditureSource)
        sources.add(benchmarks.expenditureSource);
      if (day.expenditureKcal != null)
        expenditure.push({
          date,
          computed: day.expenditureKcal,
          imported: benchmarks.expenditureKcal,
          source: benchmarks.expenditureSource,
        });
    }
    if (benchmarks.historicalTargetKcal != null) {
      if (benchmarks.historicalTargetSource)
        sources.add(benchmarks.historicalTargetSource);
      targetDays += 1;
      latestTargetKcal = benchmarks.historicalTargetKcal;
      latestTargetSource = benchmarks.historicalTargetSource;
    }
  }
  return {
    trendWeightKg: summarizePairs(trend),
    expenditureKcal: summarizePairs(expenditure),
    targetDays,
    latestTargetKcal,
    latestTargetSource,
    sources: [...sources].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * One member's checklist for switching to Cubby coaching. Manual mode satisfies
 * only the adaptive check, and every unreviewed uncertain day blocks.
 */
export function evaluateReadiness(
  overview: Omit<CoachingOverviewOut, "readiness" | "replaySummary">,
  replay: CoachingReplaySummary,
  healthConnected: boolean,
): CoachingReadiness {
  const coverage = overview.coverageSummary;
  const unmet = overview.resumeCriteria.filter(
    (criterion) => !criterion.satisfied,
  );
  const weightCriterion = unmet.find((criterion) =>
    criterion.code.startsWith("weigh_in_"),
  );
  const intakeCriterion = unmet.find(
    (criterion) =>
      criterion.code === "valid_intake_days" ||
      criterion.code === "intake_recency" ||
      criterion.code === "partial_days",
  );
  const latest = overview.latestState;
  const program = overview.program;

  const hasProgram = program != null;
  const weightReady =
    !weightCriterion &&
    coverage.weighInDays >= coverage.minWeighInDays &&
    coverage.daysSinceWeighIn != null &&
    coverage.daysSinceWeighIn <= coverage.maxDaysSinceWeighIn &&
    coverage.earlyHalfWeighIns > 0 &&
    coverage.recentHalfWeighIns > 0;
  const intakeReady =
    !intakeCriterion &&
    coverage.validIntakeDays >= coverage.minValidIntakeDays &&
    coverage.partialOrUncertainDays <= coverage.maxPartialOrUncertainDays &&
    coverage.daysSinceValidIntake != null &&
    coverage.daysSinceValidIntake <= coverage.maxDaysSinceValidIntake;
  const reviewsClear = overview.uncertainDays.length === 0;
  const adaptiveStable =
    program?.coachingMode === "manual"
      ? true
      : latest != null &&
        overview.expenditureStatus === "active" &&
        (latest.confidence === "medium" || latest.confidence === "high");

  const replayDetail = [
    replay.trendWeightKg &&
      `${replay.trendWeightKg.pairedDays} trend days (MAE ${formatWeight(replay.trendWeightKg.meanAbsoluteDelta, 2)})`,
    replay.expenditureKcal &&
      `${replay.expenditureKcal.pairedDays} expenditure days (MAE ${formatKcal(replay.expenditureKcal.meanAbsoluteDelta)})`,
  ].filter((part) => part != null);

  const items: CoachingReadinessItem[] = [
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
        ? `${coverage.weighInDays} weigh-ins across the last ${coverage.windowDays} closed days.`
        : [
            weightCriterion
              ? formatResumeCriterion(weightCriterion)
              : `${coverage.weighInDays}/${coverage.minWeighInDays} recent weigh-ins spanning both halves of the last ${coverage.windowDays} closed days.`,
            healthConnected
              ? null
              : "Connect Apple Health on iPhone for automatic scale readings.",
          ]
            .filter((part) => part != null)
            .join(" "),
    },
    {
      key: "intake_stream",
      label: "Recent complete intake logging",
      status: intakeReady ? "ready" : "attention",
      detail: intakeCriterion
        ? formatResumeCriterion(intakeCriterion)
        : `${coverage.validIntakeDays}/${coverage.windowDays} complete or fasting days · ${coverage.partialOrUncertainDays} partial/uncertain.`,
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
            ? `${formatKcal(latest.expenditureKcal)}/day (${CONFIDENCE_LABELS[latest.confidence]}${latest.expenditureUncertaintyKcal != null ? ` · Heuristic uncertainty ±${formatKcal(latest.expenditureUncertaintyKcal)}` : ""}).`
            : unmet[0]
              ? formatResumeCriterion(unmet[0])
              : "Waiting for enough recent intake and scale weight to establish an adaptive estimate.",
    },
    {
      key: "replay_benchmarks",
      label: "Historical benchmark replay (optional)",
      status: replayDetail.length > 0 ? "ready" : "optional",
      detail:
        replayDetail.length > 0
          ? `${replayDetail.join(" and ")}.`
          : "Not required to switch. Optional historical benchmarks can be replayed via authorized MCP batches to compare before cutting over.",
    },
    {
      key: "cutover_date",
      label: "Independent cutover date (optional)",
      status: program?.cutoverDate ? "ready" : "optional",
      detail: program?.cutoverDate
        ? `Set to ${formatCalendarDay(program.cutoverDate, "dateShort")}. Before cutover uses historical intake first; on/after uses Cubby diary first. Independent of other household members.`
        : "Not set — defaults to Cubby diary first, falling back to imported history without summing sources. Each member sets their own cutover independently.",
    },
  ];

  const requiredItems = items.filter((item) => item.status !== "optional");
  const readyRequiredCount = requiredItems.filter(
    (item) => item.status === "ready",
  ).length;
  const totalRequiredCount = requiredItems.length;

  const overall: CoachingReadiness["overall"] = !hasProgram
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
