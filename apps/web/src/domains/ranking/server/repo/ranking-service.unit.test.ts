import type {
  LedgerPartyId,
  RankingComparisonId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseMatch,
  computeRanking,
  coverageStats,
  type RankingTarget,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import { SESSION_GAP_MS, thetaSortKey } from "~/domains/ranking/lib/insights";
import { pairKey } from "~/domains/ranking/lib/matchmaking";
import { createIntakeClock } from "~/lib/meal-intake";

import { createRankingFitCache, rankingRevision } from "./ranking";
import {
  RECIPE_PRIOR_ALPHA,
  buildRecipeTargets,
  selectTriedRecipes,
  type RecipePortionRow,
} from "./recipe-targets";
import { SHOW_PRIOR_ALPHA, buildShowTargets } from "./show-targets";

const MEMBER = "00000000-0000-4000-8000-0000000000a1" as LedgerPartyId;
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

let comparisonSeq = 0;
function comparison(
  aId: string,
  bId: string,
  outcome: StoredComparison["outcome"],
  createdAt: string,
  overrides: Partial<StoredComparison> = {},
): StoredComparison {
  comparisonSeq++;
  return {
    id: uuid(10_000 + comparisonSeq) as RankingComparisonId,
    aId,
    bId,
    outcome,
    isRecheck: false,
    idempotencyKey: `synthetic-${comparisonSeq}`,
    createdAt: new Date(createdAt),
    updatedAt: new Date(createdAt),
    voidedAt: null,
    ...overrides,
  };
}

function showTargets(reverseInput = false): RankingTarget[] {
  const rows = [
    {
      setId: uuid(1),
      date: "2024-03-01",
      setType: "live" as const,
      publicSlug: "synthetic-band-alpha",
      outingName: "Synthetic Fest",
      outingShortcode: testShortcode("outing", "fest"),
      placeName: "Test Hall",
      rating: 8,
    },
    {
      setId: uuid(2),
      date: "2024-03-02",
      setType: "dj" as const,
      publicSlug: null,
      outingName: "Synthetic Fest",
      outingShortcode: testShortcode("outing", "fest"),
      placeName: null,
      rating: null,
    },
    {
      setId: uuid(3),
      date: "2024-04-10",
      setType: "comedy" as const,
      publicSlug: "synthetic-comic",
      outingName: "Test Comedy Night",
      outingShortcode: testShortcode("outing", "comedy"),
      placeName: "Test Club",
      rating: null,
    },
  ];
  return buildShowTargets(
    reverseInput ? rows.toReversed() : rows,
    new Map([
      [uuid(1), ["Synthetic Band A", "Synthetic Band B"]],
      [uuid(3), ["Test Comic"]],
    ]),
  );
}

describe("show targets", () => {
  it("labels by billed artists, freezes fit ids, carries entityName, and orders stably", () => {
    const built = showTargets();
    expect(showTargets(true)).toEqual(built);
    const [alpha, dj, comic] = built;
    expect(alpha).toMatchObject({
      id: uuid(1),
      fitId: "synthetic-band-alpha",
      label: "Synthetic Band A, Synthetic Band B",
      subtitle: "Synthetic Fest · Test Hall",
      entityName: "Synthetic Fest",
      seedRating: 8,
      alpha: SHOW_PRIOR_ALPHA,
    });
    expect(alpha?.seedTheta).toBeGreaterThan(0);
    expect(dj).toMatchObject({
      fitId: uuid(2),
      label: "Synthetic Fest",
      subtitle: "Synthetic Fest",
      entityName: "Synthetic Fest",
      seedRating: null,
      seedTheta: 0,
    });
    expect(comic?.setType).toBe("comedy");
  });
});

describe("ranking revision, fit cache, and recheck scheduling", () => {
  const targets = showTargets();
  const base = [
    comparison(uuid(1), uuid(2), "a", "2024-05-01T10:00:00Z"),
    comparison(uuid(2), uuid(3), "draw", "2024-05-01T10:05:00Z"),
  ];
  const revisionOf = (
    rows: readonly StoredComparison[],
    items: readonly RankingTarget[] = targets,
  ) =>
    rankingRevision({
      scope: "outing_sets:shows",
      ledgerPartyId: MEMBER,
      targets: items,
      comparisons: rows,
    });

  it("hashes order-independently and invalidates on votes, voids, seeds, liveness, and recency day", () => {
    const original = revisionOf(base);
    expect(original).toMatch(/^r1-[0-9a-f]{64}$/u);
    expect(revisionOf(base.toReversed(), targets.toReversed())).toBe(original);

    const revisions = [
      original,
      revisionOf([
        ...base,
        comparison(uuid(1), uuid(3), "b", "2024-05-01T10:10:00Z"),
      ]),
      revisionOf([
        { ...base[0]!, voidedAt: new Date("2024-05-02T00:00:00Z") },
        base[1]!,
      ]),
      revisionOf(
        base,
        targets.map((t) => (t.id === uuid(1) ? { ...t, seedRating: 9 } : t)),
      ),
      revisionOf(
        base,
        targets.filter((t) => t.id !== uuid(2)),
      ),
    ];
    expect(new Set(revisions).size).toBe(revisions.length);

    const input = {
      scope: "outing_sets:shows" as const,
      ledgerPartyId: MEMBER,
      targets,
      comparisons: base,
    };
    expect(rankingRevision({ ...input, recencyDay: "2024-06-01" })).not.toBe(
      rankingRevision({ ...input, recencyDay: "2024-06-02" }),
    );
  });

  it("reuses cached fits for unchanged revisions and evicts LRU entries", () => {
    const cache = createRankingFitCache(2);
    const run = (rows: readonly StoredComparison[]) =>
      computeRanking({
        targets,
        comparisons: rows,
        rankedFitIds: targets.map((t) => t.fitId),
        sortKey: thetaSortKey,
        fitKey: revisionOf(rows),
        cache,
      });
    const rowsB = [
      ...base,
      comparison(uuid(1), uuid(3), "a", "2024-05-01T10:20:00Z"),
    ];
    const rowsC = [
      ...base,
      comparison(uuid(2), uuid(1), "b", "2024-05-01T10:30:00Z"),
    ];

    const first = run(base);
    const second = run(rowsB);
    expect(second.fit).not.toBe(first.fit);
    expect(run(base).fit).toBe(first.fit);
    run(rowsC);
    expect(cache.size).toBe(2);
    expect(run(base).fit).toBe(first.fit);
    expect(run(rowsB).fit).not.toBe(second.fit);
  });

  it("offers an unjudged pair before rechecking the oldest judgement", () => {
    const rows = [
      comparison(uuid(1), uuid(3), "b", "2024-05-01T10:00:00Z"),
      comparison(uuid(3), uuid(2), "a", "2024-05-01T10:05:00Z"),
      comparison(uuid(1), uuid(2), "a", "2024-05-01T10:10:00Z"),
    ];
    const fresh = chooseMatch(
      targets,
      computeRanking({
        targets,
        comparisons: rows.slice(0, 2),
        rankedFitIds: targets.map((t) => t.fitId),
        sortKey: thetaSortKey,
      }),
      { excludePairKeys: [], focusTargetIds: [], random: () => 0 },
    );
    expect(fresh?.isRecheck).toBe(false);
    expect(pairKey(fresh?.a.id ?? "", fresh?.b.id ?? "")).toBe(
      pairKey(uuid(1), uuid(2)),
    );

    const recheck = chooseMatch(
      targets,
      computeRanking({
        targets,
        comparisons: rows,
        rankedFitIds: targets.map((t) => t.fitId),
        sortKey: thetaSortKey,
      }),
      { excludePairKeys: [], focusTargetIds: [], random: () => 0 },
    );
    expect(recheck?.isRecheck).toBe(true);
    expect(pairKey(recheck?.a.id ?? "", recheck?.b.id ?? "")).toBe(
      pairKey(uuid(1), uuid(3)),
    );
  });

  it("tracks latest-session movement, ignores orphans, and reports coverage stats", () => {
    const day1 = new Date("2024-05-01T10:00:00Z").getTime();
    const day2 = day1 + 60_000 + SESSION_GAP_MS + 1;
    const firstSession = [
      comparison(uuid(1), uuid(2), "a", new Date(day1).toISOString()),
      comparison(uuid(2), uuid(3), "a", new Date(day1 + 60_000).toISOString()),
    ];
    const single = computeRanking({
      targets,
      comparisons: firstSession,
      rankedFitIds: targets.map((t) => t.fitId),
      sortKey: thetaSortKey,
    });
    expect(single.hasPreviousSession).toBe(false);
    expect(single.movement.size).toBe(0);

    const multiSession = [
      ...firstSession,
      ...Array.from({ length: 6 }, (_, i) =>
        comparison(uuid(3), uuid(1), "a", new Date(day2 + i).toISOString()),
      ),
      comparison(uuid(3), uuid(999), "a", new Date(day2 + 10).toISOString()),
      comparison(uuid(1), uuid(2), "skip", new Date(day2 + 20).toISOString()),
    ];
    const computed = computeRanking({
      targets,
      comparisons: multiSession,
      rankedFitIds: targets.map((t) => t.fitId),
      sortKey: thetaSortKey,
    });
    expect(computed.hasPreviousSession).toBe(true);
    expect(computed.movement.get("synthetic-comic")).toBe(2);
    expect(computed.movement.get("synthetic-band-alpha")).toBe(-2);
    expect(computed.movement.has(uuid(2))).toBe(false);
    expect(coverageStats(targets, computed)).toEqual({
      totalItems: 3,
      totalComparisons: 9,
      activeComparisons: 8,
      skips: 1,
      uncomparedCount: 0,
      minComparisons: 2,
      medianComparisons: 7,
      targetComparisonsPerItem: 10,
      coverageRatio: 1,
    });
  });
});

describe("recipe tried pool", () => {
  const clock = createIntakeClock(new Date("2026-06-15T19:00:00Z"));
  const recipeA = testEntityId("recipe", "synthetic-soup");
  const recipeB = testEntityId("recipe", "synthetic-salad");
  const recipeC = testEntityId("recipe", "synthetic-stew");
  const recipeD = testEntityId("recipe", "synthetic-pie");
  const recipeE = testEntityId("recipe", "synthetic-tacos");
  const portion = (
    recipeId: RecipeId,
    seed: string,
    mealDate: string,
    intakeIntent: RecipePortionRow["intakeIntent"],
    confirmedAt: Date | null = null,
  ): RecipePortionRow => ({
    recipeId,
    recipeShortcode: testShortcode("recipe", seed),
    recipeName: `Synthetic ${seed}`,
    mealDate,
    mealType: "lunch",
    intakeIntent,
    confirmedAt,
  });

  it("filters logged/elapsed portions, advances with the clock, and builds shortcode targets", () => {
    const pool = selectTriedRecipes(
      [
        portion(recipeA, "soup", "2026-06-01", "logged"),
        portion(recipeA, "soup", "2026-06-10", "planned"),
        portion(recipeB, "salad", "2026-06-02", "planned"),
        portion(recipeC, "stew", "2026-06-03", "skipped"),
        portion(recipeD, "pie", "2026-07-01", "planned"),
        portion(
          recipeE,
          "tacos",
          "2026-06-04",
          null,
          new Date("2026-06-04T20:00:00Z"),
        ),
      ],
      clock,
    );
    expect(pool.map((e) => e.recipeId).toSorted()).toEqual(
      [recipeA, recipeB, recipeE].toSorted(),
    );
    expect(pool.find((e) => e.recipeId === recipeA)?.lastEatenDate).toBe(
      "2026-06-10",
    );

    const futurePie = [portion(recipeD, "pie", "2026-07-01", "planned")];
    expect(selectTriedRecipes(futurePie, clock)).toEqual([]);
    expect(
      selectTriedRecipes(
        futurePie,
        createIntakeClock(new Date("2026-07-02T19:00:00Z")),
      ),
    ).toHaveLength(1);

    const built = buildRecipeTargets(pool);
    expect(buildRecipeTargets(pool.toReversed())).toEqual(built);
    expect(built.find((t) => t.internalId === recipeA)).toMatchObject({
      id: testShortcode("recipe", "soup"),
      fitId: testShortcode("recipe", "soup"),
      entityKind: "recipe",
      entityName: "Synthetic soup",
      seedTheta: 0,
      alpha: RECIPE_PRIOR_ALPHA,
    });
  });
});
