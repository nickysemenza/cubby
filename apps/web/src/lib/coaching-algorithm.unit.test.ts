import { COACHING_ALGORITHM_VERSION } from "@cubby/schemas/coaching";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCheckInProposal,
  buildWeeklyMacroTargets,
  computeCoachingSeries,
  DEFAULT_SOURCE_PRECEDENCE,
  enumeratePlainDates,
  mostRecentCheckInDate,
  summarizeCoachingDiagnostics,
  type CoachingProgramConfig,
  type ComputeSeriesParams,
  type DiaryDayInput,
  type HistoricalRecordInput,
} from "~/lib/coaching-algorithm";
import { shiftPlainDate } from "~/lib/household-date";

function makeProgram(
  overrides: Partial<CoachingProgramConfig> = {},
): CoachingProgramConfig {
  return {
    effectiveFrom: "2026-01-01",
    effectiveTo: null,
    goalKind: "lose",
    targetWeightKg: 75,
    weeklyRatePct: 0.5,
    initialExpenditureKcal: 2400,
    calorieFloorKcal: 1400,
    proteinTargetMode: "g_per_kg",
    proteinTargetValue: 1.8,
    fatSharePct: 28,
    dayDistribution: { mode: "even" },
    checkInWeekday: 1,
    coachingMode: "adaptive",
    cutoverDate: null,
    sourcePrecedence: DEFAULT_SOURCE_PRECEDENCE,
    activeTargetKcal: 2000,
    ...overrides,
  };
}

function makeDiaryDay(
  date: string,
  kcal: number,
  overrides: Partial<DiaryDayInput> = {},
): DiaryDayInput {
  return {
    date,
    kcal,
    kcalStatus: "complete",
    proteinG: 145,
    carbsG: 200,
    fatG: 65,
    fiberG: 30,
    eatenFoodCount: 4,
    plannedFoodCount: 0,
    skippedFoodCount: 0,
    hasEstimates: false,
    ...overrides,
  };
}

describe("coaching-algorithm", () => {
  it("keeps an integer calorie floor after daily rounding", () => {
    const result = buildWeeklyMacroTargets({
      averageKcal: 1401,
      referenceWeightKg: 75,
      calorieFloorKcal: 1401,
      proteinTargetMode: "fixed_grams",
      proteinTargetValue: 120,
      fatSharePct: 28,
      dayDistribution: { mode: "even" },
    });
    expect(result.targets.average.kcal).toBe(1401);
    expect(Object.values(result.targets.byDay).map((day) => day.kcal)).toEqual(
      Array.from({ length: 7 }, () => 1401),
    );
  });

  it("is strictly causal (zero lookahead): future weights, intake, or reviews never alter past days", () => {
    const start = "2026-01-01";
    const mid = "2026-01-21";
    const end = "2026-02-05";
    const dates = enumeratePlainDates(start, end);

    const weightsA = new Map<string, number>();
    const diaryA = new Map<string, DiaryDayInput>();
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i]!;
      weightsA.set(d, 80 - i * 0.05);
      diaryA.set(d, makeDiaryDay(d, 2000));
    }

    const base = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-10",
      programs: [makeProgram()],
      healthWeightsByDate: weightsA,
      diaryByDate: diaryA,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });

    // Mutate days strictly AFTER `mid` with extreme weights, fasting, and reviews
    const weightsB = new Map(weightsA);
    const diaryB = new Map(diaryA);
    const reviewsB = new Map<
      string,
      { date: string; completeness: "fasting"; note: null }
    >();
    for (const d of enumeratePlainDates(shiftPlainDate(mid, 1), end)) {
      weightsB.set(d, 95);
      diaryB.set(d, makeDiaryDay(d, 4200));
      reviewsB.set(d, { date: d, completeness: "fasting", note: null });
    }

    const mutated = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-10",
      programs: [makeProgram()],
      healthWeightsByDate: weightsB,
      diaryByDate: diaryB,
      historicalRecords: [],
      dayReviewsByDate: reviewsB,
    });

    const prefixBase = base.filter((row) => row.date <= mid);
    const prefixMutated = mutated.filter((row) => row.date <= mid);
    expect(prefixMutated).toEqual(prefixBase);
  });

  it("converges on steady expenditure from a biased starting estimate", () => {
    const start = "2026-01-01";
    const end = "2026-02-15"; // 46 days
    const dates = enumeratePlainDates(start, end);

    // True TDEE = 2600 kcal/day, intake = 2100 kcal/day -> -500 kcal/day -> -500/7700 kg/day
    const trueTdee = 2600;
    const intake = 2100;
    const dailyDeltaKg = (intake - trueTdee) / 7700;

    const weights = new Map<string, number>();
    const diary = new Map<string, DiaryDayInput>();
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i]!;
      weights.set(d, 82 + i * dailyDeltaKg);
      diary.set(d, makeDiaryDay(d, intake));
    }

    const series = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-20",
      programs: [makeProgram({ initialExpenditureKcal: 2200 })],
      healthWeightsByDate: weights,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });

    const last = series[series.length - 1]!;
    expect(last.algorithmVersion).toBe(COACHING_ALGORITHM_VERSION);
    expect(last.isHeld).toBe(false);
    expect(last.confidence).toBe("high");
    // Starting from 2200 prior, should converge close to true 2600 kcal/day
    expect(last.expenditureKcal).toBeGreaterThan(2500);
    expect(last.expenditureKcal).toBeLessThan(2700);
    expect(last.expenditureUncertaintyKcal).toBeLessThan(120);
    expect(last.weightVelocityKgPerWeek).toBeLessThan(-0.35);
    expect(last.weightVelocityKgPerWeek).toBeGreaterThan(-0.55);
  });

  it("resists single-day water/sodium weight spikes via Huber-damped EWMA", () => {
    const start = "2026-01-01";
    const end = "2026-01-30";
    const dates = enumeratePlainDates(start, end);

    const weightsClean = new Map<string, number>();
    const diary = new Map<string, DiaryDayInput>();
    for (const d of dates) {
      weightsClean.set(d, 78.0);
      diary.set(d, makeDiaryDay(d, 2400));
    }
    const weightsSpike = new Map(weightsClean);
    // Inject a massive +2.6 kg single-day water spike on day 25
    weightsSpike.set("2026-01-25", 80.6);

    const cleanSeries = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-01",
      programs: [makeProgram({ goalKind: "maintain", weeklyRatePct: 0 })],
      healthWeightsByDate: weightsClean,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });
    const spikeSeries = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-01",
      programs: [makeProgram({ goalKind: "maintain", weeklyRatePct: 0 })],
      healthWeightsByDate: weightsSpike,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });

    const spikeDayClean = cleanSeries.find((r) => r.date === "2026-01-25")!;
    const spikeDayMutated = spikeSeries.find((r) => r.date === "2026-01-25")!;
    // Trend moves by < 0.25 kg despite +2.6 kg scale jump
    expect(
      Math.abs(spikeDayMutated.trendWeightKg! - spikeDayClean.trendWeightKg!),
    ).toBeLessThan(0.25);
    // Expenditure moves by < 30 kcal/day on spike day
    expect(
      Math.abs(
        spikeDayMutated.expenditureKcal! - spikeDayClean.expenditureKcal!,
      ),
    ).toBeLessThan(30);
  });

  it("holds expenditure under sparse intake without counting missing days as zero", () => {
    const start = "2026-01-01";
    const end = "2026-02-05";
    const dates = enumeratePlainDates(start, end);

    const weights = new Map<string, number>();
    const diary = new Map<string, DiaryDayInput>();
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i]!;
      weights.set(d, 80.0);
      // Leave an 8-day intake gap from Jan 22..Jan 29 (travel / untracked)
      if (d < "2026-01-22" || d > "2026-01-29") {
        diary.set(d, makeDiaryDay(d, 2400));
      }
    }

    const series = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-02-10",
      programs: [makeProgram({ goalKind: "maintain", weeklyRatePct: 0 })],
      healthWeightsByDate: weights,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });

    const preGap = series.find((r) => r.date === "2026-01-21")!;
    const lastActive = series.find((r) => r.date === "2026-01-25")!;
    const duringGap = series.find((r) => r.date === "2026-01-28")!;
    expect(duringGap.intakeKcal).toBeNull();
    expect(duringGap.dayCompleteness).toBe("untracked");
    expect(duringGap.isHeld).toBe(true);
    expect(duringGap.holdReason).toBe("sparse_intake");
    // Expenditure held steady across the gap (NOT crashed by treating missing as 0!)
    expect(duringGap.expenditureKcal).toBeCloseTo(preGap.expenditureKcal!, 0);
    // Uncertainty strictly widens once hold engages
    expect(duringGap.expenditureUncertaintyKcal!).toBeGreaterThan(
      lastActive.expenditureUncertaintyKcal!,
    );
  });

  it("distinguishes explicit fasting (0 kcal) from untracked/partial days and asks only about uncertain days", () => {
    const start = "2026-01-01";
    const checkInDate = "2026-01-21";
    const dates = enumeratePlainDates(start, checkInDate);

    const weights = new Map<string, number>();
    const diary = new Map<string, DiaryDayInput>();
    for (const d of dates) {
      weights.set(d, 80.0);
      diary.set(d, makeDiaryDay(d, 2200));
    }
    // Jan 16: explicit intentional fasting via member review (0 kcal, valid, NOT uncertain)
    diary.delete("2026-01-16");
    // Jan 17: unusually low single snack on a past day -> uncertain (ask!)
    diary.set(
      "2026-01-17",
      makeDiaryDay("2026-01-17", 350, { eatenFoodCount: 1 }),
    );
    // Jan 18: partial food nutrition -> partial (ask!)
    diary.set(
      "2026-01-18",
      makeDiaryDay("2026-01-18", 1600, { kcalStatus: "partial" }),
    );
    // Jan 19: untracked day with NO planned/skipped items -> untracked (do NOT nag!)
    diary.delete("2026-01-19");

    const dayReviews = new Map([
      [
        "2026-01-16",
        {
          date: "2026-01-16",
          completeness: "fasting" as const,
          note: "24h fast",
        },
      ],
    ]);

    const program = makeProgram({ initialExpenditureKcal: 2400 });
    const series = computeCoachingSeries({
      from: start,
      to: checkInDate,
      asOfToday: "2026-01-22",
      programs: [program],
      healthWeightsByDate: weights,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: dayReviews,
    });

    const fastDay = series.find((r) => r.date === "2026-01-16")!;
    expect(fastDay.dayCompleteness).toBe("fasting");
    expect(fastDay.intakeKcal).toBe(0);
    expect(fastDay.intakeSource).toBe("fasting");
    expect(fastDay.needsReview).toBe(false);

    const proposal = buildCheckInProposal({
      checkInDate,
      program,
      seriesUpToCheckIn: series,
      previousTargetKcal: 2000,
    });
    expect(proposal.fastingDays14).toBe(1);
    // Only Jan 17 and Jan 18 are surfaced for review (not normal days, not fasting, not quiet untracked)
    expect(proposal.uncertainDays.map((d) => d.date)).toEqual([
      "2026-01-17",
      "2026-01-18",
    ]);
  });

  it("prevents double-counting across historical food_entry vs daily_intake, cutoverDate, and separates benchmarks", () => {
    const start = "2026-01-01";
    const end = "2026-01-10";
    const program = makeProgram({
      cutoverDate: "2026-01-05",
      sourcePrecedence: {
        intake: ["cubby_diary", "historical_import"],
        beforeCutoverIntake: ["historical_import", "cubby_diary"],
        weight: ["health_archive", "historical_import"],
      },
    });

    const healthWeights = new Map<string, number>([
      ["2026-01-03", 79.4], // Apple Health / InBody preferred over historical 80.5
    ]);
    const diary = new Map<string, DiaryDayInput>([
      // Before cutover (Jan 3): Cubby diary ALSO exists, but historical wins before cutover
      ["2026-01-03", makeDiaryDay("2026-01-03", 1800)],
      // On cutover (Jan 5): Cubby diary wins over historical
      ["2026-01-05", makeDiaryDay("2026-01-05", 2150)],
    ]);

    const historicalRecords: HistoricalRecordInput[] = [
      // Jan 3 has BOTH daily_intake (2000) AND 2 food_entries (900 + 1050 = 1950) at same rank:
      // food_entries win and NEVER sum with daily_intake!
      {
        recordKind: "daily_intake",
        date: "2026-01-03",
        source: "prior_quick",
        externalKey: "2026-01-03",
        sourcePrecedenceRank: 50,
        payload: {
          kind: "daily_intake",
          kcal: 2000,
          completeness: "complete",
          isEstimate: false,
        },
      },
      {
        recordKind: "food_entry",
        date: "2026-01-03",
        source: "prior_granular",
        externalKey: "2026-01-03:1",
        sourcePrecedenceRank: 50,
        payload: {
          kind: "food_entry",
          name: "Oats",
          kcal: 900,
          proteinG: 40,
          isEstimate: false,
        },
      },
      {
        recordKind: "food_entry",
        date: "2026-01-03",
        source: "prior_granular",
        externalKey: "2026-01-03:2",
        sourcePrecedenceRank: 50,
        payload: {
          kind: "food_entry",
          name: "Chicken bowl",
          kcal: 1050,
          proteinG: 80,
          isEstimate: false,
        },
      },
      {
        recordKind: "body_measurement",
        date: "2026-01-03",
        source: "prior_quick",
        externalKey: "w-2026-01-03",
        sourcePrecedenceRank: 50,
        payload: { kind: "body_measurement", weightKg: 80.5 },
      },
      // Imported benchmarks stay strictly separate from computed trend/expenditure
      {
        recordKind: "trend_benchmark",
        date: "2026-01-03",
        source: "prior_quick",
        externalKey: "tb-2026-01-03",
        sourcePrecedenceRank: 50,
        payload: { kind: "trend_benchmark", trendWeightKg: 99.9 },
      },
      {
        recordKind: "expenditure_benchmark",
        date: "2026-01-03",
        source: "prior_quick",
        externalKey: "eb-2026-01-03",
        sourcePrecedenceRank: 50,
        payload: { kind: "expenditure_benchmark", expenditureKcal: 4999 },
      },
      // Jan 5 also has historical intake, but cutoverDate is Jan 5 so Cubby diary wins
      {
        recordKind: "daily_intake",
        date: "2026-01-05",
        source: "prior_quick",
        externalKey: "2026-01-05",
        sourcePrecedenceRank: 50,
        payload: {
          kind: "daily_intake",
          kcal: 2900,
          completeness: "complete",
          isEstimate: false,
        },
      },
    ];

    const series = computeCoachingSeries({
      from: start,
      to: end,
      asOfToday: "2026-01-15",
      programs: [program],
      healthWeightsByDate: healthWeights,
      diaryByDate: diary,
      historicalRecords,
      dayReviewsByDate: new Map(),
    });

    const jan3 = series.find((r) => r.date === "2026-01-03")!;
    expect(jan3.intakeSource).toBe("historical_import");
    expect(jan3.intakeKcal).toBe(1950); // granular food entries only, never summed with 2000 or 1800
    expect(jan3.intakeProteinG).toBe(120);
    expect(jan3.scaleWeightKg).toBe(79.4); // health_archive beats historical 80.5
    expect(jan3.weightSource).toBe("health_archive");
    // Benchmarks present side-by-side without polluting computed trend/expenditure
    expect(jan3.trendWeightKg).toBe(79.4);
    expect(jan3.expenditureKcal).toBe(2400);
    expect(jan3.benchmarks).toEqual({
      trendWeightKg: 99.9,
      trendSource: "prior_quick",
      expenditureKcal: 4999,
      expenditureSource: "prior_quick",
      historicalTargetKcal: null,
      historicalTargetSource: null,
    });

    const jan5 = series.find((r) => r.date === "2026-01-05")!;
    expect(jan5.intakeSource).toBe("cubby_diary");
    expect(jan5.intakeKcal).toBe(2150);
  });

  it("applies a member's intake switch to history before their first program without backdating targets", () => {
    const date = "2026-01-04";
    const replay = (cutoverDate: string | null, effectiveFrom = "2026-01-05") =>
      computeCoachingSeries({
        from: date,
        to: date,
        asOfToday: "2026-01-05",
        programs: [
          makeProgram({
            effectiveFrom,
            cutoverDate,
            initialExpenditureKcal: 3500,
          }),
        ],
        diaryByDate: new Map([[date, makeDiaryDay(date, 1800)]]),
        historicalRecords: [
          {
            date,
            recordKind: "daily_intake",
            source: "prior_quick",
            externalKey: "day",
            sourcePrecedenceRank: 50,
            payload: {
              kind: "daily_intake",
              kcal: 2100,
              completeness: "complete",
              isEstimate: false,
            },
          },
        ],
        dayReviewsByDate: new Map(),
        healthWeightsByDate: new Map([[date, 70]]),
      })[0]!;
    const imported = replay("2026-01-05");
    expect(imported.intakeKcal).toBe(2100);
    expect(imported.intakeSource).toBe("historical_import");
    expect(imported.expenditureKcal).toBe(replay(null).expenditureKcal);
    expect(replay(date).intakeKcal).toBe(1800);
    expect(replay("2026-01-06", "2026-01-06")).toEqual(replay(null));
  });

  it("enforces calorie floor, weekly step clamps, and balanced weekday/weekend macro distribution", () => {
    const start = "2026-01-01";
    const checkInDate = "2026-01-26"; // Monday
    const dates = enumeratePlainDates(start, checkInDate);

    // Low expenditure person (1550 kcal) with aggressive loss rate -> must clamp at calorie floor
    const weights = new Map<string, number>();
    const diary = new Map<string, DiaryDayInput>();
    for (const d of dates) {
      weights.set(d, 58.0);
      diary.set(d, makeDiaryDay(d, 1550));
    }

    const program = makeProgram({
      goalKind: "lose",
      weeklyRatePct: 1.2,
      initialExpenditureKcal: 1550,
      calorieFloorKcal: 1300,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 2.0,
      dayDistribution: {
        mode: "weekday_weekend",
        weekendShiftPct: 15,
        weekendDays: ["sat", "sun"],
      },
    });

    const series = computeCoachingSeries({
      from: start,
      to: checkInDate,
      asOfToday: "2026-01-27",
      programs: [program],
      healthWeightsByDate: weights,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    });

    const proposal = buildCheckInProposal({
      checkInDate,
      program,
      seriesUpToCheckIn: series,
      previousTargetKcal: 1850,
    });

    // Weekly step clamp triggers first (1850 - 250 = 1600)
    expect(proposal.safetyAdjustments).toContain("weekly_step_clamped");
    expect(proposal.proposedTargetKcal).toBeGreaterThanOrEqual(1300);

    // With no previous target, aggressive deficit hits calorie floor (1300)
    const floorProposal = buildCheckInProposal({
      checkInDate,
      program,
      seriesUpToCheckIn: series,
      previousTargetKcal: null,
    });
    expect(floorProposal.safetyAdjustments).toContain("calorie_floor_applied");
    expect(floorProposal.proposedTargetKcal).toBe(1300);
    // Every single day in weekday/weekend distribution respects the 1300 floor!
    for (const dayTarget of Object.values(
      floorProposal.proposedMacroTargets!.byDay,
    )) {
      expect(dayTarget.kcal).toBeGreaterThanOrEqual(1300);
      expect(dayTarget.fatG).toBeGreaterThanOrEqual(30);
      expect(dayTarget.carbsG).toBeGreaterThanOrEqual(0);
    }

    // Weekday/weekend macro distribution preserves weekly average & keeps protein steady
    const balanced = buildWeeklyMacroTargets({
      averageKcal: 2100,
      referenceWeightKg: 75,
      calorieFloorKcal: 1200,
      proteinTargetMode: "g_per_kg",
      proteinTargetValue: 2.0,
      fatSharePct: 28,
      dayDistribution: {
        mode: "weekday_weekend",
        weekendShiftPct: 15,
        weekendDays: ["sat", "sun"],
      },
    });
    expect(balanced.targets.byDay.sat.kcal).toBeGreaterThan(
      balanced.targets.byDay.mon.kcal,
    );
    expect(balanced.targets.byDay.sat.proteinG).toBe(
      balanced.targets.byDay.mon.proteinG,
    );
    expect(Math.abs(balanced.targets.average.kcal - 2100)).toBeLessThanOrEqual(
      5,
    );
  });

  it("computes mostRecentCheckInDate accurately across weekday wrap-around", () => {
    // 2026-01-28 is a Wednesday (weekday = 3)
    expect(mostRecentCheckInDate("2026-01-28", 3)).toBe("2026-01-28");
    expect(mostRecentCheckInDate("2026-01-28", 1)).toBe("2026-01-26"); // Monday
    expect(mostRecentCheckInDate("2026-01-28", 5)).toBe("2026-01-23"); // Previous Friday
  });
});

describe("coaching-algorithm meal coverage and replay cost", () => {
  const ALL_SLOTS = ["breakfast", "dinner", "lunch"] as const;

  function runSeries(
    diary: Map<string, DiaryDayInput>,
    options: {
      from?: string;
      to?: string;
      reviews?: Map<
        string,
        { date: string; completeness: "complete"; note: null }
      >;
      historical?: HistoricalRecordInput[];
    } = {},
  ) {
    return computeCoachingSeries({
      from: options.from ?? "2026-03-01",
      to: options.to ?? "2026-03-20",
      asOfToday: "2026-04-01",
      programs: [makeProgram({ effectiveFrom: "2026-03-01" })],
      healthWeightsByDate: new Map(),
      diaryByDate: diary,
      historicalRecords: options.historical ?? [],
      dayReviewsByDate: options.reviews ?? new Map(),
    });
  }

  function patternedDiary() {
    const diary = new Map<string, DiaryDayInput>();
    for (const date of enumeratePlainDates("2026-03-01", "2026-03-14")) {
      diary.set(date, makeDiaryDay(date, 2300, { mealSlots: ALL_SLOTS }));
    }
    return diary;
  }

  it("flags a past day missing a usually logged meal once a pattern exists", () => {
    const diary = patternedDiary();
    diary.set(
      "2026-03-15",
      makeDiaryDay("2026-03-15", 1500, { mealSlots: ["breakfast", "lunch"] }),
    );
    const day = runSeries(diary).find((d) => d.date === "2026-03-15")!;
    expect(day.dayCompleteness).toBe("uncertain");
    expect(day.reviewReason).toBe("missing_usual_meal");
    expect(day.needsReview).toBe(true);
  });

  it("keeps a full-calorie day complete even when a usual meal slot is absent", () => {
    const diary = patternedDiary();
    diary.set(
      "2026-03-15",
      makeDiaryDay("2026-03-15", 2400, { mealSlots: ["breakfast", "lunch"] }),
    );
    const day = runSeries(diary).find((d) => d.date === "2026-03-15")!;
    expect(day.dayCompleteness).toBe("complete");
  });

  it("needs several reference days before judging meal coverage", () => {
    const diary = new Map<string, DiaryDayInput>();
    for (const date of enumeratePlainDates("2026-03-01", "2026-03-03")) {
      diary.set(date, makeDiaryDay(date, 2300, { mealSlots: ALL_SLOTS }));
    }
    diary.set(
      "2026-03-04",
      makeDiaryDay("2026-03-04", 1500, { mealSlots: ["lunch"] }),
    );
    const day = runSeries(diary).find((d) => d.date === "2026-03-04")!;
    expect(day.reviewReason).not.toBe("missing_usual_meal");
  });

  it("lets the member's review override an inferred missing meal", () => {
    const diary = patternedDiary();
    diary.set(
      "2026-03-15",
      makeDiaryDay("2026-03-15", 1500, { mealSlots: ["breakfast", "lunch"] }),
    );
    const day = runSeries(diary, {
      reviews: new Map([
        [
          "2026-03-15",
          { date: "2026-03-15", completeness: "complete", note: null },
        ],
      ]),
    }).find((d) => d.date === "2026-03-15")!;
    expect(day.dayCompleteness).toBe("complete");
    expect(day.completenessSource).toBe("member_review");
    expect(day.needsReview).toBe(false);
    expect(day.intakeKcal).toBe(1500);
  });

  it("keeps incomplete calories partial even with all usual meals and a high total", () => {
    const diary = patternedDiary();
    diary.set(
      "2026-03-15",
      makeDiaryDay("2026-03-15", 2250, {
        kcalStatus: "partial",
        mealSlots: ALL_SLOTS,
      }),
    );
    diary.set(
      "2026-03-16",
      makeDiaryDay("2026-03-16", 2250, {
        kcalStatus: "partial",
        mealSlots: ALL_SLOTS,
      }),
    );
    const series = runSeries(diary);
    const partialDay = series.find((d) => d.date === "2026-03-15")!;
    expect(partialDay.dayCompleteness).toBe("partial");
    expect(partialDay.needsReview).toBe(true);
    const stillPartial = series.find((d) => d.date === "2026-03-16")!;
    expect(stillPartial.dayCompleteness).toBe("partial");
    expect(stillPartial.reviewReason).toBe("incomplete_food_nutrition");
  });

  it("counts a day once when Diary and an imported mirror both cover it", () => {
    const diary = new Map([["2026-03-05", makeDiaryDay("2026-03-05", 2100)]]);
    const historical: HistoricalRecordInput[] = [
      {
        recordKind: "daily_intake",
        date: "2026-03-05",
        source: "synthetic_app",
        externalKey: "day-1",
        sourcePrecedenceRank: 10,
        payload: {
          kind: "daily_intake",
          kcal: 2100,
          completeness: "complete",
          isEstimate: false,
        },
      },
      {
        recordKind: "food_entry",
        date: "2026-03-05",
        source: "synthetic_app",
        externalKey: "food-1",
        sourcePrecedenceRank: 10,
        payload: {
          kind: "food_entry",
          name: "Synthetic oats",
          kcal: 900,
          isEstimate: false,
        },
      },
    ];
    const day = runSeries(diary, {
      historical,
      to: "2026-03-05",
    }).find((d) => d.date === "2026-03-05")!;
    expect(day.intakeKcal).toBe(2100);
    expect(day.intakeSource).toBe("cubby_diary");
  });

  it("replays three years of daily evidence quickly and deterministically", () => {
    const from = "2024-01-01";
    const to = "2026-12-31";
    const dates = enumeratePlainDates(from, to);
    const diary = new Map<string, DiaryDayInput>();
    const weights = new Map<string, number>();
    dates.forEach((date, i) => {
      diary.set(
        date,
        makeDiaryDay(date, 2100 + ((i * 37) % 400), { mealSlots: ALL_SLOTS }),
      );
      if (i % 2 === 0) weights.set(date, 85 - i * 0.01 + ((i * 7) % 5) * 0.1);
    });
    const params = {
      from,
      to,
      asOfToday: "2027-01-01",
      programs: [makeProgram({ effectiveFrom: from })],
      healthWeightsByDate: weights,
      diaryByDate: diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
    };
    const started = performance.now();
    const first = computeCoachingSeries(params);
    const elapsed = performance.now() - started;
    expect(first).toHaveLength(dates.length);
    // Generous ceiling for CI; a full replay is a few milliseconds locally.
    expect(elapsed).toBeLessThan(1500);
    expect(computeCoachingSeries(params)).toEqual(first);
  });
});

describe("coaching-algorithm v3 open days, baselines and diagnostics", () => {
  const FROM = "2026-01-01";

  /** Steady 2,400 kcal at 80 kg unless a day is overridden or removed. */
  function makeEvidence(to: string) {
    const dates = enumeratePlainDates(FROM, to);
    return {
      weights: new Map(dates.map((d) => [d, 80])),
      diary: new Map(dates.map((d) => [d, makeDiaryDay(d, 2400)])),
    };
  }

  function run(
    evidence: ReturnType<typeof makeEvidence>,
    params: Partial<ComputeSeriesParams> & { to: string; asOfToday: string },
  ) {
    return computeCoachingSeries({
      from: FROM,
      programs: [makeProgram({ goalKind: "maintain", weeklyRatePct: 0 })],
      healthWeightsByDate: evidence.weights,
      diaryByDate: evidence.diary,
      historicalRecords: [],
      dayReviewsByDate: new Map(),
      ...params,
    });
  }

  function expenditureOf(day: ReturnType<typeof run>[number]) {
    return {
      expenditureKcal: day.expenditureKcal,
      expenditureUncertaintyKcal: day.expenditureUncertaintyKcal,
      isHeld: day.isHeld,
      holdReason: day.holdReason,
      confidence: day.confidence,
      expenditureStatus: day.expenditureStatus,
      lastExpenditureUpdateDate: day.lastExpenditureUpdateDate,
      updateBreakdown: day.updateBreakdown,
    };
  }

  it("shows today's weigh-in and food at once but carries yesterday's expenditure, then evaluates the day once it closes", () => {
    const today = "2026-02-01";
    const yesterday = "2026-01-31";
    const evidence = makeEvidence(today);
    for (const d of ["2026-01-25", "2026-01-27", "2026-01-29"]) {
      evidence.diary.set(d, makeDiaryDay(d, 1500, { kcalStatus: "partial" }));
    }
    evidence.diary.set(today, makeDiaryDay(today, 420, { eatenFoodCount: 1 }));
    evidence.weights.set(today, 79);

    const open = run(evidence, { to: today, asOfToday: today });
    const closedDay = open.find((d) => d.date === yesterday)!;
    const openDay = open.at(-1)!;
    expect(closedDay.expenditureStatus).toBe("active");
    expect(expenditureOf(openDay)).toEqual(expenditureOf(closedDay));
    expect(openDay.scaleWeightKg).toBe(79);
    expect(openDay.trendWeightKg!).toBeLessThan(closedDay.trendWeightKg!);
    expect(openDay.intakeKcal).toBe(420);
    expect(openDay.dayCompleteness).toBe("partial");
    expect(openDay.needsReview).toBe(false);

    // A planned-ahead range keeps carrying the same closed day.
    const ahead = run(evidence, { to: "2026-02-04", asOfToday: today });
    expect(expenditureOf(ahead.at(-1)!)).toEqual(expenditureOf(closedDay));

    // Midnight passes: the low fourth incomplete day now closes and counts.
    const rolled = run(evidence, { to: today, asOfToday: "2026-02-02" });
    expect(rolled.find((d) => d.date === yesterday)).toEqual(closedDay);
    expect(rolled.at(-1)).toMatchObject({
      dayCompleteness: "uncertain",
      needsReview: true,
      isHeld: true,
      holdReason: "excessive_partial_days",
      expenditureStatus: "held",
      lastExpenditureUpdateDate: yesterday,
      updateBreakdown: null,
      expenditureKcal: closedDay.expenditureKcal,
    });
    expect(rolled.at(-1)!.expenditureUncertaintyKcal!).toBeGreaterThan(
      closedDay.expenditureUncertaintyKcal!,
    );

    // A fully logged day instead updates the estimate when it closes.
    evidence.diary.set(today, makeDiaryDay(today, 2400));
    expect(
      run(evidence, { to: today, asOfToday: "2026-02-02" }).at(-1),
    ).toMatchObject({
      isHeld: false,
      expenditureStatus: "active",
      lastExpenditureUpdateDate: today,
      updateBreakdown: { date: today },
    });
  });

  it("starts from the program baseline when the first day is today", () => {
    const evidence = makeEvidence(FROM);
    const first = (programs: CoachingProgramConfig[]) =>
      run(evidence, { to: FROM, asOfToday: FROM, programs })[0]!;
    expect(first([makeProgram()])).toMatchObject({
      expenditureKcal: 2400,
      expenditureStatus: "initial_baseline",
      isHeld: true,
      holdReason: "insufficient_history",
      confidence: "low",
      lastExpenditureUpdateDate: null,
    });
    evidence.weights.clear();
    expect(
      first([
        makeProgram({ initialExpenditureKcal: null, activeTargetKcal: null }),
      ]),
    ).toMatchObject({
      expenditureKcal: null,
      expenditureUncertaintyKcal: null,
      expenditureStatus: "none",
      confidence: "none",
    });
  });

  it("seeds evidence older than the first program from its baseline, and later programs never reset what was learned", () => {
    const to = "2026-02-10";
    const asOfToday = "2026-02-11";
    const evidence = makeEvidence(to);
    const first = makeProgram({
      effectiveFrom: "2026-01-04",
      initialExpenditureKcal: 2900,
    });
    const single = run(evidence, { to, asOfToday, programs: [first] });
    // Not the 31 kcal/kg default (2,480 at 80 kg).
    expect(single[0]).toMatchObject({
      expenditureKcal: 2900,
      expenditureStatus: "initial_baseline",
    });
    const firstUpdate = single.find((d) => d.lastExpenditureUpdateDate)!;
    expect(firstUpdate.expenditureStatus).toBe("active");
    expect(firstUpdate.updateBreakdown!.previousExpenditureKcal).toBe(2900);

    const versioned = run(evidence, {
      to,
      asOfToday,
      programs: [
        { ...first, effectiveTo: "2026-01-31" },
        makeProgram({
          effectiveFrom: "2026-02-01",
          initialExpenditureKcal: 1500,
        }),
      ],
    });
    expect(versioned.map(expenditureOf)).toEqual(single.map(expenditureOf));

    // Empty days before any evidence are not given a backdated estimate.
    const padded = run(evidence, {
      from: "2025-12-25",
      to: "2025-12-31",
      asOfToday,
      programs: [first],
    });
    expect(padded.every((d) => d.expenditureStatus === "none")).toBe(true);
  });

  it("caps confidence below high for repeated clipped updates and for partial days", () => {
    const to = "2026-03-01";
    const asOfToday = "2026-03-02";
    const steady = run(makeEvidence(to), { to, asOfToday });
    expect(steady.at(-1)!.confidence).toBe("high");

    const partial = makeEvidence(to);
    const markPartial = (date: string) =>
      partial.diary.set(
        date,
        makeDiaryDay(date, 1500, { kcalStatus: "partial" }),
      );
    markPartial("2026-02-20");
    expect(run(partial, { to, asOfToday }).at(-1)!.confidence).toBe("high");
    markPartial("2026-02-23");
    expect(run(partial, { to, asOfToday }).at(-1)!.confidence).toBe("medium");

    // A lasting jump in logged intake puts each observation past the clip.
    const jump = makeEvidence(to);
    for (const d of enumeratePlainDates("2026-02-19", to)) {
      jump.diary.set(d, makeDiaryDay(d, 3800));
    }
    const jumped = run(jump, { to, asOfToday });
    const clipped = jumped.filter((d) => d.wasInnovationClipped);
    expect(clipped.length).toBeGreaterThanOrEqual(3);
    expect(clipped[0]!.updateBreakdown!.innovationClipped).toBe(true);
    expect(clipped[0]!.confidence).toBe("high");
    expect(clipped[2]!.confidence).toBe("medium");
    expect(clipped[2]!.expenditureUncertaintyKcal!).toBeLessThan(130);
  });

  it("keeps untracked days null, fasting at zero, and partial days out of the intake mean", () => {
    const to = "2026-01-31";
    const asOfToday = "2026-02-01";
    const evidence = makeEvidence(to);
    evidence.diary.delete("2026-01-22");
    evidence.diary.set(
      "2026-01-24",
      makeDiaryDay("2026-01-24", 300, { kcalStatus: "partial" }),
    );
    evidence.diary.set(
      "2026-01-26",
      makeDiaryDay("2026-01-26", 0, { kcal: null, kcalStatus: "unavailable" }),
    );
    const states = run(evidence, { to, asOfToday });
    const day = (date: string) => states.find((d) => d.date === date)!;
    expect(day("2026-01-22")).toMatchObject({
      intakeKcal: null,
      dayCompleteness: "untracked",
    });
    expect(day("2026-01-26").intakeKcal).toBeNull();
    expect(day(to).updateBreakdown).toMatchObject({
      validIntakeDays: 11,
      meanValidIntakeKcal: 2400,
    });

    const fasted = run(evidence, {
      to,
      asOfToday,
      dayReviewsByDate: new Map([
        [
          "2026-01-22",
          { date: "2026-01-22", completeness: "fasting" as const, note: null },
        ],
      ]),
    });
    expect(fasted.find((d) => d.date === "2026-01-22")!.intakeKcal).toBe(0);
    expect(fasted.at(-1)!.updateBreakdown).toMatchObject({
      validIntakeDays: 12,
      meanValidIntakeKcal: 2200,
    });
    expect(
      summarizeCoachingDiagnostics({
        states: fasted,
        asOfToday,
        program: null,
      }).coverageSummary,
    ).toMatchObject({
      asOfClosedDate: to,
      validIntakeDays: 12,
      fastingDays: 1,
      partialOrUncertainDays: 2,
      maxPartialOrUncertainDays: 3,
    });
  });

  it("breaks an update into parts that add up", () => {
    const to = "2026-01-31";
    const evidence = makeEvidence(to);
    enumeratePlainDates(FROM, to).forEach((d, i) =>
      evidence.weights.set(d, 80 - i * 0.06),
    );
    const states = run(evidence, { to, asOfToday: "2026-02-01" });
    const b = states.at(-1)!.updateBreakdown!;
    expect(b.windowDays).toBe(14);
    expect(b.impliedDailyStorageKcal).toBeLessThan(0);
    expect(b.trendWeightDeltaKg).toBeCloseTo(
      b.trendWeightEndKg - b.trendWeightStartKg,
      4,
    );
    expect(b.impliedDailyStorageKcal).toBeCloseTo(
      (b.trendWeightDeltaKg * 7700) / b.windowDays,
      0,
    );
    expect(b.observedTdeeKcal).toBeCloseTo(
      b.meanValidIntakeKcal - b.impliedDailyStorageKcal,
      5,
    );
    expect(b.nextExpenditureKcal).toBe(states.at(-1)!.expenditureKcal);
    expect(b.previousExpenditureKcal).toBe(states.at(-2)!.expenditureKcal);
    expect(b.appliedDeltaKcal).toBeCloseTo(
      b.nextExpenditureKcal - b.previousExpenditureKcal,
      5,
    );
  });

  it("lists an unmet resume criterion exactly when updates are paused", () => {
    // Deterministic, irregular logging that reaches every hold reason.
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const seenCodes = new Set<string>();
    for (let scenario = 0; scenario < 30; scenario++) {
      const to = "2026-02-19";
      const evidence = makeEvidence(to);
      const weighShare = random();
      const logShare = 0.4 + random() * 0.6;
      const weighStart = scenario % 3 === 0 ? "2026-01-06" : FROM;
      for (const d of enumeratePlainDates(FROM, to)) {
        if (d < weighStart || random() > weighShare) evidence.weights.delete(d);
        const roll = random();
        if (roll > logShare) evidence.diary.delete(d);
        else if (roll < 0.15) {
          evidence.diary.set(
            d,
            makeDiaryDay(d, 1500, { kcalStatus: "partial" }),
          );
        }
      }
      const states = run(evidence, { to, asOfToday: "2026-02-20" });
      for (let end = 1; end <= states.length; end++) {
        const prefix = states.slice(0, end);
        const { resumeCriteria } = summarizeCoachingDiagnostics({
          states: prefix,
          asOfToday: "2026-02-20",
          program: null,
        });
        const unmet = resumeCriteria.filter((c) => !c.satisfied);
        expect(unmet.length > 0).toBe(prefix.at(-1)!.isHeld);
        expect(resumeCriteria.slice(0, unmet.length)).toEqual(unmet);
        expect(resumeCriteria.length > 0).toBe(prefix.at(-1)!.isHeld);
        for (const c of unmet) seenCodes.add(c.code);
      }
    }
    expect([...seenCodes].sort()).toEqual([
      "history_days",
      "intake_recency",
      "partial_days",
      "valid_intake_days",
      "weigh_in_count",
      "weigh_in_distribution",
      "weigh_in_recency",
    ]);
  });

  it("projects the program's capped pace and stops at the target weight", () => {
    const to = "2026-01-31";
    const states = run(makeEvidence(to), { to, asOfToday: to });
    const diagnose = (overrides: Partial<CoachingProgramConfig> | null) =>
      summarizeCoachingDiagnostics({
        states,
        asOfToday: to,
        program: overrides ? makeProgram(overrides) : null,
      });
    const lose = diagnose({ weeklyRatePct: 9, targetWeightKg: null });
    expect(lose.projectedWeightPoints).toHaveLength(14);
    expect(lose.projectedWeightPoints[0]!.date).toBe("2026-02-01");
    // 80 kg at the 1.5%/week cap for two weeks.
    expect(lose.projectedWeightPoints.at(-1)).toEqual({
      date: "2026-02-14",
      projectedWeightKg: 77.6,
    });
    expect(
      diagnose({
        weeklyRatePct: 1,
        targetWeightKg: 79.5,
      }).projectedWeightPoints.at(-1)!.projectedWeightKg,
    ).toBe(79.5);
    expect(
      diagnose({
        goalKind: "maintain",
        weeklyRatePct: 0,
        targetWeightKg: null,
      }).projectedWeightPoints,
    ).toEqual([]);
    expect(diagnose(null).projectedWeightPoints).toEqual([]);

    // Manual mode names itself even while the estimate keeps updating.
    const manual = diagnose({ coachingMode: "manual" });
    expect(manual.expenditureStatus).toBe("active");
    expect(manual.resumeCriteria.map((c) => c.code)).toEqual(["manual_mode"]);
  });

  it("never treats non-fasting zero daily_intake records as valid 0 kcal intake", () => {
    const from = "2026-01-01";
    const to = "2026-01-20";
    const weights = new Map<string, number>();
    const baseRecords: HistoricalRecordInput[] = [];
    for (let i = 0; i < 20; i++) {
      const date = shiftPlainDate(from, i);
      weights.set(date, 80);
      if (i !== 10) {
        baseRecords.push({
          recordKind: "daily_intake",
          date,
          source: "synthetic_import",
          externalKey: `day-${i}`,
          sourcePrecedenceRank: 0,
          payload: {
            kind: "daily_intake",
            kcal: 2400,
            completeness: "complete",
            isEstimate: false,
          },
        });
      }
    }
    const withMissingDay = computeCoachingSeries({
      from,
      to,
      asOfToday: "2026-01-21",
      programs: [
        makeProgram({ effectiveFrom: from, initialExpenditureKcal: 2400 }),
      ],
      healthWeightsByDate: weights,
      diaryByDate: new Map(),
      historicalRecords: baseRecords,
      dayReviewsByDate: new Map(),
    });
    const withNonFastingZero = computeCoachingSeries({
      from,
      to,
      asOfToday: "2026-01-21",
      programs: [
        makeProgram({ effectiveFrom: from, initialExpenditureKcal: 2400 }),
      ],
      healthWeightsByDate: weights,
      diaryByDate: new Map(),
      historicalRecords: [
        ...baseRecords,
        {
          recordKind: "daily_intake",
          date: shiftPlainDate(from, 10),
          source: "synthetic_import",
          externalKey: "day-10",
          sourcePrecedenceRank: 0,
          payload: {
            kind: "daily_intake",
            kcal: 0,
            completeness: "complete",
            isEstimate: false,
          },
        },
      ],
      dayReviewsByDate: new Map(),
    });

    const day10 = withNonFastingZero[10]!;
    expect(day10.dayCompleteness).toBe("untracked");
    expect(day10.intakeKcal).toBeNull();
    expect(withNonFastingZero.at(-1)!.expenditureKcal).toBe(
      withMissingDay.at(-1)!.expenditureKcal,
    );
    expect(
      withNonFastingZero.at(-1)!.updateBreakdown?.meanValidIntakeKcal,
    ).toBe(2400);

    // Partial zero-kcal records must also normalize to untracked so they never
    // inflate partialOrUncertainDays or trigger excessive_partial_days.
    const withFourPartialZeros = computeCoachingSeries({
      from,
      to,
      asOfToday: "2026-01-21",
      programs: [
        makeProgram({ effectiveFrom: from, initialExpenditureKcal: 2400 }),
      ],
      healthWeightsByDate: weights,
      diaryByDate: new Map(),
      historicalRecords: [
        ...baseRecords.filter((r) => r.date < shiftPlainDate(from, 14)),
        ...[14, 15, 16, 17].map((idx) => ({
          recordKind: "daily_intake" as const,
          date: shiftPlainDate(from, idx),
          source: "synthetic_import",
          externalKey: `partial-zero-${idx}`,
          sourcePrecedenceRank: 0,
          payload: {
            kind: "daily_intake" as const,
            kcal: 0,
            completeness: "partial" as const,
            isEstimate: false,
          },
        })),
        ...baseRecords.filter((r) => r.date >= shiftPlainDate(from, 18)),
      ],
      dayReviewsByDate: new Map(),
    });
    expect(withFourPartialZeros[14]!.dayCompleteness).toBe("untracked");
    expect(withFourPartialZeros[14]!.intakeKcal).toBeNull();
    expect(withFourPartialZeros.at(-1)!.holdReason).not.toBe(
      "excessive_partial_days",
    );
  });
});
