import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  comparableUnitPrices,
  parseSortableNumber,
  readProductGroupFacts,
  sharedMeasures,
  sortProductGroupMembers,
  verifiedFacts,
} from "./product-group-facts";
import {
  candidateSets,
  cleanSplit,
  correctionsInForce,
  joinColorTwins,
  keysForSplit,
  MAX_CANDIDATES,
  nameWords,
  placeOne,
  settleAround,
  settleSet,
  splitKits,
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

  it("uses stated size and amount when specs cannot be verified", () => {
    expect(
      readProductGroupFacts(
        { ...plain, name: "Cord 2 mm, 1 lb", facts: {} },
        { Dimensions: "3 mm", Size: "4 mm", "Net weight": "2 lb" },
      ),
    ).toEqual({
      size: { value: "2 mm", from: "name" },
      amount: { value: "1 lb", from: "name" },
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

  it("shares a measure with every member that states it, and no other words", () => {
    const share = (...members: [string, object][]) =>
      sharedMeasures(
        members.map(([name, stated]) => {
          const product = { ...plain, name };
          return { product, facts: verifiedFacts(product, stated) };
        }),
      );
    const filled = share(
      ["Quillmoor Cord 1.75mm, Fig", { size: "1.75mm", flavor: "Fig" }],
      ["Quillmoor Cord 1.75mm, Fig & Honey", {}],
      ["Quillmoor Cord 2.85mm, Plum", {}],
    );
    expect(filled[1]).toEqual({ size: { value: "1.75mm", from: "name" } });
    expect(filled[2]).toEqual({});
    expect(
      share(
        ["Quillmoor Rub, 5 Spice", { flavor: "5 Spice" }],
        ["Quillmoor Rub, 5 Spice & Ginger", {}],
      )[1],
    ).toEqual({});
    expect(
      share(
        ["Quillmoor Cord, 1 kg, Slate", { amount: "1 kg" }],
        ["Quillmoor Cord, 1 kg, Bone", { size: "1 kg" }],
        ["Quillmoor Cord, 1 kg, Plum", {}],
      )[2],
    ).toEqual({ amount: { value: "1 kg", from: "name" } });
  });

  const priced = (
    member: string,
    price: number | null,
    stated: { amount?: string; count?: string },
    name = `Quillmoor Lamp Oil, ${stated.amount ?? stated.count}`,
  ) => {
    const product = { ...plain, name };
    return {
      ...product,
      id: member,
      price,
      facts: verifiedFacts(product, stated),
    };
  };

  it("prices units only on a basis at least two members state", () => {
    const prices = comparableUnitPrices([
      priced("a", 8, { amount: "16 oz" }),
      priced("b", 12, { amount: "2 lb" }),
      priced("c", 9, { count: "6 pack" }),
    ]);
    expect(prices.get("a")).toMatchObject({ price: 0.5, unit: "oz" });
    expect(prices.get("b")?.price).toBeCloseTo(0.375, 5);
    expect(prices.has("c")).toBe(false);
    expect(
      comparableUnitPrices([
        priced("a", 8, { amount: "16 oz" }),
        priced("b", null, { amount: "1 l" }),
      ]).size,
    ).toBe(0);
  });

  it("prefers weight in a mass and volume tie regardless of member order", () => {
    const members = [
      priced("volume", 6, { amount: "1 L" }),
      priced("ambiguous", 4, { amount: "8 oz" }),
      priced("mass", 8, { amount: "1 lb" }),
    ];
    const prices = comparableUnitPrices(members);
    expect(prices.get("ambiguous")).toMatchObject({ unit: "oz" });
    expect(prices.get("mass")).toMatchObject({ unit: "oz" });
    expect(prices.has("volume")).toBe(false);
    expect(comparableUnitPrices([...members].reverse())).toEqual(prices);
  });

  it("converts a length with a Unicode fraction slash to millimeters", () => {
    expect(parseSortableNumber("1⁄2 in", "length")).toBe(12.7);
  });

  it("reads a fraction, and never a nutrition claim, as the amount", () => {
    const prices = comparableUnitPrices([
      priced("a", 2, { amount: "1/2 oz" }),
      priced(
        "b",
        4,
        { amount: "2 oz" },
        "Quillmoor Oat Bar, 11g protein, 2 oz",
      ),
      priced("c", 3, { amount: "11g" }, "Quillmoor Oat Bar, 11g protein"),
    ]);
    expect(prices.get("a")?.price).toBeCloseTo(4, 5);
    expect(prices.get("b")?.price).toBeCloseTo(2, 5);
    expect(prices.has("c")).toBe(false);
  });

  const recover = (name: string, facts = {}) =>
    readProductGroupFacts({ ...plain, name, facts });

  it("recovers separate count and dimensions from existing titles", () => {
    expect(
      recover("Quillmoor 10-Pack Cable, 3 ft", {
        size: { value: "10-Pack", from: "name" },
      }),
    ).toEqual({
      count: { value: "10-Pack", from: "name" },
      size: { value: "3 ft", from: "name" },
    });
    expect(recover("Quillmoor 25 Pieces Drywall Anchors, 1/4 × 2 in")).toEqual({
      count: { value: "25 Pieces", from: "name" },
      size: { value: "1/4 × 2 in", from: "name" },
    });
    expect(
      recover("Quillmoor Oat Bites, Flavor: Honey, 12 oz", {
        flavor: { value: "Fig", from: "name" },
      }),
    ).toEqual({
      amount: { value: "12 oz", from: "name" },
      flavor: { value: "Honey", from: "name" },
    });
  });

  it("projects a stored battery count once and prices it per piece", () => {
    const batteries = [4, 12].map((count) => {
      const size = `${count} count`;
      const row = {
        id: String(count),
        name: `Synthetic AA Battery ${count} pack`,
        size,
        color: null,
        price: 12,
        facts: {
          amount: { value: size, from: "size" as const },
          size: { value: size, from: "size" as const },
        },
      };
      return {
        ...row,
        facts: readProductGroupFacts(row, { Size: size, Amount: size }),
      };
    });
    expect(batteries.map(({ facts }) => facts)).toEqual([
      { count: { value: "4 count", from: "size" } },
      { count: { value: "12 count", from: "size" } },
    ]);
    expect(comparableUnitPrices(batteries).get("4")).toMatchObject({
      price: 3,
      unit: "each",
    });
    expect(comparableUnitPrices(batteries).get("12")).toMatchObject({
      price: 1,
      unit: "each",
    });
    expect(
      readProductGroupFacts(
        { ...batteries[0]!, name: "Synthetic Cable 4 pack, 3 ft" },
        { Size: "4 count" },
      ).size?.value,
    ).toBe("3 ft");
  });

  it("prices the piece count when the outer package count is one", () => {
    const products = [
      ["a", "Quillmoor Oat Bites, 20 count · Pack of 1"],
      ["b", "Quillmoor Oat Bites, 30 count · Pack of 1"],
    ].map(([id, name]) => ({
      ...plain,
      id: id!,
      name: name!,
      price: 12,
      facts: recover(name!, { count: { from: "name", value: "Pack of 1" } }),
    }));
    expect(products.map(({ facts }) => facts.count?.value)).toEqual([
      "20 count",
      "30 count",
    ]);
    expect(comparableUnitPrices(products)).toEqual(
      new Map([
        ["a", { price: 0.6, unit: "each", label: "$0.60/ea" }],
        ["b", { price: 0.4, unit: "each", label: "$0.40/ea" }],
      ]),
    );
  });

  it("projects empty tote capacities as size and prices filament by kilogram", () => {
    const family = (...names: string[]) =>
      names.map((name, i) => ({
        ...plain,
        name,
        id: String(i),
        price: 12,
        facts: recover(name),
      }));
    const totes = family(
      "Quillmoor Storage Tote 12 gal",
      "Quillmoor Storage Tote 20 gal",
    );
    expect(totes[0]?.facts.size?.value).toBe("12 gal");
    expect(totes[0]?.facts.amount).toBeUndefined();
    expect(comparableUnitPrices(totes).size).toBe(0);
    const filament = family(
      "Quillmoor PLA Filament 1 kg, 1.75 mm",
      "Quillmoor PLA Filament 500 g, 2.85 mm",
    );
    expect(filament[0]?.facts.size?.value).toBe("1.75 mm");
    expect(comparableUnitPrices(filament).get("0")).toMatchObject({
      price: 12,
      unit: "kg",
    });
    expect(comparableUnitPrices(filament).get("1")).toMatchObject({
      price: 24,
      unit: "kg",
    });
  });

  it("treats both Storage Box and Storage Boxes capacities as size", () => {
    const rows = ["Storage Box 12 gal", "Storage Boxes 24 gal"].map((name) => ({
      ...plain,
      name,
      id: name,
      price: 12,
      facts: recover(name),
    }));
    expect(rows.map(({ facts }) => facts.size?.value)).toEqual([
      "12 gal",
      "24 gal",
    ]);
    expect(comparableUnitPrices(rows).size).toBe(0);
  });

  it("keeps filament diameter when its generic Size spec repeats mass", () => {
    const facts = readProductGroupFacts(
      {
        ...plain,
        name: "Synthetic PLA Red 1.75 mm",
        size: "1 kg",
        facts: {},
      },
      { Size: "1 kg" },
    );
    expect(facts.size?.value).toBe("1.75 mm");
    expect(facts.amount?.value).toBe("1 kg");
  });

  it("does not price a pack as one of its pieces", () => {
    const prices = comparableUnitPrices([
      priced("a", 12, { amount: "1 oz" }, "Quillmoor Lamp Oil, 12 x 1 oz"),
      priced("b", 2, { amount: "1 oz" }),
      priced("c", 3, { amount: "2 oz" }),
    ]);
    expect([...prices.keys()].sort()).toEqual(["b", "c"]);
  });
});

describe("product group plan", () => {
  it("applies corrections newest first and drops what they contradict", () => {
    const pair = (subject: ProductId, other: ProductId, apart = false) => ({
      subject,
      other,
      apart,
    });
    const inForce = (...newestFirst: ReturnType<typeof pair>[]) => {
      const { assigned, vetoed } = correctionsInForce(new Set(), newestFirst);
      return {
        together: [...assigned],
        apart: [...vetoed].map(([subject, others]) => [subject, ...others]),
      };
    };
    expect(inForce(pair(a, b), pair(b, c), pair(a, c, true))).toEqual({
      together: [
        [a, b],
        [b, c],
      ],
      apart: [],
    });
    expect(inForce(pair(a, c, true), pair(b, c), pair(a, b))).toEqual({
      together: [[b, c]],
      apart: [[a, c]],
    });
    expect(correctionsInForce(new Set([b]), [pair(a, b)]).assigned.size).toBe(
      0,
    );
  });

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

  it("joins names that differ only in their own color", () => {
    const cord = (
      who: ProductId,
      line: string,
      color: string,
      model: string,
    ) => ({
      id: who,
      name: `Quillmoor ${line}Cord 1.75mm, ${color} (${model}), 1 kg`,
      color,
      model,
    });
    const set = [
      cord(a, "", "Bone White", "101"),
      cord(b, "", "Slate", "102"),
      cord(c, "", "Charcoal", "103"),
      cord(d, "Waxed ", "Slate", "104"),
    ];
    expect(joinColorTwins([[a, b]], set)).toEqual([[a, b, c]]);
    expect(joinColorTwins([], set)).toEqual([[a, b, c]]);
    const spaced = { ...set[0]!, id: b, color: "Bone\u00a0 White" };
    expect(joinColorTwins([], [set[0]!, spaced])).toEqual([]);
    // A code that is not the Product's own model may be a year or generation.
    expect(
      joinColorTwins(
        [],
        set.map((row) => ({ ...row, model: null })),
      ),
    ).toEqual([]);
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

  it("keeps a key for one group, and only when nobody else holds it", () => {
    const current = new Map([
      [a, "old"],
      [b, "old"],
      [c, "old"],
    ]);
    const split = [
      [a, d],
      [b, c],
    ];
    const keys = keysForSplit(split, current);
    expect([keys.get(b), keys.get(c)]).toEqual(["old", "old"]);
    expect(keys.get(a)).toBeDefined();
    expect(keys.get(a)).toBe(keys.get(d));
    expect(keys.get(a)).not.toBe("old");
    const held = keysForSplit(split, current, new Set(["old"]));
    expect(new Set(held.values()).size).toBe(2);
    expect([...held.values()]).not.toContain("old");
  });

  it("settles everyone a chain of corrections holds, from any of them", () => {
    const current = new Map([
      [a, "one"],
      [b, "one"],
      [c, "two"],
      [d, "two"],
    ]);
    const chain = corrections({
      assigned: [
        [a, b],
        [b, d],
      ],
    });
    for (const start of [a, b, d]) {
      const keys = settleAround(start, chain, current);
      expect(new Set(keys.values()).size).toBe(1);
      expect(keys.size).toBe(4);
    }
  });

  it("will not join a group through one member while another is vetoed", () => {
    const current = new Map([
      [b, "key"],
      [c, "key"],
    ]);
    const candidates = new Set([a, b]);
    expect(placeOne(a, [a, b], candidates, current, corrections())).toEqual({
      key: "key",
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

  it("keeps a bare tool, a kit and a plain listing apart", () => {
    const names = (groups: { name: string }[][]) =>
      groups.map((group) => group.map(({ name }) => name));
    const saw = { name: "Quillmoor Band Saw XC Kit" };
    const bare = { name: "Quillmoor Band Saw (Tool Only)" };
    const small = { name: "Quillmoor Sewing Kit, Small" };
    const large = { name: "Quillmoor Sewing Kit, Large" };
    expect(names(splitKits([saw, bare]))).toEqual([]);
    expect(names(splitKits([small, bare, large]))).toEqual([
      [small.name, large.name],
    ]);
    const facts = { ...bare, size: null, color: null };
    expect(verifiedFacts(facts, { count: "Tool Only" })).toEqual({});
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
    expect(
      sets
        .flat()
        .map(({ id: memberId }) => memberId)
        .sort(),
    ).toEqual(items.map(({ id: memberId }) => memberId).sort());
  });

  it("orders group members by comparable net quantity or apparel size, falling back to name", () => {
    const masses = sortProductGroupMembers([
      {
        id: "3",
        name: "Bramble Oats 2 lb",
        size: "2 lb",
        color: null,
        facts: { amount: { value: "2 lb", from: "size" } },
      },
      {
        id: "1",
        name: "Bramble Oats 8 oz",
        size: "8 oz",
        color: null,
        facts: { amount: { value: "8 oz", from: "size" } },
      },
      {
        id: "2",
        name: "Bramble Oats 1 lb",
        size: "1 lb",
        color: null,
        facts: { amount: { value: "1 lb", from: "size" } },
      },
    ]);
    expect(masses.map((m) => m.id)).toEqual(["1", "2", "3"]);
    const unread = { id: "0", name: "Bramble Oats", size: null, color: null };
    expect(
      sortProductGroupMembers([{ ...unread, facts: {} }, ...masses]).map(
        (m) => m.id,
      ),
    ).toEqual(["1", "2", "3", "0"]);

    const apparel = sortProductGroupMembers([
      {
        id: "xl",
        name: "Bramble Apron XL",
        size: "XL",
        color: null,
        facts: { size: { value: "XL", from: "size" } },
      },
      {
        id: "s",
        name: "Bramble Apron S",
        size: "S",
        color: null,
        facts: { size: { value: "S", from: "size" } },
      },
      {
        id: "m",
        name: "Bramble Apron M",
        size: "M",
        color: null,
        facts: { size: { value: "M", from: "size" } },
      },
    ]);
    expect(apparel.map((m) => m.id)).toEqual(["s", "m", "xl"]);

    const colors = sortProductGroupMembers([
      {
        id: "s",
        name: "Bramble Mug Slate",
        size: null,
        color: "Slate",
        facts: { color: { value: "Slate", from: "color" } },
      },
      {
        id: "b",
        name: "Bramble Mug Blue",
        size: null,
        color: "Blue",
        facts: { color: { value: "Blue", from: "color" } },
      },
    ]);
    expect(colors.map((m) => m.id)).toEqual(["b", "s"]);

    // Shoe sizes with width `M` or dual EU slash never parse as metres or fractions,
    // and sort numerically within their scale (`Size 9.5` < `Size 10.5`, `M8` < `M9.5`).
    const shoes = sortProductGroupMembers([
      {
        id: "10.5",
        name: "Synthetic Runner Size 10.5",
        size: "Size 10.5",
        color: null,
        facts: { size: { value: "Size 10.5", from: "size" } },
      },
      {
        id: "7.5m",
        name: "Synthetic Runner 7.5 M",
        size: "7.5 M",
        color: null,
        facts: { size: { value: "7.5 M", from: "size" } },
      },
      {
        id: "9.5",
        name: "Synthetic Runner Size 9.5",
        size: "Size 9.5",
        color: null,
        facts: { size: { value: "Size 9.5", from: "size" } },
      },
    ]);
    expect(shoes.map((m) => m.id)).toEqual(["7.5m", "9.5", "10.5"]);

    const dualAndCompact = sortProductGroupMembers([
      {
        id: "m9.5",
        name: "Synthetic Sandal M9.5",
        size: "M9.5",
        color: null,
        facts: { size: { value: "M9.5", from: "size" } },
      },
      {
        id: "m8",
        name: "Synthetic Sandal M8",
        size: "M8",
        color: null,
        facts: { size: { value: "M8", from: "size" } },
      },
      {
        id: "eu",
        name: "Synthetic Sandal EU 38/39",
        size: "EU 38/39",
        color: null,
        facts: { size: { value: "EU 38/39", from: "size" } },
      },
    ]);
    expect(dualAndCompact.map((m) => m.id)).toEqual(["eu", "m8", "m9.5"]);

    // Non-apparel physical lengths still sort by length rather than apparel size.
    const cable = sortProductGroupMembers([
      {
        id: "2m",
        name: "Synthetic Cable 2 m",
        size: "2 m",
        color: null,
        facts: { size: { value: "2 m", from: "size" } },
      },
      {
        id: "50cm",
        name: "Synthetic Cable 50 cm",
        size: "50 cm",
        color: null,
        facts: { size: { value: "50 cm", from: "size" } },
      },
    ]);
    expect(cable.map((m) => m.id)).toEqual(["50cm", "2m"]);
  });
});
