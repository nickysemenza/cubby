import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { testShortcode } from "@cubby/schemas/testing";

/** Server diagnostics for a member whose estimate is updating. */
export const COACHING_DIAGNOSTICS = {
  expenditureStatus: "active",
  lastExpenditureUpdateDate: "2026-04-13",
  latestUpdateBreakdown: null,
  coverageSummary: {
    asOfClosedDate: "2026-04-13",
    windowDays: 14,
    historyAgeDays: 13,
    validIntakeDays: 13,
    minValidIntakeDays: 8,
    fastingDays: 0,
    partialOrUncertainDays: 0,
    maxPartialOrUncertainDays: 3,
    weighInDays: 13,
    minWeighInDays: 3,
    earlyHalfWeighIns: 6,
    recentHalfWeighIns: 7,
    daysSinceValidIntake: 0,
    maxDaysSinceValidIntake: 4,
    daysSinceWeighIn: 0,
    maxDaysSinceWeighIn: 7,
  },
  resumeCriteria: [],
  projectedWeightPoints: [],
} satisfies Partial<CoachingOverviewOut>;

export function makeCoachingDay(
  date: string,
  overrides: Partial<CoachingDailyStateOut> = {},
): CoachingDailyStateOut {
  return {
    date,
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    scaleWeightKg: 75.0,
    weightSource: "health_archive",
    trendWeightKg: 75.1,
    weightVelocityKgPerWeek: -0.25,
    intakeKcal: 2100,
    intakeProteinG: 150,
    intakeCarbsG: 210,
    intakeFatG: 70,
    intakeFiberG: 28,
    intakeSource: "cubby_diary",
    dayCompleteness: "complete",
    completenessSource: "inferred",
    hasEstimates: false,
    expenditureKcal: 2450,
    expenditureUncertaintyKcal: 110,
    isHeld: false,
    holdReason: null,
    confidence: "high",
    expenditureStatus: "active",
    benchmarks: null,
    ...overrides,
  };
}

export function makeCoachingOverview(
  overrides: Partial<CoachingOverviewOut> = {},
): CoachingOverviewOut {
  const memberId = testShortcode("ledgerParty", "LPY-2222");
  const series = Array.from({ length: 14 }, (_, idx) => {
    const day = String(idx + 1).padStart(2, "0");
    return makeCoachingDay(`2026-04-${day}`);
  });
  return {
    member: { id: memberId, name: "Member One", isOwner: true },
    asOfDate: "2026-04-14",
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    program: {
      memberId,
      effectiveFrom: "2026-04-01",
      effectiveTo: null,
      goalKind: "lose",
      targetWeightKg: 72,
      weeklyRatePct: 0.5,
      initialExpenditureKcal: 2450,
      calorieFloorKcal: 1400,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 1.8,
      fatSharePct: 28,
      dayDistribution: {
        mode: "weekday_weekend",
        weekendShiftPct: 12,
        weekendDays: ["sat", "sun"],
      },
      checkInWeekday: 1,
      coachingMode: "adaptive",
      cutoverDate: null,
      sourcePrecedence: {
        intake: ["cubby_diary", "historical_import"],
        beforeCutoverIntake: ["historical_import", "cubby_diary"],
        weight: ["health_archive", "historical_import"],
      },
      activeTargetKcal: 2100,
      activeMacroTargets: null,
      notes: null,
      updatedAt: new Date("2026-04-14T12:00:00.000Z"),
    },
    todayTarget: { kcal: 2050, proteinG: 140, carbsG: 215, fatG: 64 },
    latestState: series[series.length - 1]!,
    series,
    ...COACHING_DIAGNOSTICS,
    pendingCheckIn: null,
    recentCheckIns: [],
    uncertainDays: [],
    historySummary: {
      hasHistoricalData: false,
      earliestDate: null,
      latestDate: null,
      dailyIntakeCount: 0,
      foodEntryCount: 0,
      bodyMeasurementCount: 0,
      targetSnapshotCount: 0,
      trendBenchmarkCount: 0,
      expenditureBenchmarkCount: 0,
    },
    disclaimer: COACHING_DISCLAIMER,
    ...overrides,
  };
}
