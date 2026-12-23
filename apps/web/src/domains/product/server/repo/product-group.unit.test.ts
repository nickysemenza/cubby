import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { comparableUnitPrices, verifiedFacts } from "./product-group-facts";
import {
  candidateSets,
  cleanSplit,
  keysForSplit,
  MAX_CANDIDATES,
  nameWords,
  placeOne,
  settleSet,
  type GroupCorrections,
} from "./product-group-plan";

const id = (n: number): ProductId =>
  parseEntityId(
    "product",
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );
const [a, b, c, d] = [id(1), id(2), id(3), id(4)];

const corrections = (
  input: {
    none?: ProductId[];
    assigned?: [ProductId, ProductId][];
    vetoed?: [ProductId, ProductId][];
  } = {},
): GroupCorrections => ({
  none: new Set(input.none),
  assigned: new Map(input.assigned),
  vetoed: new Map(
    (input.vetoed ?? []).map(([subject, other]) => [subject, new Set([other])]),
  ),
});

describe("product group facts", () => {
  const plain = { size: null, color: null };

  it("keeps only words the Product states", () => {
    expect(
      verifiedFacts(
        { ...plain, name: "Quillmoor Oat Bites, Shredded Fig, 16 oz" },
        { amount: "16 oz", flavor: "Fig", color: "red", count: "6" },
      ),
    ).toEqual({
      amount: { value: "16 oz", from: "name" },
      flavor: { value: "Fig", from: "name" },
    });
  });

  it("reads own columns before the model", () => {
    expect(
      verifiedFacts(
        { name: "Quillmoor Lamp Oil, Blue", size: "32 oz", color: "Amber" },
        { amount: "16 oz", color: "Blue" },
      ),
    ).toEqual({
      amount: { value: "32 oz", from: "size" },
      color: { value: "Amber", from: "color" },
    });
  });

  it("prices units only on a basis at least two members state", () => {
    const amount = (value: string) => ({
      amount: { value, from: "name" as const },
    });
    const prices = comparableUnitPrices([
      { id: "a", facts: amount("16 oz"), price: 8 },
      { id: "b", facts: amount("2 lb"), price: 12 },
      {
        id: "c",
        facts: { count: { value: "6 pack", from: "name" } },
        price: 9,
      },
    ]);
    expect(prices.get("a")).toMatchObject({ price: 0.5, unit: "oz" });
    expect(prices.get("b")?.price).toBeCloseTo(0.375, 5);
    expect(prices.has("c")).toBe(false);
    expect(
      comparableUnitPrices([
        { id: "a", facts: amount("16 oz"), price: 8 },
        { id: "b", facts: amount("1 l"), price: null },
      ]).size,
    ).toBe(0);
  });
});

describe("product group plan", () => {
  it("drops a Product the model put in two groups", () => {
    expect(
      cleanSplit(
        [
          [1, 2, 3],
          [3, 4, 9],
        ],
        [a, b, c, d],
      ),
    ).toEqual([[a, b]]);
  });

  it("never groups a vetoed pair; the one the veto was made on leaves", () => {
    expect(
      settleSet([a, b, c], [[a, b, c]], corrections({ vetoed: [[a, c]] })),
    ).toEqual([[b, c]]);
  });

  it("moves a held pair into the group the correction pointed at", () => {
    expect(
      settleSet(
        [a, b, c, d],
        [
          [a, b],
          [c, d],
        ],
        corrections({ assigned: [[a, c]] }),
      ),
    ).toEqual([[a, c, d]]);
  });

  it("keeps an unchanged group's key and never reuses a live one", () => {
    const current = new Map([
      [a, a],
      [b, a],
      [c, a],
    ]);
    const keys = keysForSplit(
      [
        [a, d],
        [b, c],
      ],
      current,
      corrections(),
    );
    expect(keys.get(b)).toBe(a);
    expect(keys.get(c)).toBe(a);
    expect(keys.get(a)).toBe(d);
    expect(keys.get(d)).toBe(d);
  });

  it("will not join a group through one member while another is vetoed", () => {
    const current = new Map([
      [b, b],
      [c, b],
    ]);
    const candidates = new Set([a, b]);
    expect(placeOne(a, [a, b], candidates, current, corrections())).toEqual({
      key: b,
    });
    expect(
      placeOne(
        a,
        [a, b],
        candidates,
        current,
        corrections({ vetoed: [[c, a]] }),
      ),
    ).toBeNull();
  });

  it("splits a large brand into bounded sets", () => {
    const items = Array.from({ length: 60 }, (_, index) => ({
      id: id(index + 1),
      words: nameWords(
        `Quillmoor Workshop Bracket style${String.fromCharCode(97 + (index % 20))}`,
        "Quillmoor",
      ),
    }));
    const sets = candidateSets(items, () => false);
    expect(sets.every((set) => set.length <= MAX_CANDIDATES)).toBe(true);
    expect(sets.flat()).toHaveLength(60);
  });
});
