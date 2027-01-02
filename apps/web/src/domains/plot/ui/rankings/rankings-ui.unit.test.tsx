import type { PlotRankingsOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import * as echart from "~/ui/data-ink/echarts";

import { resolveReportHighlight } from "../plot-report-linking";
import {
  RANKING_REPORTS,
  RankingReport,
  type RankingReportProps,
} from "./index";
import { MethodComparisonView } from "./method-comparison-view";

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

function renderWithHarness(
  report: string,
  options?: Pick<
    Partial<RankingReportProps>,
    | "data"
    | "onChangeReport"
    | "onChangeScope"
    | "onChangeMember"
    | "onChangeRecipePool"
    | "criteria"
    | "onChangeCriteria"
    | "highlightedRowKeys"
  >,
) {
  const onChangeReport = options?.onChangeReport ?? vi.fn();
  const harness = createBrowserTestHarness();
  cleanups.push(harness.dispose);
  return render(
    <RankingReport
      data={options?.data ?? syntheticData}
      report={report}
      onChangeReport={onChangeReport}
      onChangeScope={options?.onChangeScope}
      onChangeMember={options?.onChangeMember}
      onChangeRecipePool={options?.onChangeRecipePool}
      criteria={options?.criteria}
      onChangeCriteria={options?.onChangeCriteria}
      highlightedRowKeys={options?.highlightedRowKeys}
    />,
    { wrapper: harness.wrapper },
  );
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

  it("opens the inspection for an unrecorded head-to-head cell", () => {
    renderWithHarness("ranking-evolution", {
      data: {
        ...syntheticData,
        evolution: {
          ...syntheticData.evolution,
          matrix: { ...syntheticData.evolution.matrix, cells: [] },
        },
      },
    });
    const pair = screen.getByRole("button", {
      name: /Synthetic Act A versus Synthetic Act B: Unplayed pair/i,
    });
    fireEvent.click(pair);
    expect(pair).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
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

  it("renders fitted vs direct and consensus comparison with suppressed correlation note and offset disclosure", () => {
    renderWithHarness("method-comparison");
    expect(
      screen.getByText("Direct, fitted, and consensus breakdown"),
    ).toBeTruthy();
    expect(screen.getByText("Synthetic Act A")).toBeTruthy();
    expect(
      screen.getByText(
        /Points are slightly offset to separate overlaps\. Use the exact scores in the tooltip to compare ratings\./i,
      ),
    ).toBeTruthy();
    const strip = screen.getByLabelText("Method overlap and correlation");
    expect(strip.textContent).toContain("Requires at least 3 overlapping");
  });

  it("supports scope, member, and recipe pool controls and renders read-only without callbacks", () => {
    const onChangeScope = vi.fn();
    const onChangeMember = vi.fn();
    const onChangeRecipePool = vi.fn();

    const { unmount } = renderWithHarness("ranking-evolution", {
      onChangeScope,
      onChangeMember,
    });
    fireEvent.click(screen.getByRole("button", { name: "Recipes" }));
    expect(onChangeScope).toHaveBeenCalledWith("recipes");
    fireEvent.click(screen.getByRole("button", { name: "Member Two" }));
    expect(onChangeMember).toHaveBeenCalledWith(memberTwo);
    unmount();

    const { unmount: unmountPool } = renderWithHarness("food-favorites", {
      onChangeRecipePool,
    });
    fireEvent.click(screen.getByRole("button", { name: "Tried recipes" }));
    expect(onChangeRecipePool).toHaveBeenCalledWith("tried");
    unmountPool();

    renderWithHarness("ranking-evolution");
    expect(screen.queryByRole("button", { name: "Recipes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Member Two" })).toBeNull();
  });

  it("supports accessible session, matrix, and highlight drills in ranking evolution", () => {
    renderWithHarness("ranking-evolution");

    // Matrix pair coverage & cell inspection with Close.
    expect(screen.getByText(/1\/1/i)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Synthetic Act A versus Synthetic Act B: Draw/i,
      }),
    );
    expect(screen.getByText(/1W – 0L – 1D · 1 skipped/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/1W – 0L – 1D · 1 skipped/i)).toBeNull();

    // Session drill surfaces newly entered pool items.
    fireEvent.click(screen.getByRole("button", { name: "S1" }));
    expect(screen.getByText(/Entered pool \(2\):/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/Entered pool \(2\):/i)).toBeNull();

    // Highlight toggle syncs across matrix column/row headers and Tracked standings,
    // without duplicating the rank prefix in column header aria-labels.
    expect(
      screen.queryByRole("button", { name: /Highlight #1 #1/i }),
    ).toBeNull();
    const highlightBtns = screen.getAllByRole("button", {
      name: "Highlight #1 Synthetic Act A",
    });
    expect(highlightBtns.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(highlightBtns[0]!);
    for (const btn of highlightBtns) {
      expect(btn.getAttribute("aria-pressed")).toBe("true");
    }
    const clearBtn = screen.getByRole("button", {
      name: /Clear highlight \(Synthetic Act A\)/i,
    });
    fireEvent.click(clearBtn);
    expect(
      screen.queryByRole("button", {
        name: /Clear highlight \(Synthetic Act A\)/i,
      }),
    ).toBeNull();

    // How calculated disclosure opens and shows exclusions.
    fireEvent.click(screen.getByRole("button", { name: "How calculated" }));
    expect(
      screen.getByText(/1 skipped and 1 voided comparisons are excluded/i),
    ).toBeTruthy();
  });

  it("supports local meal-history filtering and recipe inspection in food favorites", () => {
    renderWithHarness("food-favorites");

    // Local filter narrows breakdown table without hiding headline pool counts.
    fireEvent.click(screen.getByRole("button", { name: "Unknown (1)" }));
    expect(screen.getByText("Synthetic Soup")).toBeTruthy();
    expect(screen.queryByText("Synthetic Curry")).toBeNull();

    // Inspect row via #rank button.
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect #2 Synthetic Soup" }),
    );
    expect(screen.getByText(/0 meals \(0 in window\)/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/0 meals \(0 in window\)/i)).toBeNull();
  });

  it("highlights newly eligible forgotten rows after widening the rank cutoff", () => {
    const item = { ...syntheticData.foodFavorites.items[0]!, rank: 16 };
    const rankings = {
      ...syntheticData,
      foodFavorites: { ...syntheticData.foodFavorites, items: [item] },
      forgottenFavorites: {
        ...syntheticData.forgottenFavorites,
        candidates: [],
      },
    };
    const highlight = {
      sourcePanelId: "p1",
      label: "April",
      series: { metric: "expense.spending_net" } as PlotSeriesOut,
      dateBasis: "entity_record" as const,
      bucket: {
        key: "april",
        label: "April",
        start: "2026-04-01",
        end: "2026-04-30",
        isPartial: false,
      },
      value: 1,
    };
    const state = { id: "forgotten-favorites" as const, maxRank: 15 };
    expect(
      resolveReportHighlight(state, highlight, { rankings }).matchedRowKeys
        .size,
    ).toBe(0);
    const widened = resolveReportHighlight(
      { ...state, maxRank: 20 },
      highlight,
      { rankings },
    );
    expect([...widened.matchedRowKeys]).toEqual([item.target.id]);
    expect(widened.evidenceItems).toMatchObject([
      { id: item.target.id, date: item.lastEatenDate },
    ]);
  });

  it("keeps overdue uncompared recipes out of Recently eaten and supports Reset in forgotten favorites", () => {
    const recipeFour = testShortcode("recipe", "synthetic ui recipe four");
    const dataWithUncomparedOverdue: PlotRankingsOutput = {
      ...syntheticData,
      foodFavorites: {
        ...syntheticData.foodFavorites,
        items: [
          ...syntheticData.foodFavorites.items,
          {
            rank: 4,
            target: {
              id: recipeFour,
              label: "Synthetic Pasta",
              subtitle: null,
              date: "2026-03-01",
              entityRef: recipeFour,
              entityKind: "recipe",
              setType: null,
              seedRating: null,
            },
            theta: -0.1,
            se: 0.9,
            wins: 0,
            losses: 0,
            draws: 0,
            comparisons: 0,
            mealCountInWindow: 1,
            totalMealCount: 1,
            lastEatenDate: "2026-03-01",
            daysSinceLastEaten: 106,
            mealHistoryStatus: "dated",
            costPerServingCents: 290,
            costStatus: "complete",
            servings: 2,
          },
        ],
      },
    };

    renderWithHarness("forgotten-favorites", {
      data: dataWithUncomparedOverdue,
    });

    // Synthetic Pasta has 106 days since eaten but 0 comparisons: NOT misclassified as Recently eaten.
    expect(screen.getByText(/1 overdue < 1 votes/i)).toBeVisible();
    expect(
      screen
        .getByTitle("Recently eaten")
        .nextElementSibling?.textContent?.trim(),
    ).toBe("0");
    expect(screen.queryByText("Synthetic Pasta")).toBeNull();

    // Lowering Min comparisons to 0 includes Synthetic Pasta, and Reset restores defaults.
    const minCompInput = screen.getByLabelText(/Min comparisons/i);
    fireEvent.change(minCompInput, { target: { value: "0" } });
    expect(screen.getByText("Synthetic Pasta")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.queryByText("Synthetic Pasta")).toBeNull();
  });

  it("uses a visible sort when direct ratings are unavailable", () => {
    const harness = createBrowserTestHarness();
    cleanups.push(harness.dispose);
    const view = render(<MethodComparisonView data={syntheticData} />, {
      wrapper: harness.wrapper,
    });
    fireEvent.click(screen.getByRole("button", { name: "Direct rating" }));
    expect(
      screen.getByRole("columnheader", { name: "Direct rating" }),
    ).toHaveAttribute("aria-sort", "descending");
    view.rerender(
      <MethodComparisonView
        data={{
          ...syntheticData,
          scope: "recipes",
          methodComparison: {
            ...syntheticData.methodComparison,
            scaleKind: "recipe_ordinal",
            rows: syntheticData.methodComparison.rows.map((row) => ({
              ...row,
              target: syntheticData.foodFavorites.items[0]!.target,
              directRating: null,
              directRank: null,
              directToFittedRankShift: null,
            })),
          },
        }}
      />,
    );
    expect(
      screen.queryByRole("columnheader", { name: "Direct rating" }),
    ).toBeNull();
    expect(
      screen.getByRole("columnheader", { name: "Fitted" }),
    ).toHaveAttribute("aria-sort", "ascending");
  });

  it("lets users switch scatter axes and inspect items in method comparison", () => {
    renderWithHarness("method-comparison");

    // Switch scatter mode to Fitted vs consensus.
    expect(screen.getByText(/points are slightly offset/i)).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Fitted vs consensus" }),
    );
    expect(
      screen.getByText(
        "Where does your ranking diverge from household consensus?",
      ),
    ).toBeTruthy();

    // Inspect row and open How calculated.
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect #1 Synthetic Act A" }),
    );
    expect(
      screen.getByText(/Consensus #1 \(2 members, 4 votes\)/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "How calculated" }));
    expect(
      screen.getByText(/Member One \(2 votes\) · Member Two \(2 votes\)/i),
    ).toBeTruthy();
  });

  it("pins and clears a comparison session via keyboard navigation on the bump chart", () => {
    const capturedCharts: echart.EChartProps[] = [];
    const spy = vi.spyOn(echart, "EChart").mockImplementation((props) => {
      capturedCharts.push(props);
      return <span aria-label={props.ariaLabel ?? "Mock chart"} />;
    });
    cleanups.push(() => spy.mockRestore());

    renderWithHarness("ranking-evolution");

    const bumpChart = capturedCharts.find(
      (c) => c.keyboardNavigation?.label === "Comparison sessions",
    );
    expect(bumpChart).toBeDefined();

    act(() => {
      bumpChart!.keyboardNavigation!.onSelectBucket?.(0);
    });

    expect(screen.getByText(/Session 1 ·/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    const updatedBumpChart = [...capturedCharts]
      .reverse()
      .find((c) => c.keyboardNavigation?.label === "Comparison sessions");
    expect(updatedBumpChart?.activeBucketIndex).toBe(0);

    act(() => {
      updatedBumpChart!.keyboardNavigation!.onClear?.();
    });
    expect(screen.queryByText(/Session 1 ·/i)).toBeNull();
  });
});
