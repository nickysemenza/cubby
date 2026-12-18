import { describe, expect, it } from "vite-plus/test";

import {
  fitBradleyTerry,
  logPosteriorAt,
  outcomesFromComparisons,
  winProbability,
  type BradleyTerryFit,
  type BradleyTerryItem,
  type BradleyTerryOutcome,
  type RankingComparison,
} from "./bradley-terry";
import { fitConsensus } from "./consensus";
import {
  concertSortKey,
  headToHead,
  rankMovement,
  ranksFromFit,
  SESSION_GAP_MS,
  splitSessions,
  type TimedComparison,
} from "./insights";
import {
  getComparisonStats,
  pairKey,
  selectNextMatch,
  type RankableItem,
} from "./matchmaking";
import {
  applyRecencyToStars,
  getRecencyBoost,
  roundStars,
  seedThetaFromRating,
  starsFromTheta,
} from "./scale";

const item = (id: string, seedTheta = 0, alpha?: number): BradleyTerryItem =>
  alpha === undefined ? { id, seedTheta } : { id, seedTheta, alpha };
const beat = (
  winnerId: string,
  loserId: string,
  weight?: number,
): BradleyTerryOutcome =>
  weight === undefined ? { winnerId, loserId } : { winnerId, loserId, weight };
const drew = (a: string, b: string): BradleyTerryOutcome => ({
  winnerId: a,
  loserId: b,
  draw: true,
});
const repeat = (
  winnerId: string,
  loserId: string,
  times: number,
): BradleyTerryOutcome[] =>
  Array.from({ length: times }, () => beat(winnerId, loserId));

function fitOf(fit: BradleyTerryFit, id: string) {
  const entry = fit.items.get(id);
  if (!entry) throw new Error(`missing ${id}`);
  return entry;
}
const thetaOf = (fit: BradleyTerryFit, id: string) => fitOf(fit, id).theta;

const GOLDEN_ITEMS: BradleyTerryItem[] = [
  item("set-alpha", 0.6),
  item("set-bravo", 0.25),
  item("set-charlie", 0.25),
  item("set-delta", 0),
  item("set-echo", 0),
  item("set-foxtrot", -0.25),
  item("set-golf", -0.6),
  item("set-hotel", 1.4),
  item("set-india", -0.9),
];

const GOLDEN_OUTCOMES: BradleyTerryOutcome[] = [
  ...repeat("set-alpha", "set-bravo", 3),
  ...repeat("set-alpha", "set-charlie", 2),
  ...repeat("set-alpha", "set-golf", 1),
  ...repeat("set-bravo", "set-delta", 2),
  ...repeat("set-bravo", "set-echo", 1),
  ...repeat("set-charlie", "set-echo", 2),
  ...repeat("set-charlie", "set-foxtrot", 2),
  ...repeat("set-delta", "set-foxtrot", 2),
  ...repeat("set-echo", "set-golf", 2),
  ...repeat("set-foxtrot", "set-golf", 1),
  ...repeat("set-golf", "set-delta", 1),
  ...repeat("set-hotel", "set-foxtrot", 1),
  drew("set-delta", "set-echo"),
];

/** Produced by the legacy concert solver on the fixture above (alpha = 2). */
const LEGACY_GOLDEN = new Map([
  [
    "set-alpha",
    {
      theta: 2.5582354087497627,
      se: 1.0777784337945628,
      wins: 6,
      comparisons: 6,
    },
  ],
  [
    "set-bravo",
    {
      theta: 0.7260915618867323,
      se: 0.8651611136524996,
      wins: 3,
      comparisons: 6,
    },
  ],
  [
    "set-charlie",
    {
      theta: 0.8983105171568952,
      se: 0.8983525606488068,
      wins: 4,
      comparisons: 6,
    },
  ],
  [
    "set-delta",
    {
      theta: -0.6544668303686677,
      se: 0.7691442614908588,
      wins: 2.5,
      comparisons: 6,
    },
  ],
  [
    "set-echo",
    {
      theta: -0.3952656264990021,
      se: 0.7792623019842495,
      wins: 2.5,
      comparisons: 6,
    },
  ],
  [
    "set-foxtrot",
    {
      theta: -1.2861615600448209,
      se: 0.8686763681489234,
      wins: 1,
      comparisons: 6,
    },
  ],
  [
    "set-golf",
    {
      theta: -1.3757370498124668,
      se: 0.8714064422661125,
      wins: 1,
      comparisons: 5,
    },
  ],
  [
    "set-hotel",
    {
      theta: 1.5146826726144023,
      se: 1.345519335646737,
      wins: 1,
      comparisons: 1,
    },
  ],
  [
    "set-india",
    { theta: -0.9000000000000001, se: Math.SQRT2, wins: 0, comparisons: 0 },
  ],
]);

function expectSameFit(
  actual: BradleyTerryFit,
  expected: BradleyTerryFit,
  tolerance = 1e-9,
) {
  expect([...actual.items.keys()]).toEqual([...expected.items.keys()]);
  for (const [id, want] of expected.items) {
    const got = fitOf(actual, id);
    expect(Math.abs(got.theta - want.theta)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(got.se - want.se)).toBeLessThanOrEqual(tolerance);
  }
}

describe("fitBradleyTerry", () => {
  it("matches the legacy solver at weight 1 and alpha 2, regardless of input order", () => {
    const fit = fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES);
    expect(fit.converged).toBe(true);
    expect(fit.iterations).toBe(250);
    for (const [id, want] of LEGACY_GOLDEN) {
      const got = fitOf(fit, id);
      expect(Math.abs(got.theta - want.theta)).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(got.se - want.se)).toBeLessThanOrEqual(1e-9);
      expect(got.wins).toBe(want.wins);
      expect(got.comparisons).toBe(want.comparisons);
    }
    const reversed = fitBradleyTerry(
      GOLDEN_ITEMS.toReversed(),
      GOLDEN_OUTCOMES.toReversed(),
    );
    expect(reversed.iterations).toBe(fit.iterations);
    expectSameFit(reversed, fit, 1e-12);
  });

  it("ascends the log-posterior with weights and per-item alpha and is stationary at the solution", () => {
    const items = GOLDEN_ITEMS.map((entry, i) => ({
      ...entry,
      alpha: i % 2 === 0 ? 0.5 : 3,
    }));
    const outcomes = GOLDEN_OUTCOMES.map((outcome, i) => ({
      ...outcome,
      weight: 0.25 + (i % 4),
    }));
    const seen: number[] = [];
    fitBradleyTerry(items, outcomes, {
      maxIterations: 200,
      onIteration: ({ logPosterior }) => seen.push(logPosterior),
    });
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]! - 1e-9);
    }

    const fit = fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES);
    const theta = new Map(
      [...fit.items].map(([id, entry]) => [id, entry.theta] as const),
    );
    const h = 1e-5;
    for (const [id, base] of theta) {
      const bump = (d: number) => {
        const probe = new Map(theta);
        probe.set(id, base + d);
        return logPosteriorAt(GOLDEN_ITEMS, GOLDEN_OUTCOMES, probe, 2);
      };
      expect(Math.abs((bump(h) - bump(-h)) / (2 * h))).toBeLessThan(1e-5);
    }
  });

  it("preserves translation invariance, uncompared seeds, symmetry, and finite undefeated items", () => {
    const c = 1.75;
    const base = fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES);
    const moved = fitBradleyTerry(
      GOLDEN_ITEMS.map((entry) => ({
        ...entry,
        seedTheta: entry.seedTheta + c,
      })),
      GOLDEN_OUTCOMES,
    );
    for (const [id, entry] of base.items) {
      expect(thetaOf(moved, id)).toBeCloseTo(entry.theta + c, 10);
    }

    const uncompared = fitBradleyTerry(
      [
        item("a", 0.4),
        item("b", -0.9),
        item("lonely", 1.3),
        item("loose", -2.2, 0.1),
      ],
      [beat("a", "b"), beat("a", "b")],
    );
    expect(thetaOf(uncompared, "lonely")).toBeCloseTo(1.3, 12);
    expect(thetaOf(uncompared, "loose")).toBeCloseTo(-2.2, 12);

    const symmetric = fitBradleyTerry(
      [item("a"), item("b")],
      [beat("a", "b"), beat("b", "a")],
    );
    expect(thetaOf(symmetric, "a")).toBeCloseTo(thetaOf(symmetric, "b"), 12);

    const drawn = fitBradleyTerry([item("a"), item("b")], [drew("a", "b")]);
    expect(thetaOf(drawn, "a")).toBeCloseTo(0, 12);
    expect(fitOf(drawn, "a").wins).toBe(0.5);

    const undefeated = fitBradleyTerry(
      [item("a"), item("b")],
      repeat("a", "b", 50),
    );
    expect(Number.isFinite(thetaOf(undefeated, "a"))).toBe(true);
    expect(thetaOf(undefeated, "a")).toBeGreaterThan(thetaOf(undefeated, "b"));

    expect(fitBradleyTerry([], [])).toEqual({
      converged: true,
      iterations: 0,
      items: new Map(),
    });
  });

  it("handles outcome weights and looser per-item priors", () => {
    const items = [item("a", 0.2), item("b"), item("c", -0.3)];
    const weighted = fitBradleyTerry(items, [
      beat("a", "b", 3),
      beat("c", "b", 2),
      drew("a", "c"),
    ]);
    const repeated = fitBradleyTerry(items, [
      ...repeat("a", "b", 3),
      ...repeat("c", "b", 2),
      drew("a", "c"),
    ]);
    expectSameFit(weighted, repeated, 1e-12);
    expect(fitOf(weighted, "a").comparisons).toBe(2);
    expect(fitOf(repeated, "a").comparisons).toBe(4);

    const outcomes = repeat("recipe-a", "recipe-b", 3);
    const tight = fitBradleyTerry(
      [item("recipe-a"), item("recipe-b")],
      outcomes,
      {
        alpha: 2,
      },
    );
    const loose = fitBradleyTerry(
      [item("recipe-a", 0, 0.5), item("recipe-b", 0, 0.5)],
      outcomes,
      { alpha: 2 },
    );
    expect(thetaOf(loose, "recipe-a")).toBeGreaterThan(
      thetaOf(tight, "recipe-a"),
    );
    expect(fitOf(loose, "recipe-a").se).toBeGreaterThan(
      fitOf(tight, "recipe-a").se,
    );
  });

  it("fails loudly on malformed input", () => {
    expect(() => fitBradleyTerry([item("a"), item("a")], [])).toThrow(
      /duplicate item id/,
    );
    expect(() => fitBradleyTerry([item("a")], [beat("a", "ghost")])).toThrow(
      /unknown item id: ghost/,
    );
    expect(() => fitBradleyTerry([item("a")], [beat("a", "a")])).toThrow(
      /with itself/,
    );
    expect(() => fitBradleyTerry([item("a")], [], { alpha: 0 })).toThrow(
      /alpha/,
    );
    expect(() => fitBradleyTerry([item("a", 0, -1)], [])).toThrow(/alpha/);
    expect(() =>
      fitBradleyTerry([item("a"), item("b")], [beat("a", "b", 0)]),
    ).toThrow(/weight/);
    expect(() =>
      fitBradleyTerry(
        [item("a"), item("b")],
        [beat("a", "b", Number.POSITIVE_INFINITY)],
      ),
    ).toThrow(/weight/);
  });
});

describe("comparison adapters, matchmaking, and scale", () => {
  it("drops orphans, rejects unknown winners, and computes win probability", () => {
    const { outcomes, orphans } = outcomesFromComparisons(
      [
        { a: "a", b: "b", winner: "b" },
        { a: "a", b: "gone-2", winner: "a" },
        { a: "gone-1", b: "b", winner: null },
      ],
      new Set(["a", "b"]),
    );
    expect(outcomes).toEqual([{ winnerId: "b", loserId: "a" }]);
    expect(orphans).toEqual(["gone-1", "gone-2"]);
    expect(() =>
      outcomesFromComparisons(
        [{ a: "a", b: "b", winner: "c" }],
        new Set(["a", "b", "c"]),
      ),
    ).toThrow(/neither/);
    expect(winProbability(0, 0)).toBe(0.5);
    expect(winProbability(1, 0)).toBeCloseTo(1 / (1 + Math.exp(-1)), 15);
  });

  it("selects under-compared near-equal pairs, falls through exhausted items, and reports stats", () => {
    const rankable = (
      id: string,
      theta: number,
      comparisons: number,
    ): RankableItem => ({
      id,
      theta,
      comparisons,
    });
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
    expect(selectNextMatch([])).toBeNull();
    expect(selectNextMatch([rankable("a", 0, 0)])).toBeNull();

    const pool = [
      rankable("new", 0.5, 0),
      rankable("far", 3, 5),
      rankable("close", 0.55, 5),
    ];
    expect(selectNextMatch(pool, { random: () => 0 })).toEqual([
      pool[0],
      pool[2],
    ]);

    const underCompared = [
      rankable("lead", 0, 0),
      rankable("busy-close", 0.05, 8),
      rankable("fresh-close", 0.2, 0),
    ];
    const underComparedPair = selectNextMatch(underCompared, {
      random: () => 0,
    });
    expect(new Set(underComparedPair?.map((item) => item.id))).toEqual(
      new Set(["lead", "fresh-close"]),
    );

    const exhausted = [
      rankable("a", 0, 0),
      rankable("b", 0.1, 2),
      rankable("c", 0.2, 3),
    ];
    const fallthrough = selectNextMatch(exhausted, {
      excludedPairs: new Set([pairKey("a", "b"), pairKey("a", "c")]),
      random: () => 0,
    });
    expect(fallthrough && pairKey(fallthrough[0].id, fallthrough[1].id)).toBe(
      pairKey("b", "c"),
    );

    expect(
      getComparisonStats([
        rankable("a", 0, 0),
        rankable("b", 0, 2),
        rankable("c", 0, 6),
      ]),
    ).toEqual({
      totalComparisons: 4,
      itemsWithComparisons: 2,
      averageComparisons: 2.7,
      coveragePercent: 67,
      stabilityPercent: 27,
    });
  });

  it("calibrates concert stars, clamps only at display, and applies recency boost", () => {
    expect(starsFromTheta(seedThetaFromRating(10))).toBeCloseTo(8.5, 12);
    expect(starsFromTheta(seedThetaFromRating(1))).toBeCloseTo(2.5, 12);
    expect(starsFromTheta(seedThetaFromRating())).toBe(5.5);
    expect(starsFromTheta(10)).toBeCloseTo(12.5, 12);
    expect(roundStars(12.5)).toBe(10);
    expect(roundStars(-3)).toBe(1);
    expect(roundStars(7.26)).toBe(7.3);

    const now = new Date("2026-06-01T00:00:00Z");
    const day = 86_400_000;
    expect(getRecencyBoost(now, now)).toBe(-0.5);
    expect(getRecencyBoost(new Date(now.getTime() - 274 * day), now)).toBe(0);
    expect(getRecencyBoost(new Date(now.getTime() - 2000 * day), now)).toBe(
      0.5,
    );
    expect(
      applyRecencyToStars(6, new Date(now.getTime() - 2000 * day), now),
    ).toBe(6.5);
  });
});

describe("insights (headToHead, splitSessions, rankMovement)", () => {
  it("deduplicates head-to-head by latest verdict and splits sessions on >6h gaps", () => {
    const records = headToHead([
      { a: "a", b: "b", winner: "a", timestamp: 1 },
      { a: "b", b: "a", winner: "b", timestamp: 5 },
      { a: "a", b: "b", winner: "b", timestamp: 3 },
      { a: "a", b: "c", winner: null, timestamp: 2 },
      { a: "c", b: "b", winner: "c", timestamp: 4 },
    ]);
    expect(records.get("a")).toEqual({ wins: 0, losses: 1, draws: 1 });
    expect(records.get("b")).toEqual({ wins: 1, losses: 1, draws: 0 });
    expect(records.get("c")).toEqual({ wins: 1, losses: 0, draws: 1 });

    const tie = headToHead([
      { a: "a", b: "b", winner: "a", timestamp: 7 },
      { a: "a", b: "b", winner: "b", timestamp: 7 },
    ]);
    expect(tie.get("b")).toEqual({ wins: 1, losses: 0, draws: 0 });

    const at = (timestamp: number): TimedComparison => ({
      a: "a",
      b: "b",
      winner: "a",
      timestamp,
    });
    expect(splitSessions([])).toEqual([]);
    const sessions = splitSessions([
      at(SESSION_GAP_MS * 3 + 2),
      at(0),
      at(SESSION_GAP_MS),
      at(SESSION_GAP_MS * 2 + 1),
    ]);
    expect(sessions.map((s) => s.map((e) => e.timestamp))).toEqual([
      [0, SESSION_GAP_MS],
      [SESSION_GAP_MS * 2 + 1],
      [SESSION_GAP_MS * 3 + 2],
    ]);
  });

  it("reports session movement and applies concert recency sort keys", () => {
    const items = [
      item("x", 0.3),
      item("y", 0),
      item("z", -0.3),
      item("hidden", 0),
    ];
    const day1 = 1_000_000;
    const day2 = day1 + 60_000 + SESSION_GAP_MS + 1;
    const firstSession: TimedComparison[] = [
      { a: "x", b: "y", winner: "x", timestamp: day1 },
      { a: "y", b: "z", winner: "y", timestamp: day1 + 60_000 },
    ];
    expect(
      rankMovement({
        comparisons: firstSession,
        fitItems: items,
        rankedIds: ["x", "y", "z"],
      }).size,
    ).toBe(0);

    const comparisons: TimedComparison[] = [
      ...firstSession,
      ...Array.from({ length: 4 }, (_, i) => ({
        a: "z",
        b: "x",
        winner: "z",
        timestamp: day2 + i,
      })),
      { a: "z", b: "orphan", winner: "z", timestamp: day2 + 10 },
    ];
    const movement = rankMovement({
      comparisons,
      fitItems: items,
      rankedIds: ["x", "y", "z"],
    });
    expect(movement.get("z")).toBe(2);
    expect(movement.get("x")).toBe(-2);
    expect(movement.has("y")).toBe(false);

    const now = new Date("2026-06-01T00:00:00Z");
    const dates = new Map([
      ["x", new Date("2026-05-30T00:00:00Z")],
      ["y", new Date("2020-01-01T00:00:00Z")],
      ["z", new Date("2026-05-31T00:00:00Z")],
    ]);
    const { outcomes } = outcomesFromComparisons(
      comparisons,
      new Set(items.map((e) => e.id)),
    );
    const fit = fitBradleyTerry(items, outcomes);
    const ranks = ranksFromFit(
      fit,
      ["x", "y", "z"],
      concertSortKey(dates, now),
    );
    expect(ranks.size).toBe(3);
    expect(() => concertSortKey(new Map(), now)("x", 0)).toThrow(
      /missing concert date/,
    );
  });
});

describe("fitConsensus", () => {
  const pairs = (
    winner: string,
    loser: string,
    times: number,
  ): RankingComparison[] =>
    Array.from({ length: times }, () => ({ a: winner, b: loser, winner }));
  const ids = (...list: string[]) => list.map((id) => ({ id }));

  it("weights members equally regardless of volume and restricts to shared pool", () => {
    const equalMass = fitConsensus({
      members: [
        {
          memberId: "heavy",
          items: ids("x", "y"),
          comparisons: pairs("x", "y", 100),
        },
        {
          memberId: "light",
          items: ids("x", "y"),
          comparisons: pairs("y", "x", 10),
        },
      ],
    });
    expect(equalMass.entries[0]!.theta).toBeCloseTo(
      equalMass.entries[1]!.theta,
      9,
    );
    expect(equalMass.members[0]!.weight).toBeCloseTo(0.55, 12);
    expect(equalMass.members[1]!.weight).toBeCloseTo(5.5, 12);

    const shared = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: ids("a", "b", "solo"),
          comparisons: [...pairs("a", "b", 2), ...pairs("solo", "a", 3)],
        },
        {
          memberId: "m2",
          items: ids("a", "b"),
          comparisons: pairs("b", "a", 2),
        },
        { memberId: "m3", items: ids("a"), comparisons: [] },
      ],
    });
    expect(shared.entries.map((e) => e.id).toSorted()).toEqual(["a", "b"]);
    expect(shared.members.find((m) => m.memberId === "m3")?.participating).toBe(
      false,
    );
  });

  it("flags sufficiency per minimum threshold, averages seeds, and rejects duplicate members", () => {
    const result = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: ids("a", "b", "c"),
          comparisons: [...pairs("a", "b", 2), ...pairs("a", "c", 1)],
        },
        {
          memberId: "m2",
          items: ids("a", "b", "c"),
          comparisons: [...pairs("b", "a", 1), ...pairs("c", "a", 2)],
        },
      ],
    });
    const byId = new Map(result.entries.map((e) => [e.id, e]));
    expect(byId.get("a")?.sufficient).toBe(true);
    expect(byId.get("b")?.sufficient).toBe(false);
    expect(byId.get("c")?.sufficient).toBe(false);

    const seeded = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: [{ id: "p", seedTheta: 1 }, { id: "q" }, { id: "r" }],
          comparisons: [{ a: "q", b: "r", winner: null }],
        },
        {
          memberId: "m2",
          items: [{ id: "p", seedTheta: 0 }, { id: "q" }, { id: "r" }],
          comparisons: [{ a: "r", b: "q", winner: null }],
        },
      ],
    });
    expect(seeded.entries.map((e) => [e.id, e.rank])).toEqual([
      ["p", 1],
      ["q", 2],
      ["r", 3],
    ]);
    expect(seeded.entries[0]?.theta).toBeCloseTo(0.5, 12);

    expect(() =>
      fitConsensus({
        members: [
          { memberId: "m1", items: [], comparisons: [] },
          { memberId: "m1", items: [], comparisons: [] },
        ],
      }),
    ).toThrow(/duplicate consensus member/);
  });
});
