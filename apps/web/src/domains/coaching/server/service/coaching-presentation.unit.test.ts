import type {
  CheckInProposalSnapshot,
  CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCoachingCheckInPresentation,
  buildCoachingOverviewPresentation,
  formatCoachingUpdateExplanation,
  formatDistributionSummary,
  formatResumeCriterionCounts,
} from "./coaching-presentation";

describe("coaching-presentation", () => {
  it("formats update explanation prose, distribution summary, and resume criterion counts", () => {
    const prose = formatCoachingUpdateExplanation({
      date: "2026-09-20",
      windowDays: 14,
      validIntakeDays: 12,
      weighInDays: 10,
      meanValidIntakeKcal: 2100,
      trendWeightStartKg: 82.0,
      trendWeightEndKg: 81.5,
      trendWeightDeltaKg: -0.5,
      impliedDailyStorageKcal: -275,
      observedTdeeKcal: 2375,
      previousExpenditureKcal: 2300,
      nextExpenditureKcal: 2325,
      appliedDeltaKcal: 25,
      kalmanGain: 0.33,
      innovationClipped: false,
    });
    expect(prose).toContain("Intake averaged 2,100 kcal/day");
    expect(prose).toContain("over 14 days");
    expect(prose).toContain("drew about 275 kcal/day from stored energy");
    expect(prose).toContain("changed by +25 kcal/day");

    expect(
      formatDistributionSummary({
        mode: "weekday_weekend",
        weekendShiftPct: 15,
        weekendDays: ["sat", "sun"],
      }),
    ).toBe("+15% on Sat, Sun");

    expect(
      formatResumeCriterionCounts({
        code: "partial_days",
        satisfied: false,
        label: "Partial days",
        current: 4,
        required: 3,
        actionHint: "Review days",
      }),
    ).toBe("4 / 3 maximum");
    expect(
      formatResumeCriterionCounts({
        code: "valid_intake_days",
        satisfied: true,
        label: "Valid intake",
        current: 10,
        required: 8,
        actionHint: "",
      }),
    ).toBe("10 / 8 minimum");
  });

  it("builds check-in and overview presentation objects", () => {
    const proposal: CheckInProposalSnapshot = {
      algorithmVersion: "cubby-adaptive-v3",
      checkInDate: "2026-09-20",
      windowFrom: "2026-09-07",
      windowTo: "2026-09-20",
      recommendation: "adjust",
      isHeld: false,
      holdReason: null,
      confidence: "high",
      previousTargetKcal: 2000,
      proposedTargetKcal: 2100,
      deltaKcal: 100,
      proposedMacroTargets: null,
      trendWeightKg: 80,
      trendWeightStartKg: 80.5,
      weightVelocityKgPerWeek: -0.25,
      expenditureKcal: 2400,
      expenditureUncertaintyKcal: 90,
      validIntakeDays14: 13,
      fastingDays14: 0,
      partialOrUncertainDays14: 0,
      weighInDays14: 12,
      safetyAdjustments: ["weekly_step_clamped"],
      uncertainDays: [],
      explanationSteps: [],
      disclaimer: "Disclaimer",
    };

    const checkInPres = buildCoachingCheckInPresentation(proposal, "accepted");
    expect(checkInPres.recommendationLabel).toBe("Adjust target");
    expect(checkInPres.recommendationTone).toBe("positive");
    expect(checkInPres.statusLabel).toBe("Accepted");
    expect(checkInPres.deltaLabel).toBe("+100 kcal");
    expect(checkInPres.safetyAdjustmentLabels).toEqual(["Weekly step bounded"]);

    const overview: Omit<CoachingOverviewOut, "presentation"> = {
      member: {
        id: parseShortcodeFor("ledgerParty", "LPY-2A3B"),
        name: "Member",
        isOwner: true,
      },
      asOfDate: "2026-09-20",
      algorithmVersion: "cubby-adaptive-v3",
      program: null,
      todayTarget: { kcal: 2100, proteinG: 165, carbsG: 210, fatG: 66 },
      latestState: {
        date: "2026-09-20",
        algorithmVersion: "cubby-adaptive-v3",
        scaleWeightKg: 80,
        weightSource: "health_archive",
        trendWeightKg: 80.2,
        weightVelocityKgPerWeek: -0.2,
        intakeKcal: 2050,
        intakeProteinG: 160,
        intakeCarbsG: 200,
        intakeFatG: 65,
        intakeFiberG: 28,
        intakeSource: "cubby_diary",
        dayCompleteness: "complete",
        completenessSource: "inferred",
        hasEstimates: false,
        expenditureKcal: 2400,
        expenditureUncertaintyKcal: 90,
        isHeld: false,
        holdReason: null,
        confidence: "high",
        expenditureStatus: "active",
        benchmarks: null,
      },
      series: [],
      expenditureStatus: "active",
      lastExpenditureUpdateDate: "2026-09-20",
      latestUpdateBreakdown: null,
      coverageSummary: {
        asOfClosedDate: "2026-09-19",
        windowDays: 14,
        historyAgeDays: 30,
        validIntakeDays: 12,
        minValidIntakeDays: 8,
        fastingDays: 0,
        partialOrUncertainDays: 0,
        maxPartialOrUncertainDays: 3,
        weighInDays: 10,
        minWeighInDays: 3,
        earlyHalfWeighIns: 5,
        recentHalfWeighIns: 5,
        daysSinceValidIntake: 1,
        maxDaysSinceValidIntake: 4,
        daysSinceWeighIn: 1,
        maxDaysSinceWeighIn: 7,
      },
      resumeCriteria: [],
      projectedWeightPoints: [],
      pendingCheckIn: proposal,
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
      disclaimer: "Disclaimer",
    };

    const pres = buildCoachingOverviewPresentation(overview);
    expect(pres.expenditureCaption).toContain("High model confidence");
    expect(pres.expenditureCaption).toContain("model margin ±90 kcal");
    expect(pres.todayTarget?.kcalLabel).toBe("2,100 kcal");
    expect(pres.todayTarget?.proteinLabel).toBe("165 g");
    expect(pres.latestState?.completenessLabel).toBe("Complete");
    expect(pres.pendingCheckIn?.recommendationLabel).toBe("Adjust target");
  });
});
