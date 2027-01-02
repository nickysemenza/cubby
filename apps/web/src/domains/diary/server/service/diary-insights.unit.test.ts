import type { DiaryWeekDay } from "@cubby/schemas/diary";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDiaryDayRecordState,
  buildDiaryWeekInsights,
  diaryGapReasonLabel,
} from "./diary-insights";

function makeDay(
  overrides: Partial<DiaryWeekDay> & { date: string },
): DiaryWeekDay {
  return {
    status: "logged",
    entries: 2,
    eaten: 2,
    planned: 0,
    skipped: 0,
    hasEstimates: false,
    projectedHasEstimates: false,
    nutrition: {
      kcal: 2000,
      protein: 150,
      carbs: 200,
      fat: 65,
      fiber: 30,
    },
    projectedNutrition: {
      kcal: 2000,
      protein: 150,
      carbs: 200,
      fat: 65,
      fiber: 30,
    },
    mealTypes: [],
    review: null,
    targets: { kcal: 2000, protein: 150, carbs: 200, fat: 65 },
    ...overrides,
  };
}

describe("diary-insights", () => {
  it("classifies day record states with review precedence and future dates", () => {
    const today = "2026-09-20";
    expect(
      buildDiaryDayRecordState(
        makeDay({ date: "2026-09-21", status: "empty", eaten: 0, entries: 0 }),
        today,
      ),
    ).toMatchObject({ kind: "upcoming", label: "Upcoming", isSettled: false });

    expect(
      buildDiaryDayRecordState(
        makeDay({
          date: "2026-09-19",
          status: "partial",
          review: {
            completeness: "fasting",
            note: null,
            reviewedAt: new Date("2026-09-19T20:00:00Z"),
          },
        }),
        today,
      ),
    ).toMatchObject({
      kind: "reviewed_fasting",
      label: "Fasting",
      isSettled: true,
    });

    expect(diaryGapReasonLabel("missing_alternatives")).toBe(
      "Some alternatives lack nutrition",
    );
  });

  it("computes completeness counts, combined contributors, and macro trends excluding incomplete days", () => {
    const days: DiaryWeekDay[] = [
      makeDay({
        date: "2026-09-18",
        nutrition: { kcal: 2000, protein: 150, carbs: 200, fat: 65, fiber: 30 },
        contributors: {
          actual: {
            largest: [
              {
                name: "Oatmeal",
                intakeState: "logged",
                kcal: 400,
                gapReasons: [],
              },
            ],
            gaps: [],
            gapCount: 0,
          },
          projected: {
            largest: [
              {
                name: "Oatmeal",
                intakeState: "logged",
                kcal: 400,
                gapReasons: [],
              },
            ],
            gaps: [],
            gapCount: 0,
          },
        },
      }),
      makeDay({
        date: "2026-09-19",
        nutrition: { kcal: 2200, protein: 160, carbs: 220, fat: 70, fiber: 32 },
        contributors: {
          actual: {
            largest: [
              {
                name: "Oatmeal",
                intakeState: "logged",
                kcal: 450,
                gapReasons: ["estimated"],
              },
            ],
            gaps: [
              {
                name: "Mystery soup",
                intakeState: "logged",
                kcal: null,
                gapReasons: ["no_data"],
              },
            ],
            gapCount: 2,
          },
          projected: {
            largest: [
              {
                name: "Oatmeal",
                intakeState: "logged",
                kcal: 450,
                gapReasons: ["estimated"],
              },
            ],
            gaps: [],
            gapCount: 0,
          },
        },
      }),
      makeDay({
        date: "2026-09-20",
        status: "partial",
        review: {
          completeness: "partial",
          note: "Missed dinner",
          reviewedAt: new Date("2026-09-20T21:00:00Z"),
        },
        nutrition: { kcal: 900, protein: 50, carbs: 90, fat: 30, fiber: 10 },
      }),
    ];

    const insights = buildDiaryWeekInsights(days, "2026-09-20");
    expect(insights.completeness).toMatchObject({
      settled: 2,
      open: 1,
      calorieGaps: 0,
    });
    expect(insights.contributors.actual.foods[0]).toMatchObject({
      name: "Oatmeal",
      kcalLower: 850,
      isEstimated: true,
    });
    expect(insights.contributors.actual.unlistedGapCount).toBe(1);
    expect(insights.contributors.actual.gaps[0]?.reasonLabels).toEqual([
      "Nutrition missing",
    ]);

    const kcalTrend = insights.macroTrends.find((t) => t.nutrient === "kcal");
    expect(kcalTrend).toMatchObject({
      averageLower: 2100,
      days: 2,
      incompleteDays: 1,
      adherenceLabel: "On target",
      adherenceTone: "positive",
    });
  });
});
