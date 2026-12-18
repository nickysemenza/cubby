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

// All ids below are synthetic.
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
function at(values: readonly number[], index: number): number {
  const value = values[index];
  if (value === undefined) throw new Error(`no value at ${index}`);
  return value;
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
  // Barely compared: the seed carries most of the signal.
  item("set-hotel", 1.4),
  // Never compared: lands on its seed.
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

/**
 * Produced by the legacy concert solver on the fixture above with default
 * options (alpha = 2). Any drift here breaks concert display parity.
 */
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
    {
      theta: -0.9000000000000001,
      se: Math.SQRT2,
      wins: 0,
      comparisons: 0,
    },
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
  it("matches the legacy solver at weight 1 and alpha 2", () => {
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
  });

  it("is unchanged by explicit weight 1 and per-item alpha equal to the default", () => {
    const base = fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES);
    const explicit = fitBradleyTerry(
      GOLDEN_ITEMS.map((entry) => ({ ...entry, alpha: 2 })),
      GOLDEN_OUTCOMES.map((outcome) => ({ ...outcome, weight: 1 })),
    );
    expect(explicit.iterations).toBe(base.iterations);
    expectSameFit(explicit, base, 0);
  });

  it("ascends the log-posterior, to within floating-point noise", () => {
    const seen: number[] = [];
    fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES, {
      maxIterations: 200,
      onIteration: ({ logPosterior }) => seen.push(logPosterior),
    });
    expect(seen.length).toBe(200);
    for (let i = 1; i < seen.length; i++) {
      expect(at(seen, i)).toBeGreaterThanOrEqual(at(seen, i - 1) - 1e-9);
    }
  });

  it("ascends with weights and per-item alpha too", () => {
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
      expect(at(seen, i)).toBeGreaterThanOrEqual(at(seen, i - 1) - 1e-9);
    }
  });

  it("is stationary at the solution", () => {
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

  it("does not depend on the order of items or outcomes", () => {
    const a = fitBradleyTerry(GOLDEN_ITEMS, GOLDEN_OUTCOMES);
    const b = fitBradleyTerry(
      GOLDEN_ITEMS.toReversed(),
      GOLDEN_OUTCOMES.toReversed(),
    );
    expect(b.iterations).toBe(a.iterations);
    expectSameFit(b, a, 1e-12);
  });

  it("shifts by exactly c when every seed shifts by c", () => {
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
  });

  it.each([0.5, 2, 8])(
    "fits an uncompared item to its seed (alpha=%s)",
    (alpha) => {
      const items = [
        item("a", 0.4),
        item("b", -0.9),
        item("lonely", 1.3),
        item("loose", -2.2, 0.1),
      ];
      const fit = fitBradleyTerry(items, [beat("a", "b"), beat("a", "b")], {
        alpha,
      });
      expect(thetaOf(fit, "lonely")).toBeCloseTo(1.3, 12);
      expect(thetaOf(fit, "loose")).toBeCloseTo(-2.2, 12);
    },
  );

  it("resolves opposite verdicts on a pair to equal strength", () => {
    const fit = fitBradleyTerry(
      [item("a"), item("b")],
      [beat("a", "b"), beat("b", "a")],
    );
    expect(thetaOf(fit, "a")).toBeCloseTo(thetaOf(fit, "b"), 12);
    const drawn = fitBradleyTerry([item("a"), item("b")], [drew("a", "b")]);
    expect(thetaOf(drawn, "a")).toBeCloseTo(0, 12);
    expect(fitOf(drawn, "a").wins).toBe(0.5);
  });

  it("keeps undefeated items finite", () => {
    const fit = fitBradleyTerry([item("a"), item("b")], repeat("a", "b", 50));
    expect(Number.isFinite(thetaOf(fit, "a"))).toBe(true);
    expect(thetaOf(fit, "a")).toBeGreaterThan(thetaOf(fit, "b"));
  });

  it("treats weight w like w repeated outcomes, except for the raw count", () => {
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
    expect(fitOf(weighted, "a").wins).toBe(fitOf(repeated, "a").wins);
    expect(fitOf(weighted, "a").comparisons).toBe(2);
    expect(fitOf(repeated, "a").comparisons).toBe(4);
  });

  it("lets a looser per-item prior follow the evidence further", () => {
    const outcomes = repeat("recipe-a", "recipe-b", 3);
    const tight = fitBradleyTerry(
      [item("recipe-a"), item("recipe-b")],
      outcomes,
      { alpha: 2 },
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

  it("converges trivially with no items", () => {
    const fit = fitBradleyTerry([], []);
    expect(fit).toEqual({ converged: true, iterations: 0, items: new Map() });
  });
});

describe("comparison adapters", () => {
  it("drops orphaned comparisons and reports their ids", () => {
    const comparisons: RankingComparison[] = [
      { a: "a", b: "b", winner: "b" },
      { a: "a", b: "gone-2", winner: "a" },
      { a: "gone-1", b: "b", winner: null },
    ];
    const { outcomes, orphans } = outcomesFromComparisons(
      comparisons,
      new Set(["a", "b"]),
    );
    expect(outcomes).toEqual([{ winnerId: "b", loserId: "a" }]);
    expect(orphans).toEqual(["gone-1", "gone-2"]);
  });

  it("rejects a winner outside the pair", () => {
    expect(() =>
      outcomesFromComparisons(
        [{ a: "a", b: "b", winner: "c" }],
        new Set(["a", "b", "c"]),
      ),
    ).toThrow(/neither/);
  });

  it("computes win probability from strengths", () => {
    expect(winProbability(0, 0)).toBe(0.5);
    expect(winProbability(1, 0)).toBeCloseTo(1 / (1 + Math.exp(-1)), 15);
  });
});

describe("matchmaking", () => {
  const rankable = (
    id: string,
    theta: number,
    comparisons: number,
  ): RankableItem => ({
    id,
    theta,
    comparisons,
  });

  it("keys unordered pairs symmetrically", () => {
    expect(pairKey("b", "a")).toBe("a|b");
    expect(pairKey("a", "b")).toBe("a|b");
  });

  it("returns null when no match is possible", () => {
    expect(selectNextMatch([rankable("a", 0, 0)])).toBeNull();
    const pair = [rankable("a", 0, 0), rankable("b", 0, 0)];
    expect(
      selectNextMatch(pair, { excludedPairs: new Set([pairKey("a", "b")]) }),
    ).toBeNull();
    expect(
      selectNextMatch(pair, { focusIds: new Set(["missing"]) }),
    ).toBeNull();
  });

  it("leads with the least-compared item and pairs it with a near-equal", () => {
    const items = [
      rankable("veteran", 0, 30),
      rankable("fresh", 1, 0),
      rankable("near", 1.1, 20),
      rankable("far", -4, 20),
    ];
    const match = selectNextMatch(items, { random: () => 0 });
    expect(match?.map((entry) => entry.id)).toEqual(["fresh", "near"]);
  });

  it("favours an under-compared opponent over a slightly closer one", () => {
    const items = [
      rankable("anchor", 0, 0),
      rankable("close", 0.1, 20),
      rankable("sparse", 1, 2),
    ];
    const match = selectNextMatch(items, {
      random: () => 0,
      focusIds: new Set(["anchor"]),
    });
    expect(match?.[1].id).toBe("sparse");
  });

  it("falls through to the next candidate when the first has no fresh opponent", () => {
    const items = [
      rankable("a", 0, 0),
      rankable("b", 0, 5),
      rankable("c", 0, 5),
    ];
    const excludedPairs = new Set([pairKey("a", "b"), pairKey("a", "c")]);
    const match = selectNextMatch(items, {
      excludedPairs,
      random: () => 0,
    });
    expect(match?.map((entry) => entry.id).toSorted()).toEqual(["b", "c"]);
  });

  it("summarizes coverage", () => {
    expect(getComparisonStats([])).toEqual({
      totalComparisons: 0,
      itemsWithComparisons: 0,
      coveragePercent: 0,
      averageComparisons: 0,
      stabilityPercent: 0,
    });
    expect(
      getComparisonStats([
        rankable("a", 0, 4),
        rankable("b", 0, 3),
        rankable("c", 0, 1),
        rankable("d", 0, 0),
      ]),
    ).toEqual({
      totalComparisons: 4,
      itemsWithComparisons: 3,
      coveragePercent: 75,
      averageComparisons: 2,
      stabilityPercent: 20,
    });
  });
});

describe("concert scale", () => {
  it("maps gut ratings onto the legacy star scale when uncompared", () => {
    expect(starsFromTheta(seedThetaFromRating(10))).toBeCloseTo(8.5, 12);
    expect(starsFromTheta(seedThetaFromRating(1))).toBeCloseTo(2.5, 12);
    expect(starsFromTheta(seedThetaFromRating())).toBe(5.5);
  });

  it("clamps and rounds only at display", () => {
    expect(starsFromTheta(10)).toBeCloseTo(12.5, 12);
    expect(roundStars(12.5)).toBe(10);
    expect(roundStars(-3)).toBe(1);
    expect(roundStars(7.26)).toBe(7.3);
  });

  it("boosts older concerts against an explicit clock", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const day = 86_400_000;
    expect(getRecencyBoost(now, now)).toBe(-0.5);
    expect(getRecencyBoost(new Date(now.getTime() - 274 * day), now)).toBe(0);
    expect(getRecencyBoost(new Date(now.getTime() - 2000 * day), now)).toBe(
      0.5,
    );
    expect(getRecencyBoost(new Date(now.getTime() + 30 * day), now)).toBe(-0.5);
    expect(
      applyRecencyToStars(6, new Date(now.getTime() - 2000 * day), now),
    ).toBe(6.5);
  });
});

describe("headToHead", () => {
  it("counts each opponent once using the latest verdict", () => {
    const comparisons: TimedComparison[] = [
      { a: "a", b: "b", winner: "a", timestamp: 1 },
      { a: "b", b: "a", winner: "b", timestamp: 5 },
      { a: "a", b: "b", winner: "b", timestamp: 3 },
      { a: "a", b: "c", winner: null, timestamp: 2 },
      { a: "c", b: "b", winner: "c", timestamp: 4 },
    ];
    const records = headToHead(comparisons);
    expect(records.get("a")).toEqual({ wins: 0, losses: 1, draws: 1 });
    expect(records.get("b")).toEqual({ wins: 1, losses: 1, draws: 0 });
    expect(records.get("c")).toEqual({ wins: 1, losses: 0, draws: 1 });
  });

  it("lets the later entry win a timestamp tie", () => {
    const records = headToHead([
      { a: "a", b: "b", winner: "a", timestamp: 7 },
      { a: "a", b: "b", winner: "b", timestamp: 7 },
    ]);
    expect(records.get("b")).toEqual({ wins: 1, losses: 0, draws: 0 });
  });
});

describe("splitSessions", () => {
  it("starts a new session only after strictly more than six hours", () => {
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
    expect(
      sessions.map((session) => session.map((entry) => entry.timestamp)),
    ).toEqual([
      [0, SESSION_GAP_MS],
      [SESSION_GAP_MS * 2 + 1],
      [SESSION_GAP_MS * 3 + 2],
    ]);
  });
});

describe("rankMovement", () => {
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
  const upset: TimedComparison[] = [
    ...repeatTimed("z", "x", 4, day2),
    { a: "z", b: "orphan", winner: "z", timestamp: day2 + 10 },
  ];

  function repeatTimed(
    winner: string,
    loser: string,
    times: number,
    start: number,
  ): TimedComparison[] {
    return Array.from({ length: times }, (_, i) => ({
      a: winner,
      b: loser,
      winner,
      timestamp: start + i,
    }));
  }

  it("is empty with a single session", () => {
    const movement = rankMovement({
      comparisons: firstSession,
      fitItems: items,
      rankedIds: ["x", "y", "z"],
    });
    expect(movement.size).toBe(0);
  });

  it("reports places gained and lost in the latest session", () => {
    const comparisons = [...firstSession, ...upset];
    const movement = rankMovement({
      comparisons,
      fitItems: items,
      rankedIds: ["x", "y", "z"],
    });
    expect(movement.get("z")).toBe(2);
    expect(movement.get("x")).toBe(-2);
    // y holds second place, so it is absent rather than 0.
    expect(movement.has("y")).toBe(false);
  });

  it("gives the same answer when handed the full fit", () => {
    const comparisons = [...firstSession, ...upset];
    const { outcomes } = outcomesFromComparisons(
      comparisons,
      new Set(items.map((entry) => entry.id)),
    );
    const afterFit = fitBradleyTerry(items, outcomes);
    const options = {
      comparisons,
      fitItems: items,
      rankedIds: ["x", "y", "z"],
    };
    expect(rankMovement({ ...options, afterFit })).toEqual(
      rankMovement(options),
    );
  });

  it("applies one concert sort key, with its clock, to both fits", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const dates = new Map([
      ["x", new Date("2026-05-30T00:00:00Z")],
      ["y", new Date("2020-01-01T00:00:00Z")],
      ["z", new Date("2026-05-31T00:00:00Z")],
    ]);
    const sortKey = concertSortKey(dates, now);
    const comparisons = [...firstSession, ...upset];
    const { outcomes } = outcomesFromComparisons(
      comparisons,
      new Set(items.map((entry) => entry.id)),
    );
    const fit = fitBradleyTerry(items, outcomes);
    const expected = ["x", "y", "z"]
      .map((id) => ({
        id,
        key: applyRecencyToStars(
          starsFromTheta(thetaOf(fit, id)),
          dates.get(id) ?? now,
          now,
        ),
      }))
      .toSorted((a, b) => b.key - a.key || a.id.localeCompare(b.id))
      .map((entry) => entry.id);
    const ranks = ranksFromFit(fit, ["x", "y", "z"], sortKey);
    expect(
      [...ranks].toSorted((a, b) => a[1] - b[1]).map(([id]) => id),
    ).toEqual(expected);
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

  it("gives every member equal mass regardless of volume", () => {
    const result = fitConsensus({
      members: [
        {
          memberId: "member-heavy",
          items: ids("dish-x", "dish-y"),
          comparisons: pairs("dish-x", "dish-y", 100),
        },
        {
          memberId: "member-light",
          items: ids("dish-x", "dish-y"),
          comparisons: pairs("dish-y", "dish-x", 10),
        },
      ],
    });
    const [top, second] = result.entries;
    const [heavy, light] = result.members;
    if (!top || !second || !heavy || !light) throw new Error("missing result");
    expect(top.theta).toBeCloseTo(second.theta, 9);
    expect(heavy.weight).toBeCloseTo(0.55, 12);
    expect(light.weight).toBeCloseTo(5.5, 12);
    expect(heavy.comparisons * heavy.weight).toBeCloseTo(
      light.comparisons * light.weight,
      9,
    );

    const unweighted = fitBradleyTerry(
      [item("dish-x"), item("dish-y")],
      [...repeat("dish-x", "dish-y", 100), ...repeat("dish-y", "dish-x", 10)],
      { alpha: 1 },
    );
    expect(thetaOf(unweighted, "dish-x")).toBeGreaterThan(
      thetaOf(unweighted, "dish-y") + 1,
    );
  });

  it("matches a hand-weighted fit", () => {
    const heavy = [...pairs("a", "b", 6), ...pairs("b", "c", 2)];
    const light = [...pairs("c", "a", 1), { a: "a", b: "b", winner: null }];
    const result = fitConsensus({
      members: [
        { memberId: "m1", items: ids("a", "b", "c"), comparisons: heavy },
        { memberId: "m2", items: ids("a", "b", "c"), comparisons: light },
      ],
      alpha: 1.5,
    });
    // meanN = (8 + 2) / 2 = 5, so m1 weighs 5/8 and m2 weighs 5/2.
    const expected = fitBradleyTerry(
      [item("a"), item("b"), item("c")],
      [
        beat("a", "b", 6 * 0.625),
        beat("b", "c", 2 * 0.625),
        beat("c", "a", 2.5),
        { winnerId: "a", loserId: "b", draw: true, weight: 2.5 },
      ],
      { alpha: 1.5 },
    );
    for (const entry of result.entries) {
      expect(entry.theta).toBeCloseTo(thetaOf(expected, entry.id), 9);
    }
  });

  it("restricts the pool to items every participant can rank", () => {
    const result = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: ids("a", "b", "solo"),
          comparisons: [
            ...pairs("a", "b", 2),
            ...pairs("solo", "a", 3),
            ...pairs("a", "outside", 1),
          ],
        },
        {
          memberId: "m2",
          items: ids("a", "b"),
          comparisons: pairs("b", "a", 2),
        },
        // No comparisons: not a participant, so does not shrink the pool.
        { memberId: "m3", items: ids("a"), comparisons: [] },
      ],
    });
    expect(result.entries.map((entry) => entry.id).toSorted()).toEqual([
      "a",
      "b",
    ]);
    expect(result.members).toEqual([
      {
        memberId: "m1",
        participating: true,
        comparisons: 2,
        droppedComparisons: 4,
        weight: 1,
      },
      {
        memberId: "m2",
        participating: true,
        comparisons: 2,
        droppedComparisons: 0,
        weight: 1,
      },
      {
        memberId: "m3",
        participating: false,
        comparisons: 0,
        droppedComparisons: 0,
        weight: 0,
      },
    ]);
    expect(result.entries[0]?.memberComparisons).toEqual({ m1: 2, m2: 2 });
  });

  it("flags entries as sufficient only when every participant met the minimum", () => {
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
    const byId = new Map(result.entries.map((entry) => [entry.id, entry]));
    expect(byId.get("a")?.sufficient).toBe(true);
    expect(byId.get("b")?.sufficient).toBe(false);
    expect(byId.get("c")?.sufficient).toBe(false);
    expect(byId.get("b")?.memberComparisons).toEqual({ m1: 2, m2: 1 });

    const lenient = fitConsensus({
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
      minComparisonsPerMember: 1,
    });
    expect(lenient.entries.every((entry) => entry.sufficient)).toBe(true);
  });

  it("marks everything insufficient when a participant has nothing in the pool", () => {
    const result = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: ids("a", "b", "c"),
          comparisons: pairs("a", "b", 3),
        },
        {
          memberId: "m2",
          items: ids("a", "c", "d"),
          comparisons: pairs("c", "d", 3),
        },
      ],
    });
    expect(result.entries.map((entry) => entry.id)).toEqual(["a", "c"]);
    expect(result.entries.every((entry) => !entry.sufficient)).toBe(true);
    expect(result.members.map((member) => member.weight)).toEqual([0, 0]);
  });

  it("ranks by theta, breaks ties by id, and averages member seeds", () => {
    const result = fitConsensus({
      members: [
        {
          memberId: "m1",
          items: [{ id: "p", seedTheta: 1 }, { id: "q" }, { id: "r" }],
          comparisons: [],
        },
        {
          memberId: "m2",
          items: [{ id: "p", seedTheta: 0 }, { id: "q" }, { id: "r" }],
          comparisons: [],
        },
      ],
    });
    // No comparisons means no participants and no pool.
    expect(result.entries).toEqual([]);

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
    expect(seeded.entries.map((entry) => [entry.id, entry.rank])).toEqual([
      ["p", 1],
      ["q", 2],
      ["r", 3],
    ]);
    expect(seeded.entries[0]?.theta).toBeCloseTo(0.5, 12);
  });

  it("rejects duplicate members", () => {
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
