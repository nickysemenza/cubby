import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { PlotRankingsOutput } from "../../../../../../../packages/schemas/src/plot-rankings";
import { RANKING_REPORTS, RankingReport } from "./index";

const memberOne = testShortcode("ledgerParty", "synthetic ui member one");
const memberTwo = testShortcode("ledgerParty", "synthetic ui member two");
const outingOne = testShortcode("outing", "synthetic ui outing one");
const outingTwo = testShortcode("outing", "synthetic ui outing two");
const recipeOne = testShortcode("recipe", "synthetic ui recipe one");
const recipeTwo = testShortcode("recipe", "synthetic ui recipe two");
const recipeThree = testShortcode("recipe", "synthetic ui recipe three");

const syntheticData: PlotRankingsOutput = {
  dateFrom: "2026-01-01",
  dateTo: "2026-06-15",
  asOf: "2026-06-15",
  scope: "outing_sets:shows",
  member: { id: memberOne, name: "Member One" },
  availableMembers: [
    { id: memberOne, name: "Member One" },
    { id: memberTwo, name: "Member Two" },
  ],
  warnings: [],
  evolution: {
    scope: "outing_sets:shows",
    historyKind: "retrospective_replay",
    historyDisclosure:
      "Retrospective replay: each session refits Bradley-Terry strengths using only active, non-skip comparisons recorded up to that session's close.",
    scaleKind: "show_stars",
    coverage: {
      totalEligible: 2,
      comparedCount: 2,
      uncomparedCount: 0,
      activeComparisons: 2,
      skips: 1,
      voids: 1,
      sessionCount: 2,
      windowSessionCount: 2,
      coverageRatio: 1,
    },
    sessions: [
      {
        sessionIndex: 1,
        id: "s1",
        startedAt: "2026-02-10T18:00:00.000Z",
        endedAt: "2026-02-10T18:10:00.000Z",
        date: "2026-02-10",
        inWindow: true,
        activeComparisons: 1,
        draws: 0,
        skips: 1,
        voids: 0,
        rechecks: 0,
        cumulativeComparisons: 1,
        eligiblePoolSize: 2,
        poolDelta: 2,
        newlyEnteredIds: ["set-a", "set-b"],
      },
      {
        sessionIndex: 2,
        id: "s2",
        startedAt: "2026-04-10T18:00:00.000Z",
        endedAt: "2026-04-10T18:10:00.000Z",
        date: "2026-04-10",
        inWindow: true,
        activeComparisons: 1,
        draws: 1,
        skips: 0,
        voids: 1,
        rechecks: 0,
        cumulativeComparisons: 2,
        eligiblePoolSize: 2,
        poolDelta: 0,
        newlyEnteredIds: [],
      },
    ],
    tracks: [
      {
        target: {
          id: "set-a",
          label: "Synthetic Act A",
          subtitle: "Synthetic Hall",
          date: "2026-01-15",
          entityRef: outingOne,
          entityKind: "outing",
          setType: "live",
          seedRating: 9,
        },
        currentRank: 1,
        previousRank: 2,
        netMovement: 1,
        latestSessionMovement: 1,
        theta: 0.85,
        se: 0.42,
        stars: 6.1,
        displayStars: 6.0,
        wins: 1,
        losses: 0,
        draws: 1,
        comparisons: 2,
        points: [
          {
            sessionId: "s1",
            rank: 2,
            theta: 0.2,
            stars: 5.6,
            inPool: true,
            comparisonsToDate: 1,
          },
          {
            sessionId: "s2",
            rank: 1,
            theta: 0.85,
            stars: 6.0,
            inPool: true,
            comparisonsToDate: 2,
          },
        ],
      },
      {
        target: {
          id: "set-b",
          label: "Synthetic Act B",
          subtitle: "Synthetic Hall",
          date: "2026-01-20",
          entityRef: outingTwo,
          entityKind: "outing",
          setType: "live",
          seedRating: 7,
        },
        currentRank: 2,
        previousRank: 1,
        netMovement: -1,
        latestSessionMovement: -1,
        theta: -0.25,
        se: 0.45,
        stars: 5.3,
        displayStars: 5.2,
        wins: 0,
        losses: 1,
        draws: 1,
        comparisons: 2,
        points: [
          {
            sessionId: "s1",
            rank: 1,
            theta: 0.4,
            stars: 5.8,
            inPool: true,
            comparisonsToDate: 1,
          },
          {
            sessionId: "s2",
            rank: 2,
            theta: -0.25,
            stars: 5.2,
            inPool: true,
            comparisonsToDate: 2,
          },
        ],
      },
    ],
    movers: [
      {
        target: {
          id: "set-a",
          label: "Synthetic Act A",
          subtitle: "Synthetic Hall",
          date: "2026-01-15",
          entityRef: outingOne,
          entityKind: "outing",
          setType: "live",
          seedRating: 9,
        },
        fromRank: 2,
        toRank: 1,
        movement: 1,
        thetaDelta: 0.65,
        comparisonsAdded: 1,
        basis: "window",
      },
    ],
    matrix: {
      items: [
        {
          id: "set-a",
          label: "Synthetic Act A",
          rank: 1,
          entityRef: outingOne,
          entityKind: "outing",
        },
        {
          id: "set-b",
          label: "Synthetic Act B",
          rank: 2,
          entityRef: outingTwo,
          entityKind: "outing",
        },
      ],
      cells: [
        {
          rowId: "set-a",
          colId: "set-a",
          state: "self",
          wins: 0,
          losses: 0,
          draws: 0,
          skips: 0,
          voids: 0,
          latestOutcome: null,
          latestAt: null,
        },
        {
          rowId: "set-a",
          colId: "set-b",
          state: "draw",
          wins: 1,
          losses: 0,
          draws: 1,
          skips: 1,
          voids: 0,
          latestOutcome: "draw",
          latestAt: "2026-04-10T18:10:00.000Z",
        },
        {
          rowId: "set-b",
          colId: "set-a",
          state: "unplayed",
          wins: 0,
          losses: 0,
          draws: 0,
          skips: 1,
          voids: 1,
          latestOutcome: null,
          latestAt: null,
        },
        {
          rowId: "set-b",
          colId: "set-b",
          state: "self",
          wins: 0,
          losses: 0,
          draws: 0,
          skips: 0,
          voids: 0,
          latestOutcome: null,
          latestAt: null,
        },
      ],
    },
  },
  foodFavorites: {
    recipePool: "all",
    scaleKind: "recipe_ordinal",
    coverage: {
      totalRecipes: 3,
      rankedRecipes: 2,
      withActualMeals: 1,
      withCostPerServing: 2,
      skippedPortionsExcluded: 1,
      futurePortionsExcluded: 1,
      unknownMealDateCount: 1,
      neverTriedCount: 1,
      activeComparisons: 3,
      skips: 0,
      voids: 0,
    },
    items: [
      {
        rank: 1,
        target: {
          id: recipeOne,
          label: "Synthetic Curry",
          subtitle: null,
          date: "2026-04-01",
          entityRef: recipeOne,
          entityKind: "recipe",
          setType: null,
          seedRating: null,
        },
        theta: 1.1,
        se: 0.4,
        wins: 2,
        losses: 0,
        draws: 0,
        comparisons: 2,
        mealCountInWindow: 3,
        totalMealCount: 3,
        lastEatenDate: "2026-04-01",
        daysSinceLastEaten: 75,
        mealHistoryStatus: "dated",
        costPerServingCents: 425,
        costStatus: "complete",
        servings: 4,
      },
      {
        rank: 2,
        target: {
          id: recipeTwo,
          label: "Synthetic Soup",
          subtitle: null,
          date: null,
          entityRef: recipeTwo,
          entityKind: "recipe",
          setType: null,
          seedRating: null,
        },
        theta: 0.2,
        se: 0.5,
        wins: 1,
        losses: 1,
        draws: 0,
        comparisons: 2,
        mealCountInWindow: 0,
        totalMealCount: 0,
        lastEatenDate: null,
        daysSinceLastEaten: null,
        mealHistoryStatus: "unknown_history",
        costPerServingCents: 310,
        costStatus: "partial",
        servings: 4,
      },
      {
        rank: 3,
        target: {
          id: recipeThree,
          label: "Synthetic Salad",
          subtitle: null,
          date: null,
          entityRef: recipeThree,
          entityKind: "recipe",
          setType: null,
          seedRating: null,
        },
        theta: 0,
        se: 0.8,
        wins: 0,
        losses: 0,
        draws: 0,
        comparisons: 0,
        mealCountInWindow: 0,
        totalMealCount: 0,
        lastEatenDate: null,
        daysSinceLastEaten: null,
        mealHistoryStatus: "never_tried",
        costPerServingCents: null,
        costStatus: "unavailable",
        servings: null,
      },
    ],
  },
  forgottenFavorites: {
    criteria: { maxRank: 15, minDaysSinceEaten: 30, minComparisons: 1 },
    counts: {
      matchingCount: 1,
      recentlyEatenCount: 0,
      neverTriedCount: 1,
      unknownHistoryCount: 1,
    },
    candidates: [
      {
        rank: 1,
        target: {
          id: recipeOne,
          label: "Synthetic Curry",
          subtitle: null,
          date: "2026-04-01",
          entityRef: recipeOne,
          entityKind: "recipe",
          setType: null,
          seedRating: null,
        },
        theta: 1.1,
        comparisons: 2,
        totalMealCount: 3,
        lastEatenDate: "2026-04-01",
        daysSinceLastEaten: 75,
        costPerServingCents: 425,
        mealHistoryStatus: "dated",
        bucket: "forgotten",
      },
    ],
  },
  methodComparison: {
    scope: "outing_sets:shows",
    scaleKind: "show_stars",
    coverage: {
      totalEligible: 2,
      withDirectRating: 2,
      withPersonalComparisons: 2,
      inConsensusPool: 2,
      sufficientConsensus: 1,
      overlapAllThree: 2,
      participatingMembers: [
        { id: memberOne, name: "Member One", activeComparisons: 2, weight: 1 },
        { id: memberTwo, name: "Member Two", activeComparisons: 2, weight: 1 },
      ],
      minComparisonsPerMember: 2,
    },
    correlations: {
      directVsFitted: {
        spearmanRho: null,
        pairCount: 2,
        suppressedReason:
          "Requires at least 3 overlapping items to compute rank correlation.",
      },
      fittedVsConsensus: {
        spearmanRho: null,
        pairCount: 2,
        suppressedReason:
          "Requires at least 3 overlapping items to compute rank correlation.",
      },
      directVsConsensus: {
        spearmanRho: null,
        pairCount: 2,
        suppressedReason:
          "Requires at least 3 overlapping items to compute rank correlation.",
      },
    },
    rows: [
      {
        target: {
          id: "set-a",
          label: "Synthetic Act A",
          subtitle: "Synthetic Hall",
          date: "2026-01-15",
          entityRef: outingOne,
          entityKind: "outing",
          setType: "live",
          seedRating: 9,
        },
        directRating: 9,
        directRank: 1,
        fittedRank: 1,
        fittedTheta: 0.85,
        fittedSe: 0.42,
        fittedStars: 6.1,
        fittedDisplayStars: 6.0,
        personalComparisons: 2,
        consensusRank: 1,
        consensusTheta: 0.7,
        consensusSe: 0.35,
        consensusSufficient: true,
        consensusMemberCount: 2,
        consensusTotalComparisons: 4,
        directToFittedRankShift: 0,
        fittedToConsensusRankShift: 0,
        directToFittedStarDelta: -2.9,
      },
    ],
  },
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function renderWithHarness(report: string, onChangeReport = vi.fn()) {
  const harness = createBrowserTestHarness();
  cleanups.push(harness.dispose);
  const result = render(
    <RankingReport
      data={syntheticData}
      report={report}
      onChangeReport={onChangeReport}
    />,
    { wrapper: harness.wrapper },
  );
  return { ...result, onChangeReport };
}

describe("RankingReport", () => {
  it("exports all four ranking report descriptors", () => {
    expect(RANKING_REPORTS.map((r) => r.id)).toEqual([
      "ranking-evolution",
      "food-favorites",
      "forgotten-favorites",
      "method-comparison",
    ]);
  });

  it("renders ranking evolution with retrospective disclosure and head-to-head matrix", () => {
    renderWithHarness("ranking-evolution");
    expect(screen.getByText("Retrospective replay")).toBeTruthy();
    expect(screen.getByText("Head-to-head evidence matrix")).toBeTruthy();
    // Unplayed cell with skip/void is distinct from draw cell.
    expect(
      screen.getByRole("button", {
        name: /Synthetic Act B versus Synthetic Act A: Unplayed \(1 skipped, 1 voided\)/i,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /Synthetic Act A versus Synthetic Act B: Draw/i,
      }),
    ).toBeTruthy();
  });

  it("renders food favorites on ordinal scale with excluded portion counts", () => {
    renderWithHarness("food-favorites");
    expect(
      screen.getByText("Ordinal recipe scale · actual meals only"),
    ).toBeTruthy();
    expect(screen.getByText("Synthetic Curry")).toBeTruthy();
    expect(screen.getByText("$4.25")).toBeTruthy();
  });

  it("lets the user edit forgotten favorites thresholds and keeps unknown history separate from never tried", () => {
    renderWithHarness("forgotten-favorites");
    expect(screen.getByText("Synthetic Curry")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Unknown meal history" }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Never tried" })).toBeTruthy();

    // Raise minimum days above 75 -> Synthetic Curry moves out of forgotten list.
    const daysInput = screen.getByLabelText(/Days since eaten/i);
    fireEvent.change(daysInput, { target: { value: "90" } });
    expect(
      screen.getByText("No forgotten favorites match these thresholds"),
    ).toBeTruthy();
  });

  it("renders fitted vs direct and consensus comparison with suppressed correlation note", () => {
    renderWithHarness("method-comparison");
    expect(
      screen.getByText("Direct, fitted, and consensus breakdown"),
    ).toBeTruthy();
    expect(screen.getByText("Synthetic Act A")).toBeTruthy();
    expect(
      screen.getAllByText(/Requires at least 3 overlapping/i).length,
    ).toBeGreaterThan(0);
  });
});
