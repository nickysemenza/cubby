import type {
  LedgerPartyId,
  RankingComparisonId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { fitBradleyTerry } from "~/domains/ranking/lib/bradley-terry";
import { thetaSortKey } from "~/domains/ranking/lib/insights";
import { pairKey } from "~/domains/ranking/lib/matchmaking";
import { createIntakeClock } from "~/lib/meal-intake";

import {
  RECIPE_PRIOR_ALPHA,
  SHOW_PRIOR_ALPHA,
  buildRecipeTargets,
  buildShowTargets,
  chooseMatch,
  computeRanking,
  createRankingFitCache,
  rankedTargetsFor,
  rankingRevision,
  selectTriedRecipes,
  type RankingTarget,
  type RecipePortionRow,
  type StoredComparison,
} from "./ranking";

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

function showTargets(): RankingTarget[] {
  return buildShowTargets(
    [
      {
        setId: uuid(1),
        date: "2024-03-01",
        setType: "live",
        publicSlug: "synthetic-band-alpha",
        outingName: "Synthetic Fest",
        outingShortcode: testShortcode("outing", "fest"),
        placeName: "Test Hall",
      },
      {
        setId: uuid(2),
        date: "2024-03-02",
        setType: "dj",
        publicSlug: null,
        outingName: "Synthetic Fest",
        outingShortcode: testShortcode("outing", "fest"),
        placeName: null,
      },
      {
        setId: uuid(3),
        date: "2024-04-10",
        setType: "comedy",
        publicSlug: "synthetic-comic",
        outingName: "Test Comedy Night",
        outingShortcode: testShortcode("outing", "comedy"),
        placeName: "Test Club",
      },
    ],
    new Map([
      [uuid(1), ["Synthetic Band A", "Synthetic Band B"]],
      [uuid(3), ["Test Comic"]],
    ]),
    new Map([[uuid(1), 8]]),
  );
}

describe("show targets", () => {
  it("labels by billed artists, freezes fit ids to the public slug, and seeds from the set rating", () => {
    const [alpha, dj, comic] = showTargets();
    expect(alpha).toMatchObject({
      id: uuid(1),
      fitId: "synthetic-band-alpha",
      label: "Synthetic Band A, Synthetic Band B",
      subtitle: "Synthetic Fest · Test Hall",
      seedRating: 8,
      alpha: SHOW_PRIOR_ALPHA,
    });
    expect(alpha?.seedTheta).toBeGreaterThan(0);
    expect(dj).toMatchObject({
      fitId: uuid(2),
      label: "Synthetic Fest",
      subtitle: "Synthetic Fest",
      seedRating: null,
      seedTheta: 0,
    });
    expect(comic?.setType).toBe("comedy");
  });
});

describe("ranking revision", () => {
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

  it("is stable across input order", () => {
    expect(revisionOf(base)).toBe(revisionOf(base.toReversed()));
    expect(revisionOf(base, targets.toReversed())).toBe(revisionOf(base));
  });

  it("changes on a vote, a void, a seed change, and a liveness change", () => {
    const original = revisionOf(base);
    const voted = revisionOf([
      ...base,
      comparison(uuid(1), uuid(3), "b", "2024-05-01T10:10:00Z"),
    ]);
    const voided = revisionOf([
      { ...base[0]!, voidedAt: new Date("2024-05-02T00:00:00Z") },
      base[1]!,
    ]);
    const reseeded = revisionOf(
      base,
      targets.map((target) =>
        target.id === uuid(1) ? { ...target, seedRating: 9 } : target,
      ),
    );
    const delisted = revisionOf(
      base,
      targets.filter((target) => target.id !== uuid(2)),
    );
    const revisions = [original, voted, voided, reseeded, delisted];
    expect(new Set(revisions).size).toBe(revisions.length);
  });

  it("only moves with the clock when concert recency feeds the result", () => {
    const input = {
      scope: "outing_sets:shows" as const,
      ledgerPartyId: MEMBER,
      targets,
      comparisons: base,
    };
    expect(rankingRevision({ ...input, recencyDay: null })).toBe(
      rankingRevision(input),
    );
    expect(rankingRevision({ ...input, recencyDay: "2024-06-01" })).not.toBe(
      rankingRevision({ ...input, recencyDay: "2024-06-02" }),
    );
  });

  it("reuses a cached fit for an unchanged revision and refits after a vote", () => {
    const cache = createRankingFitCache(2);
    const run = (rows: readonly StoredComparison[]) =>
      computeRanking({
        targets,
        comparisons: rows,
        rankedFitIds: targets.map((target) => target.fitId),
        sortKey: thetaSortKey,
        fitKey: revisionOf(rows),
        cache,
      });
    const first = run(base);
    const again = run(base);
    expect(again.fit).toBe(first.fit);
    expect(cache.size).toBe(1);

    const afterVote = run([
      ...base,
      comparison(uuid(1), uuid(3), "a", "2024-05-01T10:20:00Z"),
    ]);
    expect(afterVote.fit).not.toBe(first.fit);
    expect(cache.size).toBe(2);

    run([...base, comparison(uuid(2), uuid(1), "b", "2024-05-01T10:30:00Z")]);
    expect(cache.size).toBe(2);
  });
});

describe("show ranking", () => {
  const targets = showTargets();
  const rows = [
    comparison(uuid(1), uuid(3), "b", "2024-05-01T10:00:00Z"),
    comparison(uuid(3), uuid(2), "a", "2024-05-01T10:05:00Z"),
    comparison(uuid(1), uuid(2), "a", "2024-05-01T10:10:00Z"),
    comparison(uuid(1), uuid(2), "skip", "2024-05-01T10:15:00Z"),
    comparison(uuid(2), uuid(3), "b", "2024-05-01T10:20:00Z", {
      voidedAt: new Date("2024-05-01T10:21:00Z"),
    }),
  ];

  it("fits across comedy for parity and ranks only the shown targets", () => {
    const ranked = rankedTargetsFor("outing_sets:shows", targets, false);
    expect(ranked.map((target) => target.id)).toEqual([uuid(1), uuid(2)]);
    const result = computeRanking({
      targets,
      comparisons: rows,
      rankedFitIds: ranked.map((target) => target.fitId),
      sortKey: thetaSortKey,
    });
    const reference = fitBradleyTerry(
      targets.map((target) => ({
        id: target.fitId,
        seedTheta: target.seedTheta,
      })),
      [
        { winnerId: "synthetic-comic", loserId: "synthetic-band-alpha" },
        { winnerId: "synthetic-comic", loserId: uuid(2) },
        { winnerId: "synthetic-band-alpha", loserId: uuid(2) },
      ],
    );
    for (const target of targets) {
      expect(result.fit.items.get(target.fitId)?.theta).toBe(
        reference.items.get(target.fitId)?.theta,
      );
    }
    expect([...result.ranks.keys()].toSorted()).toEqual(
      ["synthetic-band-alpha", uuid(2)].toSorted(),
    );
    expect(result.judged).toHaveLength(3);
    expect(result.skips).toBe(1);
    expect(result.activeRows).toHaveLength(4);
  });

  it("offers an unjudged pair before rechecking the oldest judgement", () => {
    const result = computeRanking({
      targets,
      comparisons: rows.slice(0, 2),
      rankedFitIds: targets.map((target) => target.fitId),
      sortKey: thetaSortKey,
    });
    const fresh = chooseMatch(targets, result, {
      excludePairKeys: [],
      focusTargetIds: [],
      random: () => 0,
    });
    expect(fresh?.isRecheck).toBe(false);
    expect(pairKey(fresh?.a.id ?? "", fresh?.b.id ?? "")).toBe(
      pairKey(uuid(1), uuid(2)),
    );

    const exhausted = computeRanking({
      targets,
      comparisons: rows.slice(0, 3),
      rankedFitIds: targets.map((target) => target.fitId),
      sortKey: thetaSortKey,
    });
    const recheck = chooseMatch(targets, exhausted, {
      excludePairKeys: [],
      focusTargetIds: [],
      random: () => 0,
    });
    expect(recheck?.isRecheck).toBe(true);
    expect(pairKey(recheck?.a.id ?? "", recheck?.b.id ?? "")).toBe(
      pairKey(uuid(1), uuid(3)),
    );
  });
});

describe("recipe tried pool", () => {
  // Noon UTC on 2026-06-15 is the morning of the same household day.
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

  it("keeps logged and elapsed planned portions and drops skipped and future planned ones", () => {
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
    expect(pool.map((entry) => entry.recipeId).toSorted()).toEqual(
      [recipeA, recipeB, recipeE].toSorted(),
    );
    expect(
      pool.find((entry) => entry.recipeId === recipeA)?.lastEatenDate,
    ).toBe("2026-06-10");
  });

  it("builds shortcode-keyed targets with a neutral, looser prior", () => {
    const [target] = buildRecipeTargets(
      selectTriedRecipes(
        [portion(recipeA, "soup", "2026-06-01", "logged")],
        clock,
      ),
    );
    expect(target).toMatchObject({
      id: testShortcode("recipe", "soup"),
      internalId: recipeA,
      fitId: testShortcode("recipe", "soup"),
      entityKind: "recipe",
      seedTheta: 0,
      alpha: RECIPE_PRIOR_ALPHA,
      setType: null,
      seedRating: null,
    });
  });
});
