import { describe, expect, it } from "vite-plus/test";

import { pickFungibleTransferLeg } from "./match-transfer-pair";

type Leg = { id: string; date: string };

const leg = (id: string, date: string): Leg => ({ id, date });
const options = (legs: readonly Leg[]) =>
  legs.map((entry) => ({ leg: entry, date: entry.date }));

/**
 * Pairs a stream of anchors the way `matchTransferPair` does as each arrives:
 * every anchor takes its pick among the legs no earlier anchor took, and
 * nothing is left for a member to decide.
 */
function pairInArrivalOrder(
  anchors: readonly Leg[],
  legs: readonly Leg[],
  windowDays: number,
) {
  const open = new Map(legs.map((entry) => [entry.id, entry]));
  return anchors.map((anchor) => {
    const inWindow = [...open.values()].filter(
      (entry) =>
        Math.abs(Date.parse(entry.date) - Date.parse(anchor.date)) <=
        windowDays * 86_400_000,
    );
    const picked = pickFungibleTransferLeg(anchor.date, options(inWindow));
    if (picked) open.delete(picked.id);
    return { anchorId: anchor.id, legId: picked?.id ?? null };
  });
}

describe("pickFungibleTransferLeg", () => {
  it("pairs with the closest-dated leg", () => {
    expect(
      pickFungibleTransferLeg(
        "2026-03-10",
        options([
          leg("leg-c", "2026-03-14"),
          leg("leg-a", "2026-03-11"),
          leg("leg-b", "2026-03-07"),
        ]),
      )?.id,
    ).toBe("leg-a");
  });

  it("breaks a distance tie by the earlier date, then the lower id", () => {
    expect(
      pickFungibleTransferLeg(
        "2026-03-10",
        options([leg("leg-a", "2026-03-11"), leg("leg-b", "2026-03-09")]),
      )?.id,
    ).toBe("leg-b");
    expect(
      pickFungibleTransferLeg(
        "2026-03-10",
        options([leg("leg-z", "2026-03-10"), leg("leg-m", "2026-03-10")]),
      )?.id,
    ).toBe("leg-m");
  });

  it("picks the same leg whatever order the candidates arrive in", () => {
    const legs = [
      leg("leg-3", "2026-03-12"),
      leg("leg-1", "2026-03-08"),
      leg("leg-2", "2026-03-12"),
    ];
    const forward = pickFungibleTransferLeg("2026-03-10", options(legs));
    const reversed = pickFungibleTransferLeg(
      "2026-03-10",
      options([...legs].reverse()),
    );
    expect(forward?.id).toBe("leg-1");
    expect(reversed?.id).toBe("leg-1");
  });

  it("returns nothing without a candidate", () => {
    expect(pickFungibleTransferLeg("2026-03-10", [])).toBeUndefined();
  });

  it("pairs every leg of a multi-leg same-amount transfer run, closest first", () => {
    // Three $500 savings sweeps out of checking and three arrivals in savings.
    const outflows = [
      leg("out-1", "2026-03-01"),
      leg("out-2", "2026-03-08"),
      leg("out-3", "2026-03-15"),
    ];
    const inflows = [
      leg("in-3", "2026-03-16"),
      leg("in-1", "2026-03-02"),
      leg("in-2", "2026-03-09"),
    ];
    const pairs = pairInArrivalOrder(outflows, inflows, 5);
    expect(pairs).toEqual([
      { anchorId: "out-1", legId: "in-1" },
      { anchorId: "out-2", legId: "in-2" },
      { anchorId: "out-3", legId: "in-3" },
    ]);
    // Every anchor paired: no transfer-pair question is left open.
    expect(pairs.filter((pair) => pair.legId === null)).toEqual([]);
  });
});
