import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { testShortcode } from "@cubby/schemas/testing";
import { Line } from "@nivo/line";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import * as nivo from "~/ui/data-ink/nivo-responsive";

import {
  EXPENDITURE_SERIES_ID,
  ExpenditureIntakeChart,
  LOGGED_INTAKE_SERIES_ID,
  SCALE_WEIGHT_SERIES_ID,
  WEIGHT_TREND_SERIES_ID,
  type CoachingChartSeries,
  createMeasurementDotsLayer,
  createTrendLinesLayer,
  createUncertaintyBandLayer,
  selectSparseDateTicks,
} from "./coaching-charts";
import { NutritionTrend } from "./nutrition-trend";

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
    expenditureStatus: "active",
    benchmarks: null,
    ...overrides,
  };
}

describe("NutritionTrend", () => {
  it("includes zero for fasting while keeping missing intake out of the scale", () => {
    const line = vi.spyOn(nivo, "ResponsiveLine");
    try {
      const chart = (dayCompleteness: "fasting" | "untracked") => {
        const day = makeDailyRow("2026-04-04", {
          dayCompleteness,
          intakeKcal: null,
        });
        return (
          <ExpenditureIntakeChart
            overview={{ ...DIAGNOSTICS, series: [day], latestState: day }}
            activeTargetKcal={2100}
            unit="kg"
          />
        );
      };
      const { rerender } = render(chart("untracked"));
      expect(line.mock.lastCall?.[0].yScale).toMatchObject({
        min: expect.any(Number),
      });
      expect(line.mock.lastCall?.[0].yScale).not.toMatchObject({ min: 0 });
      rerender(chart("fasting"));
      expect(line.mock.lastCall?.[0].yScale).toMatchObject({ min: 0 });
      expect(screen.getByText(/Current weekly average/)).toBeTruthy();
    } finally {
      line.mockRestore();
    }
  });

  it("omits marks and legend entries without plotted evidence", () => {
    const day = makeDailyRow("2026-04-14", {
      dayCompleteness: "untracked",
      intakeKcal: 400,
      expenditureKcal: null,
      expenditureStatus: "none",
    });
    const chart = (row: CoachingDailyStateOut) => (
      <ExpenditureIntakeChart
        overview={{
          ...DIAGNOSTICS,
          series: [row],
          latestState: row,
          expenditureStatus: "none",
          lastExpenditureUpdateDate: null,
        }}
        activeTargetKcal={2100}
        unit="kg"
      />
    );

    const view = render(chart(day));
    expect(
      screen.getByText("No expenditure or intake history yet"),
    ).toBeTruthy();
    expect(screen.queryByText(/Current weekly average/)).toBeNull();

    view.rerender(chart({ ...day, dayCompleteness: "partial" }));
    expect(screen.getByText("Partial / uncertain")).toBeTruthy();
    expect(screen.queryByText("Measured intake")).toBeNull();
    expect(screen.queryByText("Adaptive expenditure")).toBeNull();
    expect(screen.queryByText("Held (paused)")).toBeNull();
  });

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
          ...(idx === 13 ? { dayCompleteness: "uncertain" } : {}),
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
      ...DIAGNOSTICS,
      coverageSummary: {
        ...DIAGNOSTICS.coverageSummary,
        partialOrUncertainDays: 3,
        fastingDays: 1,
      },
      projectedWeightPoints: [
        { date: "2026-04-15", projectedWeightKg: 75.25 },
        { date: "2026-04-16", projectedWeightKg: 75.2 },
      ],
      latestUpdateBreakdown: {
        date: "2026-04-13",
        windowDays: 14,
        validIntakeDays: 10,
        weighInDays: 8,
        meanValidIntakeKcal: 2100,
        trendWeightStartKg: 76,
        trendWeightEndKg: 75.3,
        trendWeightDeltaKg: -0.7,
        impliedDailyStorageKcal: -385,
        observedTdeeKcal: 2485,
        previousExpenditureKcal: 2430,
        nextExpenditureKcal: 2450,
        appliedDeltaKcal: 20,
        kalmanGain: 0.4,
        innovationClipped: true,
      },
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

    const storedProposal = {
      ...ownerOverview.pendingCheckIn!,
      checkInDate: "2026-04-06",
      windowFrom: "2026-03-31",
      windowTo: "2026-04-06",
      algorithmVersion: "cubby-adaptive-v2",
      proposedTargetKcal: 2250,
      explanationSteps: [
        {
          key: "adaptive_expenditure",
          title: "Saved explanation",
          detail: "Recorded with the original proposal.",
          value: 2250,
          unit: "kcal/day",
        },
      ],
    };
    ownerOverview.recentCheckIns.push({
      memberId: first,
      checkInDate: storedProposal.checkInDate,
      windowFrom: storedProposal.windowFrom,
      windowTo: storedProposal.windowTo,
      algorithmVersion: storedProposal.algorithmVersion,
      status: "accepted",
      proposal: storedProposal,
      acceptedTargetKcal: 2250,
      acceptedMacroTargets: storedProposal.proposedMacroTargets,
      editedReason: null,
      decidedAt: new Date("2026-04-06T10:00:00Z"),
    });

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
      expenditureStatus: "held",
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
      ...DIAGNOSTICS,
      expenditureStatus: "held",
      lastExpenditureUpdateDate: "2026-03-01",
      latestUpdateBreakdown: {
        ...ownerOverview.latestUpdateBreakdown!,
        date: "2026-03-01",
      },
      resumeCriteria: [
        {
          code: "history_days",
          current: 20,
          required: 7,
          satisfied: true,
          label: "Full days of history",
          actionHint: "Keep logging.",
        },
        {
          code: "weigh_in_count",
          current: 2,
          required: 3,
          satisfied: false,
          label: "Weigh-ins",
          actionHint: "Record 1 more scale weigh-in",
        },
      ],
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

    const baselineDay = {
      ...sharedHeldDay,
      holdReason: "insufficient_history",
      expenditureStatus: "initial_baseline",
      intakeKcal: 400,
      dayCompleteness: "uncertain",
    } as const;
    client.setQueryData(
      coaching.getOverview.queryKey({ memberId: second, rangeDays: 14 }),
      {
        ...sharedOverview,
        expenditureStatus: "initial_baseline",
        lastExpenditureUpdateDate: null,
        latestState: baselineDay,
        series: [baselineDay],
        latestUpdateBreakdown: null,
      } satisfies CoachingOverviewOut,
    );

    const line = vi.spyOn(nivo, "ResponsiveLine");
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
    expect(
      within(summaryRegion).getByText(
        "High model confidence · Heuristic uncertainty ±105 kcal · Updated Apr 13",
      ),
    ).toBeTruthy();
    expect(within(summaryRegion).getByText("2,000 kcal")).toBeTruthy();
    expect(within(summaryRegion).getByText("13/14d")).toBeTruthy();
    expect(
      within(summaryRegion).getByText(
        "13 weigh-ins · 3 partial/uncertain · 1 fasting",
      ),
    ).toBeTruthy();
    expect(
      within(summaryRegion).queryByText(/4 partial\/uncertain/),
    ).toBeNull();

    const why = screen.getByRole("button", { name: "Why did this change?" });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(why);
    expect(why.getAttribute("aria-expanded")).toBe("true");
    const explanation = document.getElementById(
      why.getAttribute("aria-controls")!,
    )!;
    expect(
      within(explanation).getByText(
        /2,100 kcal\/day and trend weight moved down by 0.7 kg over 14 days/,
      ),
    ).toBeTruthy();
    expect(
      within(explanation).getByText(
        /raised its smoothed estimate by 20 kcal\/day/,
      ),
    ).toBeTruthy();
    fireEvent.click(within(explanation).getByText("Update arithmetic"));
    expect(within(explanation).getByText(/-385 kcal\/day/)).toBeTruthy();
    expect(within(explanation).getByText(/gain 0.4/)).toBeTruthy();

    expect(screen.getByText("Configured goal pace")).toBeTruthy();
    const weightChartProps = line.mock.calls.find(([props]) =>
      props.data.some(({ id }) => id === WEIGHT_TREND_SERIES_ID),
    )![0];
    expect(
      weightChartProps.data.find(({ id }) => id === "Configured goal pace")
        ?.data,
    ).toEqual([
      { x: "2026-04-14", y: 75.3 },
      { x: "2026-04-15", y: 75.25 },
      { x: "2026-04-16", y: 75.2 },
    ]);
    const chart = render(
      <Line {...weightChartProps} width={350} height={232} />,
    );
    expect(
      chart.container
        .querySelector('path[data-series="Configured goal pace"]')
        ?.getAttribute("stroke-dasharray"),
    ).toBe("1 4");
    chart.unmount();
    line.mockRestore();
    expect(screen.getByText("Uncertain days review")).toBeTruthy();
    expect(screen.queryByText(/Huber/i)).toBeNull();
    // Optional note inputs are collapsed by default in uncertain days & accept check-in
    expect(screen.queryByLabelText(/Optional note for/i)).toBeNull();
    expect(screen.queryByLabelText("Note (optional)")).toBeNull();
    const addDayNoteBtn = screen.getByRole("button", { name: "Add note" });
    expect(addDayNoteBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addDayNoteBtn);
    expect(
      screen.getByLabelText("Optional note for Apr 12, 2026"),
    ).toBeTruthy();

    const addCheckInNoteBtn = screen.getByRole("button", {
      name: "Add note (optional)",
    });
    expect(addCheckInNoteBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addCheckInNoteBtn);
    expect(screen.getByLabelText("Note (optional)")).toBeTruthy();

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

    fireEvent.click(screen.getByRole("button", { name: /Apr 6, 2026/ }));
    expect(
      screen.getByText("Recorded with the original proposal."),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Checking for historical recompute drift/),
    ).toBeNull();

    // Unit toggle updates displayed weight to lb
    fireEvent.click(screen.getByRole("button", { name: "lb" }));
    expect(within(summaryRegion).getByText("166 lb")).toBeTruthy();
    expect(localStorage.getItem("cubby.coaching.weight-unit")).toBe("lb");

    // Switch check-in mode to Edit target and verify validation/reason fields appear
    fireEvent.click(screen.getByRole("button", { name: "Edit target" }));
    expect(screen.getByLabelText("Daily calories (kcal)")).toBeTruthy();
    expect(screen.getByLabelText("Reason for editing target")).toBeTruthy();

    // Open Edit program panel and verify live preview & owner fields
    const editButtons = screen.getAllByRole("button", { name: "Edit program" });
    fireEvent.click(editButtons[0]!);
    expect(screen.getByText("Edit Member One’s program")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save program" })).toBeTruthy();
    expect(screen.getByLabelText("Optional starting expenditure")).toBeTruthy();
    expect(screen.getByText(/reseeds historical replay/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Switch to shared Diary-only member: read-only, paused state visible, owner buttons hidden,
    // and migration-specific replay/readiness clutter omitted
    fireEvent.click(screen.getByRole("button", { name: "Member Two" }));
    expect(screen.getByText("Shared · Read-only")).toBeTruthy();
    expect(
      screen.getByText(/Paused · Not enough logged days · Last updated Mar 1/),
    ).toBeTruthy();
    expect(screen.getAllByText("Last actual update: Mar 1")).toHaveLength(2);
    expect(
      screen.getAllByText(
        "2 / 3 min · Weigh-ins · Record 1 more scale weigh-in",
      ),
    ).toHaveLength(2);
    expect(screen.queryByText(/20 \/ 7 min · Full days of history/)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Why did this change?" }),
    );
    expect(screen.getByText("Last actual update on Mar 1")).toBeTruthy();

    expect(
      screen.getByText(/Expenditure updates paused · Not enough logged days/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit program" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept target" })).toBeNull();
    expect(
      screen.queryByText("Replay comparison (imported vs computed)"),
    ).toBeNull();
    expect(screen.queryByText("Independent switch readiness")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "14d" }));
    const baselineSummary = screen.getByRole("region", {
      name: "Member Two nutrition trend summary",
    });
    expect(
      within(baselineSummary).getByText(/Initial baseline · 2 \/ 3 min/),
    ).toBeTruthy();
    expect(
      screen.getByText("No adaptive update yet — showing starting baseline"),
    ).toBeTruthy();
    expect(screen.queryByText(/Last updated Mar 1/)).toBeNull();
    expect(screen.queryByText("Why did this change?")).toBeNull();

    view.unmount();
    const remount = render(
      <QueryClientProvider client={client}>
        <NutritionTrend />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: "lb" }).getAttribute("aria-pressed"),
    ).toBe("true");
    remount.unmount();
    localStorage.removeItem("cubby.coaching.weight-unit");
    client.clear();
  });

  it("avoids duplicate uncertain-days banner copy when no weekly check-in is pending", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false } },
    });
    const memberId = testShortcode("ledgerParty", "LPY-4444");
    const day = makeDailyRow("2026-04-14", {
      isHeld: true,
      expenditureStatus: "held",
      holdReason: "sparse_intake",
      confidence: "low",
    });

    client.setQueryData(health.status.queryKey({ member: undefined }), {
      member: memberId,
      members: [{ id: memberId, name: "Member Three" }],
      owner: true,
      generation: null,
      grants: [],
      checks: [],
      connected: true,
      types: [],
      coverage: [],
    });
    client.setQueryData(
      coaching.getOverview.queryKey({ memberId: undefined, rangeDays: 30 }),
      {
        member: { id: memberId, name: "Member Three", isOwner: true },
        asOfDate: "2026-04-14",
        algorithmVersion: COACHING_ALGORITHM_VERSION,
        program: null,
        todayTarget: null,
        latestState: day,
        series: [day],
        ...DIAGNOSTICS,
        expenditureStatus: "held",
        pendingCheckIn: null,
        recentCheckIns: [],
        uncertainDays: [
          {
            date: "2026-04-12",
            completeness: "uncertain",
            reason: "unusually_low_intake",
            loggedKcal: 480,
            eatenFoodCount: 1,
            plannedFoodCount: 0,
            skippedFoodCount: 0,
            hasEstimates: false,
          },
          {
            date: "2026-04-13",
            completeness: "uncertain",
            reason: "single_entry_low_intake",
            loggedKcal: 390,
            eatenFoodCount: 1,
            plannedFoodCount: 0,
            skippedFoodCount: 0,
            hasEstimates: false,
          },
        ],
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
      } satisfies CoachingOverviewOut,
    );

    const view = render(
      <QueryClientProvider client={client}>
        <NutritionTrend />
      </QueryClientProvider>,
    );

    expect(screen.getByText("2 uncertain days need review")).toBeTruthy();
    expect(screen.queryByText(/2 uncertain days flagged/i)).toBeNull();
    expect(
      screen.getByText(
        "Classify each day below so expenditure updates stay accurate.",
      ),
    ).toBeTruthy();
    // Paused reason remains surfaced alongside uncertain-day attention and Diary-only history omits migration sections
    expect(
      screen.getAllByText(/Paused · Not enough logged days/).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Independent switch readiness")).toBeNull();
    expect(
      screen.queryByText("Replay comparison (imported vs computed)"),
    ).toBeNull();

    view.unmount();
    client.clear();
  });

  it("renders isolated scale/intake dots without connecting lines and keeps trend lines continuous", () => {
    // Evenly spaced ticks never place adjacent dates next to each other on 14-day windows
    const fourteenDays = Array.from(
      { length: 14 },
      (_, idx) => `2026-04-${String(idx + 1).padStart(2, "0")}`,
    );
    expect(selectSparseDateTicks(fourteenDays, 5)).toEqual([
      "2026-04-01",
      "2026-04-04",
      "2026-04-08",
      "2026-04-11",
      "2026-04-14",
    ]);

    const simpleLineGen = ((pts: readonly { x: number; y: number }[]) =>
      pts
        .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x},${p.y}`)
        .join(" ")) as unknown as Parameters<
      ReturnType<typeof createTrendLinesLayer>
    >[0]["lineGenerator"];

    const WeightLines = createTrendLinesLayer({
      primarySeriesId: WEIGHT_TREND_SERIES_ID,
      benchmarkSeriesId: "Imported trend",
    });
    const WeightDots = createMeasurementDotsLayer({
      dotSeriesId: SCALE_WEIGHT_SERIES_ID,
    });

    const sparseWeightSeries: Parameters<typeof WeightLines>[0]["series"] = [
      {
        id: SCALE_WEIGHT_SERIES_ID,
        color: "var(--chart-4)",
        data: [
          { data: { x: "2026-04-01", y: null }, position: { x: 0, y: NaN } },
          { data: { x: "2026-04-02", y: 75.4 }, position: { x: 40, y: 80 } },
          { data: { x: "2026-04-03", y: null }, position: { x: 80, y: NaN } },
          { data: { x: "2026-04-04", y: 74.9 }, position: { x: 120, y: 95 } },
        ],
      },
      {
        id: WEIGHT_TREND_SERIES_ID,
        color: "var(--chart-1)",
        data: [
          { data: { x: "2026-04-01", y: 75.5 }, position: { x: 0, y: 78 } },
          { data: { x: "2026-04-02", y: 75.4 }, position: { x: 40, y: 80 } },
          { data: { x: "2026-04-03", y: 75.2 }, position: { x: 80, y: 86 } },
          { data: { x: "2026-04-04", y: 75.0 }, position: { x: 120, y: 92 } },
        ],
      },
    ];

    const sparseWeightPoints: Parameters<typeof WeightDots>[0]["points"] = [
      {
        id: "scale.1",
        indexInSeries: 1,
        absIndex: 0,
        seriesIndex: 0,
        seriesId: SCALE_WEIGHT_SERIES_ID,
        seriesColor: "var(--chart-4)",
        x: 40,
        y: 80,
        color: "var(--chart-4)",
        borderColor: "var(--chart-4)",
        data: {
          x: "2026-04-02",
          y: 75.4,
          xFormatted: "2026-04-02",
          yFormatted: "75.4",
        },
      },
      {
        id: "scale.3",
        indexInSeries: 3,
        absIndex: 1,
        seriesIndex: 0,
        seriesId: SCALE_WEIGHT_SERIES_ID,
        seriesColor: "var(--chart-4)",
        x: 120,
        y: 95,
        color: "var(--chart-4)",
        borderColor: "var(--chart-4)",
        data: {
          x: "2026-04-04",
          y: 74.9,
          xFormatted: "2026-04-04",
          yFormatted: "74.9",
        },
      },
    ];

    const weightLayerProps = {
      series: sparseWeightSeries,
      points: sparseWeightPoints,
      lineGenerator: simpleLineGen,
      currentSlice: null,
    } as unknown as Parameters<typeof WeightLines>[0];

    const weightSvg = render(
      <svg>
        <WeightLines {...weightLayerProps} />
        <WeightDots {...weightLayerProps} />
      </svg>,
    );

    // Trend weight renders a continuous path; Scale weight renders NO path and 2 isolated dots
    const paths = weightSvg.container.querySelectorAll("path");
    expect(paths).toHaveLength(1);
    expect(paths[0]?.getAttribute("data-series")).toBe(WEIGHT_TREND_SERIES_ID);
    const scaleDots = weightSvg.container.querySelectorAll(
      'circle[data-measurement-dot="true"]',
    );
    expect(scaleDots).toHaveLength(2);
    expect(scaleDots[0]?.getAttribute("data-series")).toBe(
      SCALE_WEIGHT_SERIES_ID,
    );
    weightSvg.unmount();

    // Expenditure active→paused transition bridges cleanly with zero gap + isolated intake dot
    const ExpLines = createTrendLinesLayer({
      primarySeriesId: EXPENDITURE_SERIES_ID,
      benchmarkSeriesId: "Imported expenditure",
      dashedDates: new Set(["2026-04-03", "2026-04-04"]),
    });
    const ExpDots = createMeasurementDotsLayer({
      dotSeriesId: LOGGED_INTAKE_SERIES_ID,
    });

    const expSeries: Parameters<typeof ExpLines>[0]["series"] = [
      {
        id: LOGGED_INTAKE_SERIES_ID,
        color: "var(--chart-3)",
        data: [
          { data: { x: "2026-04-01", y: null }, position: { x: 0, y: NaN } },
          { data: { x: "2026-04-02", y: 2100 }, position: { x: 40, y: 100 } },
          { data: { x: "2026-04-03", y: null }, position: { x: 80, y: NaN } },
          { data: { x: "2026-04-04", y: null }, position: { x: 120, y: NaN } },
        ],
      },
      {
        id: EXPENDITURE_SERIES_ID,
        color: "var(--chart-1)",
        data: [
          { data: { x: "2026-04-01", y: 2400 }, position: { x: 0, y: 60 } },
          { data: { x: "2026-04-02", y: 2420 }, position: { x: 40, y: 58 } },
          { data: { x: "2026-04-03", y: 2420 }, position: { x: 80, y: 58 } },
          { data: { x: "2026-04-04", y: 2420 }, position: { x: 120, y: 58 } },
        ],
      },
    ];
    const expPoints: Parameters<typeof ExpDots>[0]["points"] = [
      {
        id: "intake.1",
        indexInSeries: 1,
        absIndex: 0,
        seriesIndex: 0,
        seriesId: LOGGED_INTAKE_SERIES_ID,
        seriesColor: "var(--chart-3)",
        x: 40,
        y: 100,
        color: "var(--chart-3)",
        borderColor: "var(--chart-3)",
        data: {
          x: "2026-04-02",
          y: 2100,
          xFormatted: "2026-04-02",
          yFormatted: "2100",
        },
      },
    ];
    const expLayerProps = {
      series: expSeries,
      points: expPoints,
      lineGenerator: simpleLineGen,
      currentSlice: null,
    } as unknown as Parameters<typeof ExpLines>[0];

    const expSvg = render(
      <svg>
        <ExpLines {...expLayerProps} />
        <ExpDots {...expLayerProps} />
      </svg>,
    );

    const activePath = expSvg.container.querySelector(
      'path[data-segment="active"]',
    );
    const pausedPath = expSvg.container.querySelector(
      'path[data-segment="paused"]',
    );
    expect(activePath?.getAttribute("d")).toBe("M0,60 L40,58");
    // Bridges from (40,58) so there is no white gap at the active→paused transition
    expect(pausedPath?.getAttribute("d")).toBe("M40,58 L80,58 L120,58");
    expect(pausedPath?.getAttribute("stroke-dasharray")).toBe("5 4");

    const intakeDots = expSvg.container.querySelectorAll(
      'circle[data-measurement-dot="true"]',
    );
    expect(intakeDots).toHaveLength(1);
    expect(intakeDots[0]?.getAttribute("data-series")).toBe(
      LOGGED_INTAKE_SERIES_ID,
    );
    expSvg.unmount();

    // Keep exported series type referenced cleanly
    const _typeCheck: CoachingChartSeries[] = [];
    expect(_typeCheck).toHaveLength(0);
  });

  it("distinguishes measured dots from estimate rings, partial markers, fasting diamonds, and draws uncertainty bands", () => {
    const Dots = createMeasurementDotsLayer({
      dotSeriesId: LOGGED_INTAKE_SERIES_ID,
      estimatedDates: new Set(["2026-04-02"]),
      partialDates: new Set(["2026-04-03"]),
      fastingDates: new Set(["2026-04-04"]),
    });
    const Band = createUncertaintyBandLayer({
      seriesId: EXPENDITURE_SERIES_ID,
      bandByDate: new Map([
        ["2026-04-01", { low: 2200, high: 2600 }],
        ["2026-04-02", { low: 2250, high: 2550 }],
      ]),
    });

    const series: Parameters<typeof Band>[0]["series"] = [
      {
        id: EXPENDITURE_SERIES_ID,
        color: "var(--chart-1)",
        data: [
          { data: { x: "2026-04-01", y: 2400 }, position: { x: 0, y: 60 } },
          { data: { x: "2026-04-02", y: 2400 }, position: { x: 40, y: 60 } },
        ],
      },
    ];

    const points: Parameters<typeof Dots>[0]["points"] = [
      {
        id: "in.0",
        indexInSeries: 0,
        absIndex: 0,
        seriesIndex: 0,
        seriesId: LOGGED_INTAKE_SERIES_ID,
        seriesColor: "var(--chart-3)",
        x: 0,
        y: 90,
        color: "var(--chart-3)",
        borderColor: "var(--chart-3)",
        data: {
          x: "2026-04-01",
          y: 2100,
          xFormatted: "2026-04-01",
          yFormatted: "2100",
        },
      },
      {
        id: "in.1",
        indexInSeries: 1,
        absIndex: 1,
        seriesIndex: 0,
        seriesId: LOGGED_INTAKE_SERIES_ID,
        seriesColor: "var(--chart-3)",
        x: 40,
        y: 88,
        color: "var(--chart-3)",
        borderColor: "var(--chart-3)",
        data: {
          x: "2026-04-02",
          y: 2150,
          xFormatted: "2026-04-02",
          yFormatted: "2150",
        },
      },
      {
        id: "in.2",
        indexInSeries: 2,
        absIndex: 2,
        seriesIndex: 0,
        seriesId: LOGGED_INTAKE_SERIES_ID,
        seriesColor: "var(--chart-3)",
        x: 80,
        y: 140,
        color: "var(--chart-3)",
        borderColor: "var(--chart-3)",
        data: {
          x: "2026-04-03",
          y: 750,
          xFormatted: "2026-04-03",
          yFormatted: "750",
        },
      },
      {
        id: "in.3",
        indexInSeries: 3,
        absIndex: 3,
        seriesIndex: 0,
        seriesId: LOGGED_INTAKE_SERIES_ID,
        seriesColor: "var(--chart-3)",
        x: 120,
        y: 180,
        color: "var(--chart-3)",
        borderColor: "var(--chart-3)",
        data: {
          x: "2026-04-04",
          y: 0,
          xFormatted: "2026-04-04",
          yFormatted: "0",
        },
      },
    ];

    const layerProps = {
      series,
      points,
      yScale: (v: number) => 200 - v / 20,
      currentSlice: null,
    } as unknown as Parameters<typeof Dots>[0];

    const svg = render(
      <svg>
        <Band {...layerProps} />
        <Dots {...layerProps} />
      </svg>,
    );

    expect(
      svg.container.querySelectorAll('g[data-uncertainty-band="true"] path'),
    ).toHaveLength(1);
    const measured = svg.container.querySelector('[data-dot-kind="measured"]');
    const estimate = svg.container.querySelector('[data-dot-kind="estimate"]');
    const partial = svg.container.querySelector('[data-dot-kind="partial"]');
    const fasting = svg.container.querySelector('[data-dot-kind="fasting"]');
    expect(measured?.getAttribute("fill")).toBe("var(--chart-3)");
    expect(estimate?.getAttribute("fill")).toBe("var(--card)");
    expect(estimate?.getAttribute("stroke")).toBe("var(--chart-3)");
    expect(partial?.getAttribute("stroke")).toBe("var(--warning)");
    expect(partial?.getAttribute("stroke-dasharray")).toBe("2.2 1.5");
    expect(fasting?.tagName.toLowerCase()).toBe("path");
    expect(fasting?.getAttribute("fill")).toBe("var(--info)");
    svg.unmount();
  });
});
