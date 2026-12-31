import { describe, expect, it } from "vite-plus/test";

import {
  canonicalTransferMatching,
  transferEdgesConnectedTo,
  type TransferEdge,
} from "./canonical-transfer-matching";

const WINDOW_DAYS = 5;

type Leg = { id: string; day: number };

const legs = (prefix: string, days: readonly number[]): Leg[] =>
  days.map((day, index) => ({ id: `${prefix}${index + 1}`, day }));

function edgesBetween(
  outflows: readonly Leg[],
  inflows: readonly Leg[],
  blocked: ReadonlySet<string> = new Set(),
): TransferEdge[] {
  return outflows.flatMap((outflow) =>
    inflows.flatMap((inflow) => {
      const dayGap = Math.abs(outflow.day - inflow.day);
      return dayGap > WINDOW_DAYS || blocked.has(`${outflow.id}-${inflow.id}`)
        ? []
        : [{ outflowId: outflow.id, inflowId: inflow.id, dayGap }];
    }),
  );
}

const pairNames = (matching: readonly TransferEdge[]) =>
  matching.map((edge) => `${edge.outflowId}-${edge.inflowId}`).sort();

/** Links one anchor at a time, as `matchTransferPair` does. */
function pairInOrder(edges: readonly TransferEdge[], order: readonly string[]) {
  let open = [...edges];
  const linked: TransferEdge[] = [];
  for (const anchorId of order) {
    const pair = canonicalTransferMatching(
      transferEdgesConnectedTo(open, anchorId),
    ).find((edge) => edge.outflowId === anchorId || edge.inflowId === anchorId);
    if (!pair) continue;
    linked.push(pair);
    open = open.filter(
      (edge) =>
        edge.outflowId !== pair.outflowId && edge.inflowId !== pair.inflowId,
    );
  }
  return pairNames(linked);
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, other) => other !== index)).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

function allMatchings(edges: readonly TransferEdge[]): TransferEdge[][] {
  const [first, ...rest] = edges;
  if (!first) return [[]];
  const compatible = rest.filter(
    (edge) =>
      edge.outflowId !== first.outflowId && edge.inflowId !== first.inflowId,
  );
  return [
    ...allMatchings(rest),
    ...allMatchings(compatible).map((matching) => [first, ...matching]),
  ];
}

const totalGap = (matching: readonly TransferEdge[]) =>
  matching.reduce((sum, edge) => sum + edge.dayGap, 0);

/** The documented preference, stated independently of the cost encoding. */
function bruteForceCanonical(edges: readonly TransferEdge[]) {
  return allMatchings(edges)
    .map((matching) => ({
      size: matching.length,
      gap: totalGap(matching),
      names: pairNames(matching),
    }))
    .sort(
      (left, right) =>
        right.size - left.size ||
        left.gap - right.gap ||
        (left.names.join() < right.names.join() ? -1 : 1),
    )[0]!.names;
}

/** Deterministic generator (mulberry32) with a fixed seed. */
function seededInt(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

describe("canonicalTransferMatching", () => {
  it("returns nothing without an eligible edge", () => {
    expect(canonicalTransferMatching([])).toEqual([]);
  });

  it("pairs every leg where the closest pick would strand two", () => {
    const edges = edgesBetween(legs("o", [1, 2]), legs("i", [1, 7]));
    expect(pairNames(canonicalTransferMatching(edges))).toEqual([
      "o1-i1",
      "o2-i2",
    ]);
    expect(pairInOrder(edges, ["o2", "o1", "i1", "i2"])).toEqual([
      "o1-i1",
      "o2-i2",
    ]);
  });

  it("prefers the smaller total gap, then the lower ids", () => {
    expect(
      pairNames(
        canonicalTransferMatching(
          edgesBetween(legs("o", [1, 2]), legs("i", [2])),
        ),
      ),
    ).toEqual(["o2-i1"]);
    const tied = edgesBetween(legs("o", [1, 1]), legs("i", [1, 1]));
    for (const edges of [tied, [...tied].reverse()]) {
      expect(pairNames(canonicalTransferMatching(edges))).toEqual([
        "o1-i1",
        "o2-i2",
      ]);
    }
  });

  it("routes around a pair that same-account or distinct legs rule out", () => {
    // By date alone this is o1-i1 and o2-i2, both a zero gap.
    const edges = edgesBetween(
      legs("o", [1, 3]),
      legs("i", [1, 3]),
      new Set(["o1-i1"]),
    );
    expect(pairNames(canonicalTransferMatching(edges))).toEqual([
      "o1-i2",
      "o2-i1",
    ]);
  });

  it("pairs every 2x2 layout over nine days the same way in any order", () => {
    const orders = permutations(["o1", "o2", "i1", "i2"]);
    const days = Array.from({ length: 9 }, (_, day) => day);
    const failures: string[] = [];
    for (const o1 of days)
      for (const o2 of days)
        for (const i1 of days)
          for (const i2 of days) {
            const edges = edgesBetween(
              legs("o", [o1, o2]),
              legs("i", [i1, i2]),
            );
            const expected = bruteForceCanonical(edges).join();
            for (const order of orders)
              if (pairInOrder(edges, order).join() !== expected)
                failures.push(`${[o1, o2, i1, i2].join()} via ${order.join()}`);
          }
    expect(failures).toEqual([]);
  });

  it("matches brute force in any order on seeded groups with blocked pairs", () => {
    const nextInt = seededInt(20_300_101);
    for (let round = 0; round < 300; round += 1) {
      const randomLegs = (prefix: string) =>
        legs(
          prefix,
          Array.from({ length: 1 + nextInt(4) }, () => nextInt(12)),
        );
      const edges = edgesBetween(randomLegs("o"), randomLegs("i")).filter(
        () => nextInt(4) > 0,
      );
      const order = ["o1", "o2", "o3", "o4", "i1", "i2", "i3", "i4"]
        .map((id) => ({ id, rank: nextInt(1_000_000) }))
        .sort((left, right) => left.rank - right.rank)
        .map(({ id }) => id);
      const expected = bruteForceCanonical(edges);
      expect(pairNames(canonicalTransferMatching(edges))).toEqual(expected);
      expect(pairInOrder(edges, order)).toEqual(expected);
    }
  });

  it("finishes a dense 30x30 group quickly", () => {
    const nextInt = seededInt(7);
    const thirty = (prefix: string) =>
      legs(
        prefix,
        Array.from({ length: 30 }, () => nextInt(WINDOW_DAYS + 1)),
      );
    const edges = edgesBetween(thirty("o"), thirty("i"));
    expect(edges).toHaveLength(900);
    const startedAt = performance.now();
    expect(canonicalTransferMatching(edges)).toHaveLength(30);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});
