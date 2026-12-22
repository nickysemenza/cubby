import {
  type CoachingDailyStateOut,
  type CoachingOverviewOut,
  EXPENDITURE_STATUS_LABELS,
} from "@cubby/schemas/coaching";
import { describe, expect, it } from "vite-plus/test";

import {
  COACHING_DIAGNOSTICS,
  makeCoachingDay,
  makeCoachingOverview,
} from "~/domains/coaching/coaching-overview.fixtures";
import { formatResumeCriterion } from "~/lib/coaching-format";

import { evaluateReadiness, summarizeReplay } from "./readiness";

const evaluate = (overview: CoachingOverviewOut, healthConnected = true) =>
  evaluateReadiness(
    overview,
    summarizeReplay(overview.series),
    healthConnected,
  );

describe("coaching readiness", () => {
  it("uses closed-day coverage independently of chart rows and honors server resume criteria", () => {
    const openDay = makeCoachingDay("2026-04-14", {
      dayCompleteness: "uncertain",
      scaleWeightKg: null,
    });
    const overview = makeCoachingOverview({
      series: [openDay],
      coverageSummary: {
        ...COACHING_DIAGNOSTICS.coverageSummary,
        partialOrUncertainDays: 3,
      },
    });

    expect(evaluate(overview).overall).toBe("ready");

    const criterion = {
      code: "partial_days",
      satisfied: false,
      label: "Partial or uncertain days",
      current: 4,
      required: 3,
      actionHint: "Review uncertain days and leave incomplete days partial.",
    } as const;
    const held = evaluate({
      ...overview,
      expenditureStatus: "held",
      resumeCriteria: [criterion],
    });
    const detail =
      "4 / 3 max · Partial or uncertain days · Review uncertain days and leave incomplete days partial.";
    expect(formatResumeCriterion(criterion)).toBe(detail);
    expect(held.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "intake_stream",
          status: "attention",
          detail,
        }),
        expect.objectContaining({
          key: "expenditure_stability",
          status: "attention",
          detail,
        }),
      ]),
    );
    expect(
      evaluate({
        ...overview,
        expenditureStatus: "initial_baseline",
      }).overall,
    ).toBe("in_progress");
    expect(EXPENDITURE_STATUS_LABELS.initial_baseline).toBe("Initial baseline");
  });

  it("computes replay benchmark deltas without blending benchmarks into computed series", () => {
    const series: CoachingDailyStateOut[] = [
      makeCoachingDay("2026-04-10", {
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
      makeCoachingDay("2026-04-11", {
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

    const summary = summarizeReplay(series);
    expect(summary.trendWeightKg).toMatchObject({
      pairedDays: 2,
      latestDate: "2026-04-11",
      latestComputed: 75.0,
      latestImported: 75.2,
    });
    expect(summary.trendWeightKg?.meanDelta).toBeCloseTo(0, 6);
    expect(summary.trendWeightKg?.meanAbsoluteDelta).toBeCloseTo(0.2, 6);
    expect(summary.expenditureKcal?.pairedDays).toBe(2);
    expect(summary.expenditureKcal?.meanDelta).toBeCloseTo(-10, 6);
    expect(summary.expenditureKcal?.meanAbsoluteDelta).toBeCloseTo(30, 6);
    expect(summary.targetDays).toBe(2);
    expect(summary.latestTargetKcal).toBe(2150);
    expect(summary.sources).toEqual(["prior_tracker_quick"]);
  });

  it("evaluates independent switch readiness across ready, sparse/held, and unconfigured states", () => {
    const ready = evaluate(makeCoachingOverview());
    expect(ready.overall).toBe("ready");
    expect(ready.readyRequiredCount).toBe(ready.totalRequiredCount);

    const sparseSeries = [
      makeCoachingDay("2026-04-13", {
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
    const inProgress = evaluate(
      makeCoachingOverview({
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
      false,
    );
    expect(inProgress.overall).toBe("in_progress");
    expect(inProgress.readyRequiredCount).toBeLessThan(
      inProgress.totalRequiredCount,
    );

    const setupNeeded = evaluate(
      makeCoachingOverview({ program: null }),
      false,
    );
    expect(setupNeeded.overall).toBe("setup_needed");
  });

  it("lets manual mode satisfy only the adaptive check", () => {
    const program = {
      ...makeCoachingOverview().program!,
      coachingMode: "manual" as const,
    };
    const manual = makeCoachingOverview({
      program,
      latestState: null,
      expenditureStatus: "none",
    });
    expect(evaluate(manual).overall).toBe("ready");

    const blocked = evaluate({
      ...manual,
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
    });
    expect(blocked.overall).toBe("in_progress");
    expect(
      blocked.items
        .filter((item) => item.status === "attention")
        .map((item) => item.key),
    ).toEqual(["uncertain_days"]);
  });

  it("suggests Apple Health only when weigh-ins are short and no phone shares them", () => {
    const short = makeCoachingOverview({
      coverageSummary: {
        ...COACHING_DIAGNOSTICS.coverageSummary,
        weighInDays: 1,
      },
    });
    const detail = (healthConnected: boolean, overview = short) =>
      evaluate(overview, healthConnected).items.find(
        (item) => item.key === "weight_stream",
      )?.detail;
    expect(detail(false)).toContain("Connect Apple Health on iPhone");
    expect(detail(true)).not.toContain("Connect Apple Health");
    expect(detail(false, makeCoachingOverview())).not.toContain(
      "Connect Apple Health",
    );
  });
});
