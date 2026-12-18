import type {
  LedgerPartyId,
  RankingComparisonId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { fitBradleyTerry } from "~/domains/ranking/lib/bradley-terry";
import {
  chooseMatch,
  computeRanking,
  concertInstant,
  rankedTargetsFor,
  showSortKey,
  type RankingTarget,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import {
  concertSortKey,
  rankMovement,
  ranksFromFit,
  SESSION_GAP_MS,
  thetaSortKey,
} from "~/domains/ranking/lib/insights";
import { pairKey } from "~/domains/ranking/lib/matchmaking";
import {
  applyRecencyToStars,
  starsFromTheta,
} from "~/domains/ranking/lib/scale";
import { createIntakeClock } from "~/lib/meal-intake";
import { mockWhereDatabase } from "~/server/testing/mock-db";

import { createRankingFitCache, rankingRevision } from "./ranking";
import {
  RECIPE_PRIOR_ALPHA,
  buildRecipeTargets,
  selectTriedRecipes,
  type RecipePortionRow,
} from "./recipe-targets";
import {
  SHOW_PRIOR_ALPHA,
  buildShowTargetSetsQuery,
  buildShowTargets,
} from "./show-targets";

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
  it("labels by billed artists, freezes fit ids to the public slug, seeds from the set rating, and orders stably", () => {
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

    const reversed = buildShowTargets(
      [
        {
          setId: uuid(3),
          date: "2024-04-10",
          setType: "comedy",
          publicSlug: "synthetic-comic",
          outingName: "Test Comedy Night",
          outingShortcode: testShortcode("outing", "comedy"),
          placeName: "Test Club",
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
          setId: uuid(1),
          date: "2024-03-01",
          setType: "live",
          publicSlug: "synthetic-band-alpha",
          outingName: "Synthetic Fest",
          outingShortcode: testShortcode("outing", "fest"),
          placeName: "Test Hall",
        },
      ],
      new Map([
        [uuid(1), ["Synthetic Band A", "Synthetic Band B"]],
        [uuid(3), ["Test Comic"]],
      ]),
      new Map([[uuid(1), 8]]),
    );
    expect(reversed).toEqual(showTargets());
  });

  it("requires live member set attendance without inheriting sets from parent festival attendance", () => {
    const query = buildShowTargetSetsQuery(mockWhereDatabase(), MEMBER).toSQL();
    expect(query.sql).toContain('from "OutingSetAttendance"');
    expect(query.sql).toContain('inner join "OutingSet"');
    expect(query.sql).toContain('"OutingSet"."deletedAt" is null');
    expect(query.sql).toContain('"OutingSet"."placeholderLabel" is null');
    expect(query.sql).toContain('inner join "Outing"');
    expect(query.sql).toContain('"Outing"."deletedAt" is null');
    expect(query.sql).toContain('"OutingSetAttendance"."ledgerPartyId" = $1');
    expect(query.sql).toContain('"OutingSetAttendance"."deletedAt" is null');
    expect(query.sql).not.toContain('"OutingAttendance"');
    expect(query.params).toEqual([MEMBER]);
  });

  it("requires both live member set attendance and same-member published outing when publishedOnly is set", () => {
    const query = buildShowTargetSetsQuery(mockWhereDatabase(), MEMBER, {
      publishedOnly: true,
    }).toSQL();
    expect(query.sql).toContain('from "OutingSetAttendance"');
    expect(query.sql).toContain('inner join "OutingAttendance"');
    expect(query.sql).toContain(
      '"OutingAttendance"."outingId" = "Outing"."id"',
    );
    expect(query.sql).toContain('"OutingAttendance"."ledgerPartyId" =');
    expect(query.sql).toContain('"OutingAttendance"."publishToSite" =');
    expect(query.sql).toContain('"OutingAttendance"."deletedAt" is null');
    expect(query.sql).toContain('"OutingSetAttendance"."ledgerPartyId" =');
    expect(query.sql).toContain('"OutingSetAttendance"."deletedAt" is null');
    expect(query.params).toEqual([MEMBER, true, MEMBER]);
  });
});

describe("ranking revision and fit cache", () => {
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

  it("hashes deterministically with sha256 and stays stable across input order", () => {
    const rev = revisionOf(base);
    expect(rev).toMatch(/^r1-[0-9a-f]{64}$/u);
    expect(rev).toBe(revisionOf(base.toReversed()));
    expect(revisionOf(base, targets.toReversed())).toBe(rev);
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

  it("reuses a cached fit for an unchanged revision, refits after a vote, and evicts LRU entries", () => {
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
    expect(cache.size).toBe(2);

    // Touching `base` promotes it to MRU so adding `rowsC` evicts `rowsB`.
    expect(run(base).fit).toBe(first.fit);
    run(rowsC);
    expect(cache.size).toBe(2);
    expect(run(base).fit).toBe(first.fit);
    expect(run(rowsB).fit).not.toBe(second.fit);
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

  it("returns stable output for equivalent inputs regardless of target or comparison order", () => {
    const fixedClock = new Date("2024-06-15T12:00:00Z");
    const sessionTwoStart = new Date(
      new Date("2024-05-01T10:15:00Z").getTime() + SESSION_GAP_MS + 60_000,
    ).toISOString();
    const multiSessionRows = [
      ...rows,
      comparison(uuid(2), uuid(1), "a", sessionTwoStart),
    ];

    const baseline = computeRanking({
      targets,
      comparisons: multiSessionRows,
      rankedFitIds: targets.map((target) => target.fitId),
      sortKey: showSortKey(targets, fixedClock, true),
    });
    const permutedTargets = targets.toReversed();
    const permuted = computeRanking({
      targets: permutedTargets,
      comparisons: multiSessionRows.toReversed(),
      rankedFitIds: permutedTargets.map((target) => target.fitId),
      sortKey: showSortKey(permutedTargets, fixedClock, true),
    });

    expect(permuted.fit).toEqual(baseline.fit);
    expect(permuted.ranks).toEqual(baseline.ranks);
    expect(permuted.movement).toEqual(baseline.movement);
    expect(permuted.records).toEqual(baseline.records);
    expect(permuted.activeRows).toEqual(baseline.activeRows);
    expect(permuted.judged).toEqual(baseline.judged);

    const matchA = chooseMatch(targets, baseline, {
      excludePairKeys: [],
      focusTargetIds: [],
      random: () => 0,
    });
    const matchB = chooseMatch(permutedTargets, permuted, {
      excludePairKeys: [],
      focusTargetIds: [],
      random: () => 0,
    });
    expect(matchB).toEqual(matchA);
  });

  it("isolates published and set-attended pools from private and unattended festival comparisons", () => {
    const publicPool = buildShowTargets(
      [
        {
          setId: uuid(10),
          date: "2024-03-01",
          setType: "live",
          publicSlug: "fest-attended-public",
          outingName: "Synthetic Mixed Fest",
          outingShortcode: testShortcode("outing", "mixed-fest"),
          placeName: "Main Field",
        },
        {
          setId: uuid(11),
          date: "2024-04-01",
          setType: "live",
          publicSlug: "solo-public",
          outingName: "Synthetic Solo Public",
          outingShortcode: testShortcode("outing", "solo-public"),
          placeName: "Test Hall",
        },
      ],
      new Map(),
      new Map([
        [uuid(10), 7],
        [uuid(11), 7],
      ]),
    );
    const privateSetId = uuid(12);
    const unattendedFestSetId = uuid(13);

    const publicOnlyComparison = comparison(
      uuid(10),
      uuid(11),
      "a",
      "2024-05-01T10:00:00Z",
    );
    const mixedComparisons = [
      publicOnlyComparison,
      comparison(uuid(10), privateSetId, "b", "2024-05-01T10:05:00Z"),
      comparison(uuid(10), unattendedFestSetId, "b", "2024-05-01T10:10:00Z"),
      comparison(
        privateSetId,
        unattendedFestSetId,
        "a",
        "2024-05-01T10:15:00Z",
      ),
    ];

    const fixedClock = new Date("2024-06-01T00:00:00Z");
    const clean = computeRanking({
      targets: publicPool,
      comparisons: [publicOnlyComparison],
      rankedFitIds: publicPool.map((target) => target.fitId),
      sortKey: showSortKey(publicPool, fixedClock, true),
    });
    const isolated = computeRanking({
      targets: publicPool,
      comparisons: mixedComparisons,
      rankedFitIds: publicPool.map((target) => target.fitId),
      sortKey: showSortKey(publicPool, fixedClock, true),
    });

    expect(isolated.fit).toEqual(clean.fit);
    expect(isolated.ranks).toEqual(clean.ranks);
    expect(isolated.records).toEqual(clean.records);
    expect(isolated.activeRows).toEqual(clean.activeRows);
    expect(isolated.judged).toEqual(clean.judged);
  });

  it("matches fixed-clock concert sort, recency stars, and session movement parity", () => {
    const agedAndRecent = buildShowTargets(
      [
        {
          setId: uuid(21),
          date: "2022-01-10",
          setType: "live",
          publicSlug: "aged-set",
          outingName: "Synthetic Aged Show",
          outingShortcode: testShortcode("outing", "aged"),
          placeName: "Old Hall",
        },
        {
          setId: uuid(22),
          date: "2025-05-25",
          setType: "live",
          publicSlug: "fresh-set",
          outingName: "Synthetic Fresh Show",
          outingShortcode: testShortcode("outing", "fresh"),
          placeName: "New Hall",
        },
      ],
      new Map(),
      new Map([
        [uuid(21), 7],
        [uuid(22), 7],
      ]),
    );
    const t1 = new Date("2025-05-26T10:00:00Z");
    const t2 = new Date(t1.getTime() + SESSION_GAP_MS + 60_000);
    const sessionRows = [
      comparison(uuid(22), uuid(21), "a", t1.toISOString()),
      comparison(uuid(21), uuid(22), "a", t2.toISOString()),
      comparison(
        uuid(21),
        uuid(22),
        "a",
        new Date(t2.getTime() + 1000).toISOString(),
      ),
    ];

    const earlyClock = new Date("2025-06-01T00:00:00Z");
    const lateClock = new Date("2027-06-01T00:00:00Z");
    const fitIds = agedAndRecent.map((target) => target.fitId);
    const dates = new Map(
      agedAndRecent.map((target) => [
        target.fitId,
        concertInstant(target.date!),
      ]),
    );

    const cache = createRankingFitCache(4);
    const fitKey = rankingRevision({
      scope: "outing_sets:shows",
      ledgerPartyId: MEMBER,
      targets: agedAndRecent,
      comparisons: sessionRows,
    });

    const atEarly = computeRanking({
      targets: agedAndRecent,
      comparisons: sessionRows,
      rankedFitIds: fitIds,
      sortKey: showSortKey(agedAndRecent, earlyClock, true),
      fitKey,
      cache,
    });
    const atLate = computeRanking({
      targets: agedAndRecent,
      comparisons: sessionRows,
      rankedFitIds: fitIds,
      sortKey: showSortKey(agedAndRecent, lateClock, true),
      fitKey,
      cache,
    });

    // Fixed clock affects recency display/sorting, never the underlying BT fit.
    expect(atLate.fit).toBe(atEarly.fit);

    const expectedEarlyRanks = ranksFromFit(
      atEarly.fit,
      fitIds,
      concertSortKey(dates, earlyClock),
    );
    const expectedEarlyMovement = rankMovement({
      comparisons: atEarly.judged,
      fitItems: agedAndRecent.map((target) => ({
        id: target.fitId,
        seedTheta: target.seedTheta,
        alpha: target.alpha,
      })),
      rankedIds: fitIds,
      sortKey: concertSortKey(dates, earlyClock),
      afterFit: atEarly.fit,
    });
    expect(atEarly.ranks).toEqual(expectedEarlyRanks);
    expect(atEarly.movement).toEqual(expectedEarlyMovement);

    const freshTheta = atEarly.fit.items.get("fresh-set")!.theta;
    const earlyFreshDisplay = applyRecencyToStars(
      starsFromTheta(freshTheta),
      concertInstant("2025-05-25"),
      earlyClock,
    );
    const lateFreshDisplay = applyRecencyToStars(
      starsFromTheta(freshTheta),
      concertInstant("2025-05-25"),
      lateClock,
    );
    expect(lateFreshDisplay).toBeGreaterThan(earlyFreshDisplay);

    // Without recency, ranks are clock-independent.
    const noRecencyEarly = computeRanking({
      targets: agedAndRecent,
      comparisons: sessionRows,
      rankedFitIds: fitIds,
      sortKey: showSortKey(agedAndRecent, earlyClock, false),
    });
    const noRecencyLate = computeRanking({
      targets: agedAndRecent,
      comparisons: sessionRows,
      rankedFitIds: fitIds,
      sortKey: showSortKey(agedAndRecent, lateClock, false),
    });
    expect(noRecencyLate.ranks).toEqual(noRecencyEarly.ranks);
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

  it("advances tried eligibility deterministically as the fixed clock passes mealtime", () => {
    const futurePie = [portion(recipeD, "pie", "2026-07-01", "planned")];
    expect(selectTriedRecipes(futurePie, clock)).toEqual([]);

    const afterMealClock = createIntakeClock(new Date("2026-07-02T19:00:00Z"));
    expect(selectTriedRecipes(futurePie, afterMealClock)).toHaveLength(1);
  });

  it("builds shortcode-keyed targets with a neutral, looser prior and stable ordering", () => {
    const entries = selectTriedRecipes(
      [
        portion(recipeB, "salad", "2026-06-02", "logged"),
        portion(recipeA, "soup", "2026-06-01", "logged"),
      ],
      clock,
    );
    const built = buildRecipeTargets(entries);
    expect(buildRecipeTargets(entries.toReversed())).toEqual(built);

    const soupTarget = built.find((target) => target.internalId === recipeA);
    expect(soupTarget).toMatchObject({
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
