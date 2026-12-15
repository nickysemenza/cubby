import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  confidenceBadgeVariant,
  evaluateSwitchReadiness,
  formatSignedWeightDelta,
  formatWeight,
  hasImportedHistoryContext,
  summarizeReplayComparison,
  summarizeWindowCoverage,
} from "./coaching-model";

/** Server diagnostics for a member whose estimate is updating. */
const DIAGNOSTICS = {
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

function makeDay(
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

function makeOverview(
  overrides: Partial<CoachingOverviewOut> = {},
): CoachingOverviewOut {
  const memberId = testShortcode("ledgerParty", "LPY-2222");
  const series = Array.from({ length: 14 }, (_, idx) => {
    const day = String(idx + 1).padStart(2, "0");
    return makeDay(`2026-04-${day}`);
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
    ...DIAGNOSTICS,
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

describe("coaching-model", () => {
  it("formats weights and signed deltas in kg and lb cleanly", () => {
    expect(formatWeight(75, "kg", 1)).toBe("75 kg");
    expect(formatWeight(75, "lb", 1)).toBe("165.3 lb");
    expect(formatWeight(null, "kg", 1)).toBe("—");
    expect(formatSignedWeightDelta(-0.5, "kg", 2)).toBe("-0.5 kg");
    expect(formatSignedWeightDelta(0.5, "kg", 2)).toBe("+0.5 kg");
    expect(formatSignedWeightDelta(0, "lb", 2)).toBe("0 lb");
  });

  it("summarizes 14-day coverage without equating untracked days to valid zero intake", () => {
    const series: CoachingDailyStateOut[] = [
      makeDay("2026-04-01"),
      makeDay("2026-04-02", {
        dayCompleteness: "fasting",
        intakeKcal: 0,
        intakeSource: "fasting",
      }),
      makeDay("2026-04-03", {
        dayCompleteness: "untracked",
        intakeKcal: null,
        intakeSource: null,
        scaleWeightKg: null,
        weightSource: null,
      }),
      makeDay("2026-04-04", {
        dayCompleteness: "uncertain",
        intakeKcal: 450,
      }),
    ];

    const coverage = summarizeWindowCoverage(series, 14);
    expect(coverage.validIntakeDays).toBe(2);
    expect(coverage.fastingDays).toBe(1);
    expect(coverage.untrackedDays).toBe(1);
    expect(coverage.partialOrUncertainDays).toBe(1);
    expect(coverage.weighInDays).toBe(3);
  });

  it("computes replay benchmark deltas without blending benchmarks into computed series", () => {
    const series: CoachingDailyStateOut[] = [
      makeDay("2026-04-10", {
        trendWeightKg: 75.2,
        expenditureKcal: 2420,
        benchmarks: {
          trendWeightKg: 75.0,
          trendSource: "prior_tracker_quick",
          expenditureKcal: 2400,
          expenditureSource: "prior_tracker_quick",
          historicalTargetKcal: 2150,
          historicalTargetSource: "prior_tracker_quick",
        },
      }),
      makeDay("2026-04-11", {
        trendWeightKg: 75.0,
        expenditureKcal: 2380,
        benchmarks: {
          trendWeightKg: 75.2,
          trendSource: "prior_tracker_quick",
          expenditureKcal: 2420,
          expenditureSource: "prior_tracker_quick",
          historicalTargetKcal: 2150,
          historicalTargetSource: "prior_tracker_quick",
        },
      }),
    ];

    const summary = summarizeReplayComparison(series);
    expect(summary.trendPairedCount).toBe(2);
    expect(summary.trendMeanDeltaKg).toBeCloseTo(0, 6);
    expect(summary.trendMaeKg).toBeCloseTo(0.2, 6);
    expect(summary.expenditurePairedCount).toBe(2);
    expect(summary.expenditureMeanDeltaKcal).toBeCloseTo(-10, 6);
    expect(summary.expenditureMaeKcal).toBeCloseTo(30, 6);
    expect(summary.targetSnapshotDays).toBe(2);
    expect(summary.sources).toEqual(["prior_tracker_quick"]);
    expect(summary.rows[0]?.date).toBe("2026-04-11");
  });

  it("evaluates independent switch readiness across ready, sparse/held, and unconfigured states", () => {
    const ready = evaluateSwitchReadiness(makeOverview(), {
      healthConnected: true,
      unit: "kg",
    });
    expect(ready.overall).toBe("ready");
    expect(ready.readyRequiredCount).toBe(ready.totalRequiredCount);

    const sparseSeries = [
      makeDay("2026-04-13", {
        dayCompleteness: "untracked",
        intakeKcal: null,
        intakeSource: null,
        scaleWeightKg: null,
        weightSource: null,
        isHeld: true,
        holdReason: "sparse_intake",
        confidence: "low",
      }),
    ];
    const inProgress = evaluateSwitchReadiness(
      makeOverview({
        series: sparseSeries,
        latestState: sparseSeries[0]!,
        uncertainDays: [
          {
            date: "2026-04-12",
            completeness: "uncertain",
            reason: "unusually_low_intake",
            loggedKcal: 420,
            eatenFoodCount: 1,
            plannedFoodCount: 0,
            skippedFoodCount: 0,
            hasEstimates: false,
          },
        ],
      }),
      { healthConnected: false, unit: "kg" },
    );
    expect(inProgress.overall).toBe("in_progress");
    expect(inProgress.readyRequiredCount).toBeLessThan(
      inProgress.totalRequiredCount,
    );

    const setupNeeded = evaluateSwitchReadiness(
      makeOverview({ program: null }),
      { healthConnected: false, unit: "kg" },
    );
    expect(setupNeeded.overall).toBe("setup_needed");
  });

  it("detects imported history context cleanly so Diary-only profiles avoid migration clutter", () => {
    expect(hasImportedHistoryContext(makeOverview())).toBe(false);
    expect(
      hasImportedHistoryContext(
        makeOverview({
          historySummary: {
            hasHistoricalData: true,
            earliestDate: "2026-04-01",
            latestDate: "2026-04-14",
            dailyIntakeCount: 5,
            foodEntryCount: 0,
            bodyMeasurementCount: 0,
            targetSnapshotCount: 0,
            trendBenchmarkCount: 0,
            expenditureBenchmarkCount: 0,
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasImportedHistoryContext(
        makeOverview({
          program: {
            ...makeOverview().program!,
            cutoverDate: "2026-04-10",
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasImportedHistoryContext(
        makeOverview({
          series: [
            makeDay("2026-04-14", {
              benchmarks: {
                trendWeightKg: 75.0,
                trendSource: "synthetic_ref",
                expenditureKcal: null,
                expenditureSource: null,
                historicalTargetKcal: null,
                historicalTargetSource: null,
              },
            }),
          ],
        }),
      ),
    ).toBe(true);

    expect(confidenceBadgeVariant("high")).toBe("positive");
    expect(confidenceBadgeVariant("medium")).toBe("secondary");
    expect(confidenceBadgeVariant("low")).toBe("warning");
    expect(confidenceBadgeVariant("none")).toBe("outline");
  });
});
