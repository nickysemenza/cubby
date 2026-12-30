import {
  plotRankingsInputSchema,
  plotRankingsOutputSchema,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  computeRanking,
  rankedTargetsFor,
  showSortKey,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import { fitConsensus } from "~/domains/ranking/lib/consensus";
import { thetaSortKey } from "~/domains/ranking/lib/insights";
import { seedThetaFromRating } from "~/domains/ranking/lib/scale";
import {
  RECIPE_PRIOR_ALPHA,
  buildRecipeTargets,
  selectTriedRecipes,
} from "~/domains/ranking/server/repo/recipe-targets";
import {
  SHOW_PRIOR_ALPHA,
  buildShowTargets,
} from "~/domains/ranking/server/repo/show-targets";
import { createIntakeClock } from "~/lib/meal-intake";

import {
  buildFirstEatenDatesByFitId,
  buildFoodFavorites,
  buildForgottenFavorites,
  buildMethodComparison,
  buildRankingEvolution,
  rankingCoverageWarnings,
  computeSpearmanCorrelation,
  type PlotRankingTarget,
  type RecipeCostFact,
  type RecipeMealPortionFact,
} from "./compute";

const memberOne = testShortcode("ledgerParty", "synthetic ranking member one");
const memberTwo = testShortcode("ledgerParty", "synthetic ranking member two");
const outingOne = testShortcode("outing", "synthetic outing one");
const outingTwo = testShortcode("outing", "synthetic outing two");
const outingThree = testShortcode("outing", "synthetic outing three");
const outingFour = testShortcode("outing", "synthetic outing four");
const recipeOne = testShortcode("recipe", "synthetic recipe one");
const recipeTwo = testShortcode("recipe", "synthetic recipe two");
const recipeThree = testShortcode("recipe", "synthetic recipe three");
const recipeFour = testShortcode("recipe", "synthetic recipe four");

function showTarget(
  id: string,
  label: string,
  date: string,
  entityRef: typeof outingOne,
  seedRating: number | null,
): PlotRankingTarget {
  return {
    id,
    internalId: id,
    fitId: id,
    label,
    subtitle: "Synthetic Festival · Stage A",
    date,
    entityRef,
    entityKind: "outing",
    setType: "live",
    seedRating,
    seedTheta: seedThetaFromRating(seedRating ?? undefined),
    alpha: SHOW_PRIOR_ALPHA,
  };
}

function recipeTarget(
  shortcode: typeof recipeOne,
  internalId: string,
  label: string,
  lastEatenDate: string | null,
): PlotRankingTarget {
  return {
    id: shortcode,
    internalId,
    fitId: shortcode,
    label,
    subtitle: null,
    date: lastEatenDate,
    entityRef: shortcode,
    entityKind: "recipe",
    setType: null,
    seedRating: null,
    seedTheta: 0,
    alpha: RECIPE_PRIOR_ALPHA,
  };
}

function comparison(
  id: string,
  aId: string,
  bId: string,
  outcome: StoredComparison["outcome"],
  createdAtIso: string,
  options: { voidedAtIso?: string; isRecheck?: boolean } = {},
): StoredComparison {
  const createdAt = new Date(createdAtIso);
  return {
    id: id as StoredComparison["id"],
    aId,
    bId,
    outcome,
    isRecheck: options.isRecheck ?? false,
    idempotencyKey: `key-${id}`,
    createdAt,
    updatedAt: createdAt,
    voidedAt: options.voidedAtIso ? new Date(options.voidedAtIso) : null,
  };
}

describe("plotRankingsInputSchema", () => {
  it("applies defaults and rejects inverted date ranges", () => {
    const parsed = plotRankingsInputSchema.parse({
      dateFrom: "2026-01-01",
      dateTo: "2026-06-30",
    });
    expect(parsed.scope).toBe("outing_sets:shows");
    expect(parsed.recipePool).toBe("tried");
    expect(parsed.maxRank).toBe(15);
    expect(parsed.minDaysSinceEaten).toBe(30);

    const invalid = plotRankingsInputSchema.safeParse({
      dateFrom: "2026-07-01",
      dateTo: "2026-06-30",
    });
    expect(invalid.success).toBe(false);
  });
});

describe("buildRankingEvolution", () => {
  const targets: PlotRankingTarget[] = [
    showTarget("set-a", "Artist Alpha", "2026-01-10", outingOne, 9),
    showTarget("set-b", "Artist Beta", "2026-01-20", outingTwo, 7),
    showTarget("set-c", "Artist Gamma", "2026-02-05", outingThree, 6),
    // Future relative to session 1 (2026-02-10), enters pool by session 2 (2026-04-10).
    showTarget("set-d", "Artist Delta", "2026-03-15", outingFour, 8),
  ];

  const comparisons: StoredComparison[] = [
    // Session 1: 2026-02-10
    comparison("c1", "set-a", "set-b", "a", "2026-02-10T18:00:00.000Z"),
    comparison("c2", "set-b", "set-c", "draw", "2026-02-10T18:05:00.000Z"),
    // Skip between A and C: must NOT make A vs C played in matrix or affect fit.
    comparison("c3", "set-a", "set-c", "skip", "2026-02-10T18:10:00.000Z"),
    // Voided comparison between A and C: must NOT count in fit or decisive matrix.
    comparison("c4", "set-a", "set-c", "b", "2026-02-10T18:12:00.000Z", {
      voidedAtIso: "2026-02-10T18:15:00.000Z",
    }),
    // Session 2: 2026-04-10 (> 6 hours later, after set-d happened)
    comparison("c5", "set-b", "set-a", "a", "2026-04-10T19:00:00.000Z"),
    comparison("c6", "set-d", "set-a", "a", "2026-04-10T19:05:00.000Z"),
    comparison("c7", "set-d", "set-b", "a", "2026-04-10T19:08:00.000Z"),
  ];

  it("reconstructs retrospective sessions, pool growth, skips/voids, and unplayed vs draw matrix cells", () => {
    const { evolution } = buildRankingEvolution({
      scope: "outing_sets:shows",
      targets,
      comparisons,
      dateFrom: "2026-01-01",
      dateTo: "2026-05-01",
      asOf: new Date("2026-05-01T12:00:00.000Z"),
      includeComedy: false,
      includeRecency: false,
      topN: 10,
    });

    expect(evolution.historyKind).toBe("retrospective_replay");
    expect(evolution.sessions).toHaveLength(2);

    // Session 1 should only have 3 targets in pool (set-d happened 2026-03-15, after 2026-02-10).
    expect(evolution.sessions[0]!.eligiblePoolSize).toBe(3);
    expect(evolution.sessions[0]!.activeComparisons).toBe(2);
    expect(evolution.sessions[0]!.draws).toBe(1);
    expect(evolution.sessions[0]!.skips).toBe(1);
    expect(evolution.sessions[0]!.voids).toBe(1);

    // Session 2 sees set-d enter the eligible pool.
    expect(evolution.sessions[1]!.eligiblePoolSize).toBe(4);
    expect(evolution.sessions[1]!.poolDelta).toBe(1);
    expect(evolution.sessions[1]!.newlyEnteredIds).toEqual(["set-d"]);

    // Track for set-d has null rank in session 1 (not yet in pool) and a valid rank in session 2.
    const deltaTrack = evolution.tracks.find((t) => t.target.id === "set-d");
    expect(deltaTrack).toBeDefined();
    expect(deltaTrack!.points[0]!.inPool).toBe(false);
    expect(deltaTrack!.points[0]!.rank).toBeNull();
    expect(deltaTrack!.points[1]!.inPool).toBe(true);
    expect(deltaTrack!.points[1]!.rank).toBe(1);

    // Head-to-head matrix distinguishes unplayed (with skip/void counts) from draw.
    const cellAC = evolution.matrix.cells.find(
      (c) => c.rowId === "set-a" && c.colId === "set-c",
    );
    expect(cellAC).toBeDefined();
    expect(cellAC!.state).toBe("unplayed");
    expect(cellAC!.wins).toBe(0);
    expect(cellAC!.losses).toBe(0);
    expect(cellAC!.draws).toBe(0);
    expect(cellAC!.skips).toBe(1);
    expect(cellAC!.voids).toBe(1);

    const cellBC = evolution.matrix.cells.find(
      (c) => c.rowId === "set-b" && c.colId === "set-c",
    );
    expect(cellBC!.state).toBe("draw");
    expect(cellBC!.draws).toBe(1);

    // Coverage totals exclude skips and voids from activeComparisons.
    expect(evolution.coverage.activeComparisons).toBe(5);
    expect(evolution.coverage.skips).toBe(1);
    expect(evolution.coverage.voids).toBe(1);
  });

  it("prevents retrospective leakage from future votes and future-only targets", () => {
    const sessionOneOnly = buildRankingEvolution({
      scope: "outing_sets:shows",
      targets: targets.slice(0, 3),
      comparisons: comparisons.slice(0, 4),
      dateFrom: "2026-01-01",
      dateTo: "2026-05-01",
      asOf: new Date("2026-05-01T12:00:00.000Z"),
      includeComedy: false,
      includeRecency: false,
      topN: 10,
    });

    const withFutureSession = buildRankingEvolution({
      scope: "outing_sets:shows",
      targets,
      comparisons,
      dateFrom: "2026-01-01",
      dateTo: "2026-05-01",
      asOf: new Date("2026-05-01T12:00:00.000Z"),
      includeComedy: false,
      includeRecency: false,
      topN: 10,
    });

    // Session 1 metadata must be invariant to session 2 votes and set-d entering later.
    expect(withFutureSession.evolution.sessions[0]).toEqual(
      sessionOneOnly.evolution.sessions[0],
    );

    // Every target present in session 1 must have the exact same session 1 rank, theta, stars, and counts.
    for (const baseTrack of sessionOneOnly.evolution.tracks) {
      const fullTrack = withFutureSession.evolution.tracks.find(
        (t) => t.target.id === baseTrack.target.id,
      );
      expect(fullTrack).toBeDefined();
      expect(fullTrack!.points[0]).toEqual(baseTrack.points[0]);
    }
  });

  it("matches canonical computeRanking for shows with publicSlug fitIds, comedy filtering, and recency", () => {
    const canonicalTargets = buildShowTargets(
      [
        {
          setId: "set-live-1",
          date: "2026-01-10",
          setType: "live",
          publicSlug: "synthetic-alpha",
          outingName: "Synthetic Fest",
          outingShortcode: outingOne,
          placeName: "Stage One",
        },
        {
          setId: "set-live-2",
          date: "2026-04-20",
          setType: "live",
          publicSlug: "synthetic-beta",
          outingName: "Synthetic Club",
          outingShortcode: outingTwo,
          placeName: "Room Two",
        },
        {
          setId: "set-comedy-1",
          date: "2026-02-01",
          setType: "comedy",
          publicSlug: "synthetic-comic",
          outingName: "Synthetic Comedy",
          outingShortcode: outingThree,
          placeName: null,
        },
      ],
      new Map([
        ["set-live-1", ["Alpha Band"]],
        ["set-live-2", ["Beta Band"]],
        ["set-comedy-1", ["Gamma Comic"]],
      ]),
      new Map([
        ["set-live-1", 8],
        ["set-live-2", 7.5],
        ["set-comedy-1", 9],
      ]),
    );

    const showComparisons: StoredComparison[] = [
      comparison(
        "sc1",
        "set-live-1",
        "set-comedy-1",
        "a",
        "2026-02-15T18:00:00.000Z",
      ),
      comparison(
        "sc2",
        "set-live-2",
        "set-live-1",
        "a",
        "2026-04-25T18:00:00.000Z",
      ),
      comparison(
        "sc3",
        "set-live-2",
        "set-comedy-1",
        "b",
        "2026-04-25T18:05:00.000Z",
      ),
    ];
    const asOf = new Date("2026-05-01T12:00:00.000Z");

    for (const includeComedy of [false, true]) {
      for (const includeRecency of [false, true]) {
        const canonicalRanked = rankedTargetsFor(
          "outing_sets:shows",
          canonicalTargets,
          includeComedy,
        );
        const canonicalComp = computeRanking({
          targets: canonicalTargets,
          comparisons: showComparisons,
          rankedFitIds: canonicalRanked.map((t) => t.fitId),
          sortKey: showSortKey(canonicalTargets, asOf, includeRecency),
        });

        const { evolution } = buildRankingEvolution({
          scope: "outing_sets:shows",
          targets: canonicalTargets,
          comparisons: showComparisons,
          dateFrom: "2026-01-01",
          dateTo: "2026-05-01",
          asOf,
          includeComedy,
          includeRecency,
          topN: 10,
        });

        expect(evolution.tracks.map((t) => t.target.id)).toEqual(
          [...canonicalRanked]
            .toSorted(
              (a, b) =>
                (canonicalComp.ranks.get(a.fitId) ?? 0) -
                (canonicalComp.ranks.get(b.fitId) ?? 0),
            )
            .map((t) => t.id),
        );

        for (const track of evolution.tracks) {
          const target = canonicalTargets.find(
            (t) => t.id === track.target.id,
          )!;
          expect(track.currentRank).toBe(canonicalComp.ranks.get(target.fitId));
          expect(track.latestSessionMovement).toBe(
            canonicalComp.hasPreviousSession
              ? (canonicalComp.movement.get(target.fitId) ?? 0)
              : null,
          );
          expect(track.comparisons).toBe(
            canonicalComp.fit.items.get(target.fitId)?.comparisons ?? 0,
          );
        }
      }
    }
  });
});

describe("buildFoodFavorites and buildForgottenFavorites", () => {
  const clock = createIntakeClock(new Date("2026-06-15T20:00:00.000Z"));
  const targets: PlotRankingTarget[] = [
    recipeTarget(recipeOne, "rec-1", "Synthetic Curry", "2026-04-01"),
    recipeTarget(recipeTwo, "rec-2", "Synthetic Pasta", "2026-06-10"),
    recipeTarget(recipeThree, "rec-3", "Synthetic Soup", null),
    recipeTarget(recipeFour, "rec-4", "Synthetic Salad", null),
  ];

  const comparisons: StoredComparison[] = [
    comparison("rc1", "rec-1", "rec-2", "a", "2026-05-01T18:00:00.000Z"),
    comparison("rc2", "rec-1", "rec-3", "a", "2026-05-01T18:02:00.000Z"),
    comparison("rc3", "rec-2", "rec-3", "a", "2026-05-01T18:04:00.000Z"),
  ];

  const portions: RecipeMealPortionFact[] = [
    // Actual logged meal for rec-1 (75 days before 2026-06-15)
    {
      recipeId: "rec-1",
      mealId: "m1",
      mealDate: "2026-04-01",
      mealType: "dinner",
      intakeIntent: "logged",
      confirmedAt: new Date("2026-04-01T19:00:00.000Z"),
    },
    // Skipped portion for rec-1 on 2026-06-12: MUST be excluded!
    {
      recipeId: "rec-1",
      mealId: "m2",
      mealDate: "2026-06-12",
      mealType: "dinner",
      intakeIntent: "skipped",
      confirmedAt: null,
    },
    // Future planned portion for rec-1 on 2026-06-20: MUST be excluded!
    {
      recipeId: "rec-1",
      mealId: "m3",
      mealDate: "2026-06-20",
      mealType: "dinner",
      intakeIntent: "planned",
      confirmedAt: null,
    },
    // Actual meal for rec-2 (5 days before 2026-06-15)
    {
      recipeId: "rec-2",
      mealId: "m4",
      mealDate: "2026-06-10",
      mealType: "lunch",
      intakeIntent: "logged",
      confirmedAt: new Date("2026-06-10T12:30:00.000Z"),
    },
  ];

  const costFacts: RecipeCostFact[] = [
    {
      recipeId: "rec-1",
      yield: null,
      servings: 4,
      cost: {
        status: "complete",
        lower: 16,
        upper: null,
        coverage: { covered: 4, total: 4 },
      },
    },
    {
      recipeId: "rec-2",
      yield: null,
      servings: 2,
      cost: {
        status: "partial",
        lower: 7.5,
        upper: null,
        coverage: { covered: 2, total: 3 },
      },
    },
  ];

  it("excludes skipped and future portions, computes cost per serving, and separates unknown history from never tried", () => {
    const food = buildFoodFavorites({
      recipePool: "all",
      targets,
      comparisons,
      portions,
      costFacts,
      dateFrom: "2026-01-01",
      dateTo: "2026-06-15",
      clock,
    });

    expect(food.scaleKind).toBe("recipe_ordinal");
    expect(food.coverage.skippedPortionsExcluded).toBe(1);
    expect(food.coverage.futurePortionsExcluded).toBe(1);
    expect(food.coverage.unknownMealDateCount).toBe(1); // rec-3 compared, no actual meal
    expect(food.coverage.neverTriedCount).toBe(1); // rec-4 neither compared nor eaten

    const curry = food.items.find((i) => i.target.id === recipeOne)!;
    expect(curry.rank).toBe(1);
    expect(curry.totalMealCount).toBe(1);
    expect(curry.lastEatenDate).toBe("2026-04-01");
    expect(curry.daysSinceLastEaten).toBe(75);
    expect(curry.costPerServingCents).toBe(400);
    expect(curry.costStatus).toBe("complete");

    const soup = food.items.find((i) => i.target.id === recipeThree)!;
    expect(soup.mealHistoryStatus).toBe("unknown_history");

    const salad = food.items.find((i) => i.target.id === recipeFour)!;
    expect(salad.mealHistoryStatus).toBe("never_tried");

    const forgotten = buildForgottenFavorites(food.items, {
      maxRank: 4,
      minDaysSinceEaten: 30,
    });
    expect(forgotten.counts.matchingCount).toBe(1);
    expect(forgotten.counts.recentlyEatenCount).toBe(1);
    expect(forgotten.counts.unknownHistoryCount).toBe(1);
    expect(forgotten.counts.neverTriedCount).toBe(1);
    expect(forgotten.candidates[0]!.target.id).toBe(recipeOne);
    expect(forgotten.candidates[0]!.bucket).toBe("forgotten");

    const stricter = buildForgottenFavorites(food.items, {
      maxRank: 4,
      minDaysSinceEaten: 30,
      minComparisons: curry.comparisons + 1,
    });
    expect(stricter.counts.recentlyEatenCount).toBe(1);
    expect(
      stricter.candidates.map((candidate) => candidate.target.id),
    ).not.toContain(recipeOne);
    expect(stricter.counts.matchingCount).toBe(0);
    expect(food.items).toContain(curry);
  });

  it("excludes skipped and future planned portions from retrospective firstEatenDateByFitId and matches canonical recipe targets", () => {
    const recipePortionRows = [
      {
        recipeId: "rec-1" as Parameters<
          typeof selectTriedRecipes
        >[0][number]["recipeId"],
        recipeShortcode: recipeOne,
        recipeName: "Synthetic Curry",
        mealId: "m-skip",
        mealDate: "2026-01-10",
        mealType: "dinner" as const,
        intakeIntent: "skipped" as const,
        confirmedAt: null,
      },
      {
        recipeId: "rec-1" as Parameters<
          typeof selectTriedRecipes
        >[0][number]["recipeId"],
        recipeShortcode: recipeOne,
        recipeName: "Synthetic Curry",
        mealId: "m-actual",
        mealDate: "2026-04-01",
        mealType: "dinner" as const,
        intakeIntent: "logged" as const,
        confirmedAt: new Date("2026-04-01T19:00:00.000Z"),
      },
      {
        recipeId: "rec-2" as Parameters<
          typeof selectTriedRecipes
        >[0][number]["recipeId"],
        recipeShortcode: recipeTwo,
        recipeName: "Synthetic Pasta",
        mealId: "m-future",
        mealDate: "2026-06-25",
        mealType: "dinner" as const,
        intakeIntent: "planned" as const,
        confirmedAt: null,
      },
    ];

    const triedTargets = buildRecipeTargets(
      selectTriedRecipes(recipePortionRows, clock),
    );
    expect(triedTargets.map((t) => t.id)).toEqual([recipeOne]);

    const firstDates = buildFirstEatenDatesByFitId(
      [
        ...triedTargets,
        recipeTarget(recipeTwo, "rec-2", "Synthetic Pasta", null),
      ],
      recipePortionRows,
      clock,
    );
    // Skipped 2026-01-10 must NOT leak; earliest actual intake is 2026-04-01.
    expect(firstDates.get(recipeOne)).toBe("2026-04-01");
    // Future planned 2026-06-25 must NOT count as eaten.
    expect(firstDates.get(recipeTwo)).toBeNull();

    // Parity with canonical computeRanking(..., thetaSortKey)
    const canonicalRecipeComp = computeRanking({
      targets,
      comparisons,
      rankedFitIds: targets.map((t) => t.fitId),
      sortKey: thetaSortKey,
    });
    const food = buildFoodFavorites({
      recipePool: "all",
      targets,
      comparisons,
      portions,
      costFacts,
      dateFrom: "2026-01-01",
      dateTo: "2026-06-15",
      clock,
    });
    for (const item of food.items) {
      expect(item.rank).toBe(canonicalRecipeComp.ranks.get(item.target.id));
      expect(item.comparisons).toBe(
        canonicalRecipeComp.fit.items.get(item.target.id)?.comparisons ?? 0,
      );
    }
  });
});

describe("buildMethodComparison and computeSpearmanCorrelation", () => {
  it("suppresses correlation below 3 pairs or on constant inputs and handles ties", () => {
    expect(
      computeSpearmanCorrelation([
        [1, 2],
        [2, 3],
      ]).spearmanRho,
    ).toBeNull();
    expect(
      computeSpearmanCorrelation([
        [5, 1],
        [5, 2],
        [5, 3],
      ]).spearmanRho,
    ).toBeNull();
    expect(
      computeSpearmanCorrelation([
        [1, 10],
        [2, 20],
        [3, 30],
        [4, 40],
      ]).spearmanRho,
    ).toBe(1);
  });

  it("separates direct ratings, personal fitted preference, and household consensus with overlap counts", () => {
    const targets: PlotRankingTarget[] = [
      showTarget("s1", "Act One", "2026-01-01", outingOne, 9),
      showTarget("s2", "Act Two", "2026-01-02", outingTwo, 7),
      showTarget("s3", "Act Three", "2026-01-03", outingThree, 5),
    ];
    const comparisons: StoredComparison[] = [
      comparison("m1", "s2", "s1", "a", "2026-02-01T18:00:00.000Z"),
      comparison("m2", "s2", "s3", "a", "2026-02-01T18:05:00.000Z"),
      comparison("m3", "s1", "s3", "a", "2026-02-01T18:10:00.000Z"),
    ];

    const asOf = new Date("2026-03-01T12:00:00.000Z");
    const { evolution, computation } = buildRankingEvolution({
      scope: "outing_sets:shows",
      targets,
      comparisons,
      dateFrom: "2026-01-01",
      dateTo: "2026-03-01",
      asOf,
      includeComedy: false,
      includeRecency: false,
      topN: 10,
    });

    const consensus = fitConsensus({
      members: [
        {
          memberId: memberOne,
          items: targets.map((t) => ({ id: t.fitId, seedTheta: t.seedTheta })),
          comparisons: [
            { a: "s2", b: "s1", winner: "s2" },
            { a: "s2", b: "s3", winner: "s2" },
            { a: "s1", b: "s3", winner: "s1" },
          ],
        },
        {
          memberId: memberTwo,
          items: targets.map((t) => ({ id: t.fitId, seedTheta: t.seedTheta })),
          comparisons: [
            { a: "s1", b: "s2", winner: "s1" },
            { a: "s1", b: "s3", winner: "s1" },
            { a: "s2", b: "s3", winner: "s2" },
          ],
        },
      ],
      minComparisonsPerMember: 2,
    });

    const method = buildMethodComparison({
      scope: "outing_sets:shows",
      targets,
      computation,
      consensus,
      participatingMembers: [
        { id: memberOne, name: "Member One", activeComparisons: 3, weight: 1 },
        { id: memberTwo, name: "Member Two", activeComparisons: 3, weight: 1 },
      ],
      includeComedy: false,
      includeRecency: false,
      minComparisonsPerMember: 2,
      asOf,
    });

    expect(method.coverage.withDirectRating).toBe(3);
    expect(method.coverage.withPersonalComparisons).toBe(3);
    expect(method.coverage.inConsensusPool).toBe(3);
    expect(method.coverage.overlapAllThree).toBe(3);
    expect(method.correlations.directVsFitted.spearmanRho).not.toBeNull();
    expect(method.correlations.fittedVsConsensus.spearmanRho).not.toBeNull();

    // Validate the full combined output against plotRankingsOutputSchema.
    const food = buildFoodFavorites({
      recipePool: "tried",
      targets: [],
      comparisons: [],
      portions: [],
      costFacts: [],
      dateFrom: "2026-01-01",
      dateTo: "2026-03-01",
      clock: createIntakeClock(asOf),
    });
    const forgotten = buildForgottenFavorites(food.items, {
      maxRank: 15,
      minDaysSinceEaten: 30,
    });
    plotRankingsOutputSchema.parse({
      dateFrom: "2026-01-01",
      dateTo: "2026-03-01",
      asOf: "2026-03-01",
      scope: "outing_sets:shows",
      member: { id: memberOne, name: "Member One" },
      availableMembers: [
        { id: memberOne, name: "Member One" },
        { id: memberTwo, name: "Member Two" },
      ],
      warnings: [],
      evolution,
      foodFavorites: food,
      forgottenFavorites: forgotten,
      methodComparison: method,
    });
  });
});

it("only warns about empty recipe comparisons in recipe scope, once", () => {
  const empty = { sessionCount: 0, windowSessionCount: 0 };
  expect(
    rankingCoverageWarnings(
      "outing_sets:shows",
      { sessionCount: 1, windowSessionCount: 1 },
      0,
    ),
  ).toEqual([]);
  expect(rankingCoverageWarnings("outing_sets:shows", empty, 0)).toEqual([
    expect.stringContaining("pairwise comparisons"),
  ]);
  expect(rankingCoverageWarnings("recipes", empty, 0)).toEqual([
    expect.stringContaining("recipe comparisons"),
  ]);
});
