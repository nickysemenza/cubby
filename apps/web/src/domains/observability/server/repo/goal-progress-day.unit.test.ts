import { describe, expect, it } from "vite-plus/test";

import {
  computeGoalTrend,
  computeHouseholdGoalFractions,
  type GoalProgressPoint,
} from "./goal-progress-day";

describe("computeGoalTrend", () => {
  const today = "2026-12-31";

  it("returns null with fewer than two saved days", () => {
    expect(computeGoalTrend([], { done: 10, total: 20 }, today)).toBeNull();
    expect(
      computeGoalTrend(
        [{ day: "2026-12-30", done: 8, total: 20 }],
        { done: 10, total: 20 },
        today,
      ),
    ).toBeNull();
  });

  it("computes changes since the oldest saved day within the last 7 days, with null finish date when too few days", () => {
    const points: GoalProgressPoint[] = [
      { day: "2026-12-15", done: 100, total: 500 },
      { day: "2026-12-24", done: 200, total: 500 },
      { day: "2026-12-28", done: 250, total: 500 },
      { day: "2026-12-30", done: 300, total: 500 },
    ];
    const trend = computeGoalTrend(points, { done: 350, total: 500 }, today);
    expect(trend).toEqual({
      points,
      sinceDay: "2026-12-24",
      doneChange: 150,
      openChange: -150,
      estimatedFinishDay: null,
    });
  });

  it("returns null estimatedFinishDay when 5+ saved days span fewer than 7 days", () => {
    const points: GoalProgressPoint[] = [
      { day: "2026-12-26", done: 100, total: 200 },
      { day: "2026-12-27", done: 110, total: 200 },
      { day: "2026-12-28", done: 120, total: 200 },
      { day: "2026-12-29", done: 130, total: 200 },
      { day: "2026-12-30", done: 140, total: 200 },
    ];
    const trend = computeGoalTrend(points, { done: 150, total: 200 }, today);
    expect(trend?.estimatedFinishDay).toBeNull();
  });

  it("estimates finish date linearly from net daily open drop when falling steadily", () => {
    // 5 saved days spanning 7 days: open drops from 100 -> 30 (10/day net).
    // Current live open = 30 -> 3 days remaining -> 2027-01-03.
    const points: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 120, total: 200 },
      { day: "2026-12-28", done: 140, total: 200 },
      { day: "2026-12-30", done: 160, total: 200 },
      { day: "2026-12-31", done: 170, total: 200 },
    ];
    const trend = computeGoalTrend(points, { done: 170, total: 200 }, today);
    expect(trend).toMatchObject({
      sinceDay: "2026-12-24",
      doneChange: 70,
      openChange: -70,
      estimatedFinishDay: "2027-01-03",
    });
  });

  it("accounts for a growing total in the net daily rate and refuses a false finish date when total outpaces done", () => {
    // Total grows faster than done: done +70, total +100 -> open grows 100 -> 130.
    const outpaced: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 120, total: 230 },
      { day: "2026-12-28", done: 140, total: 260 },
      { day: "2026-12-30", done: 160, total: 290 },
      { day: "2026-12-31", done: 170, total: 300 },
    ];
    const outpacedTrend = computeGoalTrend(
      outpaced,
      { done: 170, total: 300 },
      today,
    );
    expect(outpacedTrend).toMatchObject({
      doneChange: 70,
      openChange: 30,
      estimatedFinishDay: null,
    });

    // Total grows slower than done: done +70, total +35 -> net open drops 100 -> 65 (5/day).
    // Current open = 65 -> ceil(65 / 5) = 13 days -> 2027-01-13.
    const slowerGrowth: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 120, total: 210 },
      { day: "2026-12-28", done: 140, total: 220 },
      { day: "2026-12-30", done: 160, total: 230 },
      { day: "2026-12-31", done: 170, total: 235 },
    ];
    expect(
      computeGoalTrend(slowerGrowth, { done: 170, total: 235 }, today)
        ?.estimatedFinishDay,
    ).toBe("2027-01-13");
  });

  it("returns null estimatedFinishDay when the saved days stopped before a stall", () => {
    const points: GoalProgressPoint[] = [
      { day: "2026-12-12", done: 100, total: 200 },
      { day: "2026-12-14", done: 120, total: 200 },
      { day: "2026-12-16", done: 140, total: 200 },
      { day: "2026-12-18", done: 160, total: 200 },
      { day: "2026-12-19", done: 170, total: 200 },
    ];
    expect(
      computeGoalTrend(points, { done: 170, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();
  });

  it("returns null estimatedFinishDay when stalled or when open rose across the most recent 3 saved days", () => {
    const stalled: GoalProgressPoint[] = [
      { day: "2026-12-20", done: 100, total: 200 },
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 100, total: 200 },
      { day: "2026-12-28", done: 100, total: 200 },
      { day: "2026-12-31", done: 100, total: 200 },
    ];
    expect(
      computeGoalTrend(stalled, { done: 100, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();

    // Fell earlier (100 -> 60 -> 40), then rose on the latest saved day (40 -> 45).
    const recentRise: GoalProgressPoint[] = [
      { day: "2026-12-20", done: 100, total: 200 },
      { day: "2026-12-24", done: 140, total: 200 },
      { day: "2026-12-28", done: 155, total: 200 },
      { day: "2026-12-29", done: 160, total: 200 },
      { day: "2026-12-31", done: 155, total: 200 },
    ];
    expect(
      computeGoalTrend(recentRise, { done: 155, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();
  });

  it("returns null estimatedFinishDay when live open exceeds the last saved open or recent saved days are flat", () => {
    // Open counts 100, 80, 60, 40, 30 with live open 90 -> live spiked above last saved 30.
    const steadyHistory: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 120, total: 200 },
      { day: "2026-12-28", done: 140, total: 200 },
      { day: "2026-12-30", done: 160, total: 200 },
      { day: "2026-12-31", done: 170, total: 200 },
    ];
    expect(
      computeGoalTrend(steadyHistory, { done: 110, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();

    // Open counts 100, 30, 30, 30, 30 -> recent saved days are flat (no real decline).
    const flatRecent: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 170, total: 200 },
      { day: "2026-12-28", done: 170, total: 200 },
      { day: "2026-12-30", done: 170, total: 200 },
      { day: "2026-12-31", done: 170, total: 200 },
    ];
    expect(
      computeGoalTrend(flatRecent, { done: 170, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();
    expect(
      computeGoalTrend(flatRecent, { done: 175, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();
  });

  it("returns null estimatedFinishDay when already complete or more than 365 days out", () => {
    const points: GoalProgressPoint[] = [
      { day: "2026-12-24", done: 100, total: 200 },
      { day: "2026-12-26", done: 125, total: 200 },
      { day: "2026-12-28", done: 150, total: 200 },
      { day: "2026-12-30", done: 175, total: 200 },
      { day: "2026-12-31", done: 200, total: 200 },
    ];
    expect(
      computeGoalTrend(points, { done: 200, total: 200 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();

    // Drops 1 open item in 10 days (0.1/day), with 50 open left -> 500 days (> 365).
    const verySlow: GoalProgressPoint[] = [
      { day: "2026-12-21", done: 49, total: 100 },
      { day: "2026-12-24", done: 49, total: 100 },
      { day: "2026-12-27", done: 50, total: 100 },
      { day: "2026-12-29", done: 50, total: 100 },
      { day: "2026-12-31", done: 50, total: 100 },
    ];
    expect(
      computeGoalTrend(verySlow, { done: 50, total: 100 }, today)
        ?.estimatedFinishDay,
    ).toBeNull();
  });
});

describe("computeHouseholdGoalFractions", () => {
  it("omits goals whose inputs are missing instead of fabricating zero", () => {
    expect(computeHouseholdGoalFractions({})).toEqual([]);
    expect(
      computeHouseholdGoalFractions({
        mailboxes: null,
        emailFunnel: null,
        attachmentSearch: null,
        qualityScorecard: null,
        itemizationTotals: null,
        productResearchTotals: null,
        paymentMatchStats: null,
      }),
    ).toEqual([]);
  });

  it("omits find_old_order_email when any mailbox has malformed coverage and prefers explicit live totals over stale scorecard", () => {
    const result = computeHouseholdGoalFractions({
      mailboxes: [
        { searchesCompleted: 5, searchesTotal: 10 },
        { searchesCompleted: 0, searchesTotal: 0, coverageInvalid: true },
      ],
      qualityScorecard: [
        {
          entityType: "purchase",
          totalRecords: 20,
          completeRecords: 12,
          checkCounts: {
            purchase_itemization: { open: 10, applicable: 20 },
          },
        },
        {
          entityType: "product",
          totalRecords: 60,
          completeRecords: 10,
        },
      ],
      itemizationTotals: { done: 19, total: 20 },
      productResearchTotals: { done: 55, total: 60 },
    });
    expect(result).toEqual([
      { goalId: "itemize_purchases", done: 19, total: 20 },
      { goalId: "research_products", done: 55, total: 60 },
    ]);

    // Explicit null live totals omit the goals rather than falling back to the stale scorecard.
    const failedLive = computeHouseholdGoalFractions({
      qualityScorecard: [
        {
          entityType: "purchase",
          totalRecords: 20,
          completeRecords: 12,
          checkCounts: {
            purchase_itemization: { open: 10, applicable: 20 },
          },
        },
        {
          entityType: "product",
          totalRecords: 60,
          completeRecords: 10,
        },
      ],
      itemizationTotals: null,
      productResearchTotals: null,
    });
    expect(failedLive).toEqual([]);
  });

  it("computes all 8 household-wide fraction goals from shared inputs", () => {
    const result = computeHouseholdGoalFractions({
      mailboxes: [
        { searchesCompleted: 3, searchesTotal: 5 },
        { searchesCompleted: 2, searchesTotal: 4 },
      ],
      emailFunnel: {
        known: 100,
        related: 40,
        linked: 30,
        waitingClassification: 7,
      },
      attachmentSearch: {
        totalImages: 50,
        photoVectorsReady: 45,
        textVectorsReady: 80,
        textVectorsStale: 10,
        textVectorsMissing: 10,
      },
      qualityScorecard: [
        {
          entityType: "purchase",
          totalRecords: 20,
          completeRecords: 12,
          checkCounts: {
            purchase_itemization: { open: 4, applicable: 18 },
          },
        },
        {
          entityType: "product",
          totalRecords: 60,
          completeRecords: 42,
          checkCounts: {
            product_nutrition: { open: 5, applicable: 25 },
          },
        },
      ],
      paymentMatchStats: {
        totalPurchaseCharges: 90,
        matchedPurchaseCharges: 72,
      },
    });
    expect(result).toEqual([
      { goalId: "find_old_order_email", done: 5, total: 9 },
      { goalId: "sort_retained_mail", done: 93, total: 100 },
      { goalId: "import_order_email", done: 30, total: 40 },
      { goalId: "itemize_purchases", done: 14, total: 18 },
      { goalId: "match_payments", done: 72, total: 90 },
      { goalId: "research_products", done: 42, total: 60 },
      { goalId: "nutrition", done: 20, total: 25 },
      { goalId: "photos_and_search", done: 125, total: 150 },
    ]);
  });

  it("prefers explicit importOrderEmail over emailFunnel and omits import_order_email when explicitly null", () => {
    const emailFunnel = {
      known: 100,
      related: 40,
      linked: 30,
      waitingClassification: 7,
    };
    expect(
      computeHouseholdGoalFractions({
        emailFunnel,
        importOrderEmail: { done: 12, total: 19 },
      }),
    ).toEqual([
      { goalId: "sort_retained_mail", done: 93, total: 100 },
      { goalId: "import_order_email", done: 12, total: 19 },
    ]);
    expect(
      computeHouseholdGoalFractions({
        emailFunnel,
        importOrderEmail: null,
      }),
    ).toEqual([{ goalId: "sort_retained_mail", done: 93, total: 100 }]);
  });
});
