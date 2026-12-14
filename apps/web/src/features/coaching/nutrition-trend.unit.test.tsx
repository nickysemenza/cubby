import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";

import { NutritionTrend } from "./nutrition-trend";

function makeDailyRow(
  date: string,
  overrides: Partial<CoachingDailyStateOut> = {},
): CoachingDailyStateOut {
  return {
    date,
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    scaleWeightKg: 75.2,
    weightSource: "health_archive",
    trendWeightKg: 75.3,
    weightVelocityKgPerWeek: -0.3,
    intakeKcal: 2100,
    intakeProteinG: 145,
    intakeCarbsG: 220,
    intakeFatG: 65,
    intakeFiberG: 26,
    intakeSource: "cubby_diary",
    dayCompleteness: "complete",
    completenessSource: "inferred",
    hasEstimates: false,
    expenditureKcal: 2450,
    expenditureUncertaintyKcal: 105,
    isHeld: false,
    holdReason: null,
    confidence: "high",
    benchmarks: null,
    ...overrides,
  };
}

describe("NutritionTrend", () => {
  it("renders owner trends, weekly review, replay benchmarks, and switches cleanly to a shared held member", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false } },
    });

    const first = testShortcode("ledgerParty", "LPY-2222");
    const second = testShortcode("ledgerParty", "LPY-3333");
    const members = [
      { id: first, name: "Member One" },
      { id: second, name: "Member Two" },
    ];

    const ownerSeries: CoachingDailyStateOut[] = Array.from(
      { length: 14 },
      (_, idx) => {
        const day = String(idx + 1).padStart(2, "0");
        return makeDailyRow(`2026-04-${day}`, {
          benchmarks:
            idx >= 12
              ? {
                  trendWeightKg: 75.1,
                  trendSource: "prior_tracker_quick",
                  expenditureKcal: 2410,
                  expenditureSource: "prior_tracker_quick",
                  historicalTargetKcal: 2120,
                  historicalTargetSource: "prior_tracker_quick",
                }
              : null,
        });
      },
    );

    const ownerOverview: CoachingOverviewOut = {
      member: { id: first, name: "Member One", isOwner: true },
      asOfDate: "2026-04-14",
      algorithmVersion: COACHING_ALGORITHM_VERSION,
      program: {
        memberId: first,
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
        cutoverDate: "2026-04-05",
        sourcePrecedence: {
          intake: ["cubby_diary", "historical_import"],
          beforeCutoverIntake: ["historical_import", "cubby_diary"],
          weight: ["health_archive", "historical_import"],
        },
        activeTargetKcal: 2100,
        activeMacroTargets: {
          average: { kcal: 2100, proteinG: 135, carbsG: 230, fatG: 65 },
          byDay: {
            sun: { kcal: 2350, proteinG: 135, carbsG: 278, fatG: 73 },
            mon: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
            tue: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
            wed: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
            thu: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
            fri: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
            sat: { kcal: 2350, proteinG: 135, carbsG: 278, fatG: 73 },
          },
        },
        notes: "Synthetic spring block",
        updatedAt: new Date("2026-04-14T10:00:00.000Z"),
      },
      todayTarget: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      latestState: ownerSeries[ownerSeries.length - 1]!,
      series: ownerSeries,
      pendingCheckIn: {
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        checkInDate: "2026-04-13",
        windowFrom: "2026-04-07",
        windowTo: "2026-04-13",
        recommendation: "adjust",
        isHeld: false,
        holdReason: null,
        confidence: "high",
        previousTargetKcal: 2100,
        proposedTargetKcal: 2045,
        deltaKcal: -55,
        proposedMacroTargets: {
          average: { kcal: 2045, proteinG: 135, carbsG: 221, fatG: 64 },
          byDay: {
            sun: { kcal: 2290, proteinG: 135, carbsG: 268, fatG: 71 },
            mon: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
            tue: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
            wed: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
            thu: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
            fri: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
            sat: { kcal: 2290, proteinG: 135, carbsG: 268, fatG: 71 },
          },
        },
        trendWeightKg: 75.3,
        trendWeightStartKg: 75.6,
        weightVelocityKgPerWeek: -0.3,
        expenditureKcal: 2450,
        expenditureUncertaintyKcal: 105,
        validIntakeDays14: 13,
        fastingDays14: 0,
        partialOrUncertainDays14: 1,
        weighInDays14: 14,
        safetyAdjustments: [],
        uncertainDays: [
          {
            date: "2026-04-12",
            completeness: "uncertain",
            reason: "unusually_low_intake",
            loggedKcal: 510,
            eatenFoodCount: 1,
            plannedFoodCount: 0,
            skippedFoodCount: 0,
            hasEstimates: true,
          },
        ],
        explanationSteps: [
          {
            key: "adaptive_expenditure",
            title: "Adaptive expenditure",
            detail: "Estimated daily expenditure is 2450 kcal/day.",
            value: 2450,
            unit: "kcal/day",
          },
        ],
        disclaimer: COACHING_DISCLAIMER,
      },
      recentCheckIns: [],
      uncertainDays: [
        {
          date: "2026-04-12",
          completeness: "uncertain",
          reason: "unusually_low_intake",
          loggedKcal: 510,
          eatenFoodCount: 1,
          plannedFoodCount: 0,
          skippedFoodCount: 0,
          hasEstimates: true,
        },
      ],
      historySummary: {
        hasHistoricalData: true,
        earliestDate: "2026-04-01",
        latestDate: "2026-04-14",
        dailyIntakeCount: 10,
        foodEntryCount: 0,
        bodyMeasurementCount: 10,
        targetSnapshotCount: 2,
        trendBenchmarkCount: 2,
        expenditureBenchmarkCount: 2,
      },
      disclaimer: COACHING_DISCLAIMER,
    };

    const sharedHeldDay = makeDailyRow("2026-04-14", {
      scaleWeightKg: null,
      weightSource: null,
      trendWeightKg: 64.0,
      weightVelocityKgPerWeek: null,
      intakeKcal: null,
      intakeSource: null,
      dayCompleteness: "untracked",
      expenditureKcal: 1980,
      expenditureUncertaintyKcal: 290,
      isHeld: true,
      holdReason: "sparse_intake",
      confidence: "low",
    });

    const sharedOverview: CoachingOverviewOut = {
      ...ownerOverview,
      member: { id: second, name: "Member Two", isOwner: false },
      program: null,
      todayTarget: null,
      latestState: sharedHeldDay,
      series: [sharedHeldDay],
      pendingCheckIn: null,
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
    };

    const healthStatus = {
      member: first,
      members,
      owner: true,
      generation: null,
      grants: [],
      checks: [],
      connected: true,
      types: [],
      coverage: [],
    };

    client.setQueryData(
      health.status.queryKey({ member: undefined }),
      healthStatus,
    );
    client.setQueryData(health.status.queryKey({ member: second }), {
      ...healthStatus,
      member: second,
      owner: false,
      connected: false,
    });
    client.setQueryData(
      coaching.getOverview.queryKey({ memberId: undefined, rangeDays: 30 }),
      ownerOverview,
    );
    client.setQueryData(
      coaching.getOverview.queryKey({ memberId: second, rangeDays: 30 }),
      sharedOverview,
    );

    const view = render(
      <QueryClientProvider client={client}>
        <NutritionTrend />
      </QueryClientProvider>,
    );

    // Owner KPIs, weekly review, replay comparison, and readiness
    const summaryRegion = screen.getByRole("region", {
      name: "Member One nutrition trend summary",
    });
    expect(within(summaryRegion).getByText("75.3 kg")).toBeTruthy();
    expect(within(summaryRegion).getByText("2,450 kcal")).toBeTruthy();
    expect(within(summaryRegion).getByText("2,000 kcal")).toBeTruthy();
    expect(screen.getByText("Uncertain days review")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Fasting (0 kcal)" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept target" })).toBeTruthy();
    expect(
      screen.getByText("Replay comparison (imported vs computed)"),
    ).toBeTruthy();
    expect(screen.getByText("Independent switch readiness")).toBeTruthy();
    expect(screen.getAllByText(/prior_tracker_quick/).length).toBeGreaterThan(
      0,
    );
    // Never renders raw entity shortcodes visibly
    expect(screen.queryByText(/LPY-2222/)).toBeNull();
    // No real switch / migration action exists
    expect(
      screen.queryByRole("button", { name: /switch now|migrate/i }),
    ).toBeNull();

    // Unit toggle updates displayed weight to lb
    fireEvent.click(screen.getByRole("button", { name: "lb" }));
    expect(within(summaryRegion).getByText("166 lb")).toBeTruthy();

    // Switch check-in mode to Edit target and verify validation/reason fields appear
    fireEvent.click(screen.getByRole("button", { name: "Edit target" }));
    expect(screen.getByLabelText("Daily calories (kcal)")).toBeTruthy();
    expect(screen.getByLabelText("Reason for editing target")).toBeTruthy();

    // Open Edit program panel and verify live preview & owner fields
    const editButtons = screen.getAllByRole("button", { name: "Edit program" });
    fireEvent.click(editButtons[0]!);
    expect(screen.getByText("Edit Member One’s program")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save program" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Switch to shared member: read-only, held state visible, owner edit/decision buttons hidden
    fireEvent.click(screen.getByRole("button", { name: "Member Two" }));
    expect(screen.getByText("Shared · Read-only")).toBeTruthy();
    expect(
      screen.getByText(/Adaptive updates held · Sparse logged intake/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit program" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept target" })).toBeNull();
    expect(
      screen.getByText(/No imported trend or expenditure benchmarks/),
    ).toBeTruthy();

    view.unmount();
    client.clear();
  });
});
