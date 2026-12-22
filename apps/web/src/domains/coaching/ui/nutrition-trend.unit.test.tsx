import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
} from "@cubby/schemas/coaching";
import { PLOT_METRICS, PLOT_PRESETS } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { defaultParseSearch } from "@tanstack/react-router";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { parseExploreSearch } from "~/domains/plot/ui/explore-link";
import { exploreSearchSchema } from "~/domains/plot/ui/explore-search";
import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import * as echart from "~/ui/data-ink/echarts";

import {
  buildUncertaintyBandSeries,
  classifyMeasurementDot,
  EXPENDITURE_SERIES_ID,
  ExpenditureIntakeChart,
  LOGGED_INTAKE_SERIES_ID,
  SCALE_WEIGHT_SERIES_ID,
  WEIGHT_TREND_SERIES_ID,
  WeightTrendChart,
  type CoachingChartSeries,
  selectSparseDateTicks,
  splitTrendSeries,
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
  // The meal-logging coverage calendar reads the color scheme.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes zero for fasting while keeping missing intake out of the scale", () => {
    const chartSpy = vi.spyOn(echart, "EChart");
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
          />
        );
      };
      const { rerender } = render(chart("untracked"));
      const untrackedYAxis = chartSpy.mock.lastCall?.[0].option.yAxis as {
        min?: number;
      };
      expect(untrackedYAxis?.min).toEqual(expect.any(Number));
      expect(untrackedYAxis?.min).not.toBe(0);
      rerender(chart("fasting"));
      const fastingYAxis = chartSpy.mock.lastCall?.[0].option.yAxis as {
        min?: number;
      };
      expect(fastingYAxis?.min).toBe(0);
      expect(screen.getByText(/Current weekly average/)).toBeTruthy();
    } finally {
      chartSpy.mockRestore();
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
    const harness = createBrowserTestHarness();
    const client = harness.queryClient;
    client.setDefaultOptions({ queries: { refetchOnMount: false } });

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
      replaySummary: {
        trendWeightKg: null,
        expenditureKcal: null,
        targetDays: 2,
        latestTargetKcal: 2120,
        latestTargetSource: "prior_tracker_quick",
        sources: ["prior_tracker_quick"],
      },
      readiness: {
        overall: "in_progress",
        readyRequiredCount: 1,
        totalRequiredCount: 2,
        items: [
          {
            key: "program",
            label: "Synthetic program check",
            detail: "Configured.",
            status: "ready",
          },
          {
            key: "uncertain_days",
            label: "Synthetic review check",
            detail: "1 uncertain day needs owner classification.",
            status: "attention",
          },
        ],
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
      coaching.getOverview.queryKey({ memberId: second, rangeDays: 90 }),
      {
        ...sharedOverview,
        expenditureStatus: "initial_baseline",
        lastExpenditureUpdateDate: null,
        latestState: baselineDay,
        series: [baselineDay],
        latestUpdateBreakdown: null,
      } satisfies CoachingOverviewOut,
    );

    const chartSpy = vi.spyOn(echart, "EChart");
    const view = render(<NutritionTrend />, { wrapper: harness.wrapper });

    // Owner KPIs, weekly review, replay comparison, and readiness
    const summaryRegion = screen.getByRole("region", {
      name: "Member One nutrition trend summary",
    });
    expect(within(summaryRegion).getByText("166 lb")).toBeTruthy();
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
        /2,100 kcal\/day and trend weight moved down by 1.54 lb over 14 days/,
      ),
    ).toBeTruthy();
    expect(
      within(explanation).getByText(
        /raised its smoothed estimate by 20 kcal\/day/,
      ),
    ).toBeTruthy();
    fireEvent.click(within(explanation).getByText("Update arithmetic"));
    expect(within(explanation).getByText(/−385 kcal\/day/)).toBeTruthy();
    expect(within(explanation).getByText(/gain 0.4/)).toBeTruthy();

    expect(screen.getByText("Configured goal pace")).toBeTruthy();
    const weightOption = chartSpy.mock.calls.find(([props]) => {
      const series = (props.option.series ?? []) as Array<{ id?: string }>;
      return series.some((s) => s.id === `${WEIGHT_TREND_SERIES_ID}:active`);
    })![0].option;
    const weightDates = (weightOption.xAxis as { data?: string[] }).data ?? [];
    const goalPaceSeries = (
      weightOption.series as Array<{
        id?: string;
        data?: Array<number | null>;
        lineStyle?: { type?: string };
      }>
    ).find((s) => s.id === "Configured goal pace");
    const goalPacePoints = weightDates
      .map((x, idx) => ({ x, y: goalPaceSeries?.data?.[idx] ?? null }))
      .filter((pt) => pt.y != null);
    expect(goalPacePoints).toEqual([
      { x: "2026-04-14", y: 166.01 },
      { x: "2026-04-15", y: 165.9 },
      { x: "2026-04-16", y: 165.79 },
    ]);
    expect(goalPaceSeries?.lineStyle?.type).toBe("dotted");
    chartSpy.mockRestore();
    expect(screen.getByText("Uncertain days review")).toBeTruthy();
    expect(screen.getByText("Meal logging coverage")).toBeTruthy();
    expect(screen.getByText(/Coverage, not a streak/)).toBeTruthy();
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
    expect(screen.getByText("Synthetic review check")).toBeTruthy();
    expect(screen.getByText("Building coverage")).toBeTruthy();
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

    // Switch to shared Diary-only member: read-only, paused state visible (once in top Alert, concise in KPI),
    // owner buttons hidden, and migration-specific replay/readiness clutter omitted
    fireEvent.click(screen.getByRole("button", { name: "Member Two" }));
    expect(screen.getByText("Shared · Read-only")).toBeTruthy();
    expect(screen.getByText("Paused · Last updated Mar 1")).toBeTruthy();
    expect(screen.getAllByText("Last actual update: Mar 1")).toHaveLength(1);
    expect(
      screen.getAllByText(
        "2 / 3 min · Weigh-ins · Record 1 more scale weigh-in",
      ),
    ).toHaveLength(1);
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

    fireEvent.click(screen.getByRole("button", { name: "90D" }));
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
    harness.dispose();
  });

  it("avoids duplicate uncertain-days banner copy when no weekly check-in is pending", () => {
    const harness = createBrowserTestHarness();
    const client = harness.queryClient;
    client.setDefaultOptions({ queries: { refetchOnMount: false } });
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

    const view = render(<NutritionTrend />, { wrapper: harness.wrapper });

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
    harness.dispose();
  });

  it("draws modeled trend weight and expenditure lines with straight segments (no spline smoothing)", () => {
    const benchmarkSources = {
      trendSource: "synthetic",
      expenditureSource: "synthetic",
      historicalTargetKcal: null,
      historicalTargetSource: null,
    };
    const chartSpy = vi.spyOn(echart, "EChart");
    try {
      const days: CoachingDailyStateOut[] = [
        makeDailyRow("2026-04-01", {
          scaleWeightKg: 75.8,
          trendWeightKg: 75.7,
          expenditureKcal: 2450,
          benchmarks: {
            ...benchmarkSources,
            trendWeightKg: 75.9,
            expenditureKcal: 2420,
          },
        }),
        makeDailyRow("2026-04-02", {
          scaleWeightKg: null,
          trendWeightKg: 75.6,
          expenditureKcal: 2460,
          benchmarks: {
            ...benchmarkSources,
            trendWeightKg: 75.8,
            expenditureKcal: 2430,
          },
        }),
        makeDailyRow("2026-04-03", {
          scaleWeightKg: null,
          trendWeightKg: 75.5,
          expenditureKcal: 2460,
          isHeld: true,
          expenditureStatus: "held",
          benchmarks: {
            ...benchmarkSources,
            trendWeightKg: 75.7,
            expenditureKcal: 2435,
          },
        }),
        makeDailyRow("2026-04-04", {
          scaleWeightKg: null,
          trendWeightKg: 75.5,
          expenditureKcal: 2460,
          isHeld: true,
          expenditureStatus: "held",
          benchmarks: {
            ...benchmarkSources,
            trendWeightKg: 75.6,
            expenditureKcal: 2440,
          },
        }),
      ];

      const weightView = render(
        <WeightTrendChart
          series={days}
          targetWeightKg={73}
          hasHistoricalData
          projectedWeightPoints={[
            { date: "2026-04-05", projectedWeightKg: 75.4 },
            { date: "2026-04-06", projectedWeightKg: 75.3 },
          ]}
        />,
      );
      const weightSeries = (chartSpy.mock.calls.at(-1)?.[0]?.option?.series ??
        []) as Array<{ id?: string; type?: string; smooth?: unknown }>;
      const weightLines = weightSeries.filter((s) => s.type === "line");
      expect(weightLines.map((s) => s.id)).toEqual([
        "Imported trend",
        `${WEIGHT_TREND_SERIES_ID}:active`,
        `${WEIGHT_TREND_SERIES_ID}:carried`,
        "Configured goal pace",
      ]);
      for (const line of weightLines) {
        expect(line.smooth).toBe(0);
      }
      weightView.unmount();

      const expView = render(
        <ExpenditureIntakeChart
          overview={{
            ...DIAGNOSTICS,
            series: days,
            latestState: days.at(-1)!,
          }}
          activeTargetKcal={2100}
        />,
      );
      const expSeries = (chartSpy.mock.calls.at(-1)?.[0]?.option?.series ??
        []) as Array<{ id?: string; type?: string; smooth?: unknown }>;
      const expLines = expSeries.filter(
        (s) =>
          s.type === "line" &&
          typeof s.id === "string" &&
          !s.id.startsWith("band:"),
      );
      expect(expLines.map((s) => s.id)).toEqual([
        "Imported expenditure",
        `${EXPENDITURE_SERIES_ID}:active`,
        `${EXPENDITURE_SERIES_ID}:paused`,
      ]);
      for (const line of expLines) {
        expect(line.smooth).toBe(0);
      }
      expView.unmount();
    } finally {
      chartSpy.mockRestore();
    }
  });

  it("links Open in Explore with compatible selected dates, member, and coaching metrics", () => {
    const harness = createBrowserTestHarness();
    const client = harness.queryClient;
    client.setDefaultOptions({ queries: { refetchOnMount: false } });
    const first = testShortcode("ledgerParty", "LPY-5101");
    const second = testShortcode("ledgerParty", "LPY-5102");
    const today = householdLocalDate();
    const day = makeDailyRow(today);

    const makeOverview = (
      id: typeof first,
      name: string,
      isOwner: boolean,
    ): CoachingOverviewOut => ({
      member: { id, name, isOwner },
      asOfDate: today,
      algorithmVersion: COACHING_ALGORITHM_VERSION,
      program: null,
      todayTarget: null,
      latestState: day,
      series: [day],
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
    });

    const members = [
      { id: first, name: "Member One" },
      { id: second, name: "Member Two" },
    ];
    client.setQueryData(health.status.queryKey({ member: undefined }), {
      member: first,
      members,
      owner: true,
      generation: null,
      checks: [],
      connected: true,
      types: [],
      coverage: [],
    });
    client.setQueryData(health.status.queryKey({ member: second }), {
      member: second,
      members,
      owner: false,
      generation: null,
      checks: [],
      connected: true,
      types: [],
      coverage: [],
    });
    for (const rangeDays of [30, 90, 3650]) {
      client.setQueryData(
        coaching.getOverview.queryKey({ memberId: undefined, rangeDays }),
        makeOverview(first, "Member One", true),
      );
      client.setQueryData(
        coaching.getOverview.queryKey({ memberId: second, rangeDays }),
        makeOverview(second, "Member Two", false),
      );
    }

    const parseLinkState = () => {
      const link = screen.getByRole("link", { name: "Open in Explore" });
      const href = link.getAttribute("href");
      expect(href).toBeTruthy();
      const url = new URL(href!, "https://cubby.test");
      expect(url.pathname).toBe("/explore");
      const rawSearch = defaultParseSearch(url.search);
      const parsedSearch = exploreSearchSchema.parse(rawSearch);
      return parseExploreSearch(parsedSearch, PLOT_PRESETS, PLOT_METRICS, {
        healthAuthorized: true,
      });
    };

    const view = render(<NutritionTrend />, { wrapper: harness.wrapper });

    // Default 30D + first member
    const initial = parseLinkState();
    expect(initial.repairs).toEqual([]);
    expect(initial.from).toBe(householdDaysAgo(29));
    expect(initial.to).toBe(today);
    expect(initial.granularity).toBe("day");
    expect(initial.panels[0]?.layout).toBe("lanes");
    expect(
      initial.panels[0]?.series.map((s) => ({
        metric: s.metric,
        member: s.filters?.member,
      })),
    ).toEqual([
      { metric: "coaching.trend_weight", member: first },
      { metric: "coaching.expenditure", member: first },
      { metric: "coaching.intake", member: first },
    ]);

    // Switch member and window to 90D
    fireEvent.click(screen.getByRole("button", { name: "Member Two" }));
    fireEvent.click(screen.getByRole("button", { name: "90D" }));
    const ninety = parseLinkState();
    expect(ninety.repairs).toEqual([]);
    expect(ninety.from).toBe(householdDaysAgo(89));
    expect(ninety.to).toBe(today);
    expect(ninety.granularity).toBe("week");
    expect(
      ninety.panels[0]?.series.every((s) => s.filters?.member === second),
    ).toBe(true);

    // Switch window to All time
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    const allTime = parseLinkState();
    expect(allTime.repairs).toEqual([]);
    expect(allTime.from).toBe("all");
    expect(allTime.to).toBeUndefined();
    expect(allTime.granularity).toBe("month");
    expect(
      allTime.panels[0]?.series.every((s) => s.filters?.member === second),
    ).toBe(true);

    view.unmount();
    harness.dispose();
  });

  it("splits active vs paused trend segments with transition bridging and selects sparse ticks", () => {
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

    const expPoints = [
      { x: "2026-04-01", y: 2400 },
      { x: "2026-04-02", y: 2420 },
      { x: "2026-04-03", y: 2420 },
      { x: "2026-04-04", y: 2420 },
    ];
    const { active, paused } = splitTrendSeries(
      expPoints,
      new Set(["2026-04-03", "2026-04-04"]),
    );
    expect(active).toEqual([2400, 2420, null, null]);
    // Bridges from index 1 (2420) so there is no white gap at the active→paused transition.
    expect(paused).toEqual([null, 2420, 2420, 2420]);

    expect(WEIGHT_TREND_SERIES_ID).toBe("Trend weight");
    expect(SCALE_WEIGHT_SERIES_ID).toBe("Scale weight");
    expect(EXPENDITURE_SERIES_ID).toBe("Adaptive expenditure");
    expect(LOGGED_INTAKE_SERIES_ID).toBe("Logged intake");
    const _typeCheck: CoachingChartSeries[] = [];
    expect(_typeCheck).toHaveLength(0);
  });

  it("distinguishes measured, estimate, partial, and fasting intake markers and builds uncertainty bands with gaps", () => {
    const sets = {
      estimatedDates: new Set(["2026-04-02"]),
      partialDates: new Set(["2026-04-03"]),
      fastingDates: new Set(["2026-04-04"]),
    };
    expect(classifyMeasurementDot("2026-04-01", sets)).toBe("measured");
    expect(classifyMeasurementDot("2026-04-02", sets)).toBe("estimated");
    expect(classifyMeasurementDot("2026-04-03", sets)).toBe("partial");
    expect(classifyMeasurementDot("2026-04-04", sets)).toBe("fasting");

    const band = buildUncertaintyBandSeries(
      ["2026-04-01", "2026-04-02", "2026-04-03", "2026-04-04"],
      new Map([
        ["2026-04-01", { low: 2200, high: 2600 }],
        ["2026-04-02", { low: 2250, high: 2550 }],
        ["2026-04-04", { low: 2300, high: 2500 }],
      ]),
    );
    expect(band.base).toEqual([2200, 2250, null, 2300]);
    expect(band.span).toEqual([400, 300, null, 200]);
  });
});
