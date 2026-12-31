import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import type { ProductAveragePrice } from "@cubby/schemas/product-fields";
import { testShortcode } from "@cubby/schemas/testing";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import { getProductDisplays } from "~/lib/unit-mapping-utils";

import {
  type ComparablePriceMember,
  comparableUnitPricesBatch,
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

  const avg = (
    price: number | null,
    unit = "each",
    options: { count?: number; estimated?: boolean } = {},
  ): ProductAveragePrice[] =>
    price === null
      ? []
      : [
          {
            unit,
            price,
            count: options.count ?? 1,
            estimated: options.estimated ?? false,
          },
        ];

  const comparable = (members: readonly ComparablePriceMember[]) =>
    comparableUnitPricesBatch([members])[0] ?? new Map();

  const priced = (
    member: string,
    price: number | null | ProductAveragePrice[],
    stated: { amount?: string; count?: string },
    name = `Quillmoor Lamp Oil, ${stated.amount ?? stated.count}`,
    extra: {
      size?: string | null;
      service?: boolean;
      food?: FoodSummary | null;
      unitMappings?: {
        a: { value: number; unit: string };
        b: { value: number; unit: string };
      }[];
    } = {},
  ) => {
    const product = { ...plain, size: extra.size ?? null, name };
    return {
      ...product,
      id: member,
      shortcode: testShortcode("product", `cmp-${member}`),
      averagePrices: Array.isArray(price) ? price : avg(price),
      ...(extra.service !== undefined ? { service: extra.service } : {}),
      ...(extra.food !== undefined ? { food: extra.food } : {}),
      ...(extra.unitMappings ? { unitMappings: extra.unitMappings } : {}),
      facts: verifiedFacts(product, stated),
    };
  };

  it("prices units only on a basis at least two members state", () => {
    const prices = comparable([
      priced("a", 8, { amount: "16 oz" }),
      priced("b", 12, { amount: "2 lb" }),
      priced("c", 9, { count: "6 pack" }),
    ]);
    expect(prices.get("a")).toMatchObject({ price: 0.5, unit: "oz" });
    expect(prices.get("b")?.price).toBeCloseTo(0.375, 5);
    expect(prices.has("c")).toBe(false);
    expect(
      comparable([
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
    const prices = comparable(members);
    expect(prices.get("ambiguous")).toMatchObject({ unit: "oz" });
    expect(prices.get("mass")).toMatchObject({ unit: "oz" });
    expect(prices.has("volume")).toBe(false);
    expect(comparable([...members].reverse())).toEqual(prices);
  });

  it("converts a length with a Unicode fraction slash to millimeters", () => {
    expect(parseSortableNumber("1⁄2 in", "length")).toBe(12.7);
  });

  it("reads a fraction, and never a nutrition claim, as the amount", () => {
    const prices = comparable([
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
        shortcode: testShortcode("product", `bat-${count}`),
        name: `Synthetic AA Battery ${count} pack`,
        size,
        color: null,
        averagePrices: avg(12),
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
    expect(comparable(batteries).get("4")).toMatchObject({
      price: 3,
      unit: "each",
    });
    expect(comparable(batteries).get("12")).toMatchObject({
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
      shortcode: testShortcode("product", `outer-${id}`),
      name: name!,
      averagePrices: avg(12),
      facts: recover(name!, { count: { from: "name", value: "Pack of 1" } }),
    }));
    expect(products.map(({ facts }) => facts.count?.value)).toEqual([
      "20 count",
      "30 count",
    ]);
    expect(comparable(products)).toEqual(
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
        shortcode: testShortcode("product", `fam-${name}`),
        averagePrices: avg(12),
        facts: recover(name),
      }));
    const totes = family(
      "Quillmoor Storage Tote 12 gal",
      "Quillmoor Storage Tote 20 gal",
    );
    expect(totes[0]?.facts.size?.value).toBe("12 gal");
    expect(totes[0]?.facts.amount).toBeUndefined();
    expect(comparable(totes).size).toBe(0);
    const filament = family(
      "Quillmoor PLA Filament 1 kg, 1.75 mm",
      "Quillmoor PLA Filament 500 g, 2.85 mm",
    );
    expect(filament[0]?.facts.size?.value).toBe("1.75 mm");
    expect(comparable(filament).get("0")).toMatchObject({
      price: 12,
      unit: "kg",
    });
    expect(comparable(filament).get("1")).toMatchObject({
      price: 24,
      unit: "kg",
    });
  });

  it("treats both Storage Box and Storage Boxes capacities as size", () => {
    const rows = ["Storage Box 12 gal", "Storage Boxes 24 gal"].map((name) => ({
      ...plain,
      name,
      id: name,
      shortcode: testShortcode("product", `box-${name}`),
      averagePrices: avg(12),
      facts: recover(name),
    }));
    expect(rows.map(({ facts }) => facts.size?.value)).toEqual([
      "12 gal",
      "24 gal",
    ]);
    expect(comparable(rows).size).toBe(0);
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
    const prices = comparable([
      priced("a", 12, { amount: "1 oz" }, "Quillmoor Lamp Oil, 12 x 1 oz"),
      priced("b", 2, { amount: "1 oz" }),
      priced("c", 3, { amount: "2 oz" }),
    ]);
    expect([...prices.keys()].sort((x, y) => x.localeCompare(y))).toEqual([
      "b",
      "c",
    ]);
  });

  it("averages $4 paid plus $6 saved as $5, admits per-lb with no stated size, and skips missing size", () => {
    const bulkGroup = comparable([
      priced(
        "averaged",
        [
          { unit: "each", price: 4, count: 1, estimated: false },
          { unit: "each", price: 6, count: 1, estimated: false },
        ],
        { amount: "1 oz" },
        "Synthetic Spice 1 oz",
      ),
      priced("per-lb", avg(16, "lb"), {}, "Synthetic Spice Bulk"),
      priced("missing-size", avg(9), {}, "Synthetic Spice Jar"),
    ]);
    expect(bulkGroup.get("averaged")?.price).toBeCloseTo(5, 5);
    expect(bulkGroup.get("averaged")?.unit).toBe("oz");
    expect(bulkGroup.get("per-lb")?.price).toBeCloseTo(1, 5);
    expect(bulkGroup.get("per-lb")?.unit).toBe("oz");
    expect(bulkGroup.has("missing-size")).toBe(false);
  });

  it("admits a genuine $0 price alongside positive prices", () => {
    const zeroGroup = comparable([
      priced("free", avg(0), { amount: "16 oz" }),
      priced("paid", avg(8), { amount: "16 oz" }),
    ]);
    expect(zeroGroup.get("free")).toMatchObject({ price: 0, unit: "oz" });
    expect(zeroGroup.get("paid")?.price).toBeCloseTo(0.5, 5);
  });

  it("matches the page header when a direct per-weight price exists alongside an unmapped each price", () => {
    // Stated 2 oz, $4/each and $48/lb, no stored mappings:
    // the Product page header averages only the convertible $48/lb ($3/oz), so the table must too.
    const member = priced(
      "mixed",
      [
        { unit: "each", price: 4, count: 1, estimated: false },
        { unit: "lb", price: 48, count: 1, estimated: false },
      ],
      { amount: "2 oz" },
    );
    const [display] = getProductDisplays([
      {
        id: member.shortcode,
        unitMappings: [],
        food: null,
        labelNutrition: null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      },
    ]);
    expect(display?.unitPrice.natural?.unit).toBe("oz");
    expect(display?.unitPrice.natural?.price).toBeCloseTo(3, 4);

    const prices = comparable([
      member,
      priced("other", avg(6), { amount: "2 oz" }),
    ]);
    expect(prices.get("mixed")?.unit).toBe("oz");
    expect(prices.get("mixed")?.price).toBeCloseTo(
      display!.unitPrice.natural!.price,
      4,
    );
    expect(prices.get("other")?.price).toBeCloseTo(3, 4);
  });

  it("averages mixed unit groups on one Product when stored mappings connect them", () => {
    // With stored 1 each = 2 oz: $4/each ($2/oz) + $48/lb ($3/oz) => $2.50/oz in both header and table.
    const storedMappings = [
      { a: { value: 1, unit: "each" }, b: { value: 2, unit: "oz" } },
    ];
    const member = priced(
      "mixed",
      [
        { unit: "each", price: 4, count: 1, estimated: false },
        { unit: "lb", price: 48, count: 1, estimated: false },
      ],
      { amount: "2 oz" },
      "Quillmoor Spice 2 oz",
      { unitMappings: storedMappings },
    );
    const [display] = getProductDisplays([
      {
        id: member.shortcode,
        unitMappings: storedMappings,
        food: null,
        labelNutrition: null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      },
    ]);
    expect(display?.unitPrice.natural?.unit).toBe("oz");
    expect(display?.unitPrice.natural?.price).toBeCloseTo(2.5, 4);

    const mixed = comparable([
      member,
      priced("other", avg(6), { amount: "2 oz" }),
    ]);
    expect(mixed.get("mixed")?.price).toBeCloseTo(2.5, 4);
    expect(mixed.get("other")?.price).toBeCloseTo(3, 4);
  });

  it("uses estimates only when no real price converts", () => {
    const estimateOnly = comparable([
      priced("est", avg(8, "each", { estimated: true }), { amount: "16 oz" }),
      priced(
        "real-beats-est",
        [
          { unit: "each", price: 16, count: 1, estimated: false },
          { unit: "each", price: 4, count: 1, estimated: true },
        ],
        { amount: "16 oz" },
      ),
    ]);
    expect(estimateOnly.get("est")?.price).toBeCloseTo(0.5, 5);
    expect(estimateOnly.get("real-beats-est")?.price).toBeCloseTo(1, 5);
  });

  it("keeps service Products blank", () => {
    const serviceGroup = comparable([
      priced("s1", avg(10), { amount: "16 oz" }, "Synthetic Service 16 oz", {
        service: true,
      }),
      priced("s2", avg(20), { amount: "32 oz" }, "Synthetic Service 32 oz", {
        service: true,
      }),
    ]);
    expect(serviceGroup.size).toBe(0);
  });

  it("applies the pack-count divisor once even with a stored count mapping", () => {
    const fourPack = comparable([
      priced("four", avg(12), { count: "4 pack" }, "Synthetic AA 4 pack", {
        unitMappings: [
          { a: { value: 1, unit: "each" }, b: { value: 4, unit: "count" } },
        ],
      }),
      priced("eight", avg(16), { count: "8 pack" }, "Synthetic AA 8 pack"),
    ]);
    expect(fourPack.get("four")).toMatchObject({ price: 3, unit: "each" });
    expect(fourPack.get("eight")).toMatchObject({ price: 2, unit: "each" });
  });

  it("quotes multiple groups in one batch call in input order", () => {
    const [firstBatch, secondBatch] = comparableUnitPricesBatch([
      [
        priced("g1a", avg(12), { amount: "1 kg" }, "Quillmoor Filament 1 kg"),
        priced("g1b", avg(10), { amount: "500 g" }, "Quillmoor Filament 500 g"),
      ],
      [
        priced("g2a", avg(4), { amount: "8 fl oz" }),
        priced("g2b", avg(12), { amount: "16 fl oz" }),
      ],
    ]);
    expect(firstBatch?.get("g1a")).toMatchObject({ price: 12, unit: "kg" });
    expect(firstBatch?.get("g1b")).toMatchObject({ price: 20, unit: "kg" });
    expect(secondBatch?.get("g2a")?.price).toBeCloseTo(0.5, 5);
    expect(secondBatch?.get("g2a")?.unit).toBe("fl oz");
    expect(secondBatch?.get("g2b")?.price).toBeCloseTo(0.75, 5);
  });

  it("matches the page header when USDA supplies an each-portion that differs from the stated size", () => {
    const food: FoodSummary = {
      fdc_id: 999001,
      legacyFoodInfo: null,
      foodInfo: { data_type: "sr_legacy_food", description: "Synthetic Pear" },
      nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
      portionInfoRaw: [{ amount: 1, modifier: "each", gram_weight: 110 }],
      brandedFoodInfo: null,
    };
    const member = priced(
      "usda",
      avg(4),
      { amount: "8 oz" },
      "Synthetic Pear 8 oz",
      {
        food,
      },
    );
    const [display] = getProductDisplays([
      {
        id: member.shortcode,
        unitMappings: [],
        food,
        labelNutrition: null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      },
    ]);
    const header = display?.unitPrice.natural;
    expect(header?.unit).toBe("oz");
    const prices = comparable([
      member,
      priced("peer", avg(8), { amount: "16 oz" }, "Synthetic Pear 16 oz"),
    ]);
    expect(prices.get("usda")?.unit).toBe("oz");
    expect(prices.get("usda")?.price).toBeCloseTo(header!.price, 4);
  });

  it("ignores manual calorie rows in the header and uses the stated size in tables", () => {
    const calorieMappings = [
      { a: { value: 1, unit: "each" }, b: { value: 200, unit: "kcal" } },
      { a: { value: 100, unit: "g" }, b: { value: 100, unit: "kcal" } },
    ];
    const member = priced(
      "kcal",
      avg(8),
      { amount: "16 oz" },
      "Synthetic Bar 16 oz",
      { unitMappings: calorieMappings },
    );
    const [display] = getProductDisplays([
      {
        id: member.shortcode,
        unitMappings: calorieMappings,
        food: null,
        labelNutrition: null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      },
    ]);
    expect(display?.unitPrice.natural).toMatchObject({
      unit: "each",
      price: 8,
    });
    expect(display?.unitPrice.perGram).toBeNull();

    const prices = comparable([
      member,
      priced("peer", avg(12), { amount: "16 oz" }, "Synthetic Bar Pack 16 oz"),
    ]);
    expect(prices.get("kcal")?.unit).toBe("oz");
    expect(prices.get("kcal")?.price).toBeCloseTo(0.5, 5);
  });

  it("never lets a bare ounce with conflicting mass or a stored weight invent a volume price", () => {
    const tea = priced(
      "tea",
      avg(8),
      { amount: "1 lb" },
      "Synthetic Tea 8 oz",
      {
        size: "1 lb",
        unitMappings: [
          { a: { value: 1, unit: "each" }, b: { value: 1, unit: "lb" } },
        ],
      },
    );
    const peer16 = priced(
      "p16",
      avg(16),
      { amount: "16 fl oz" },
      "Synthetic Tea 16 fl oz",
    );
    const peer32 = priced(
      "p32",
      avg(24),
      { amount: "32 fl oz" },
      "Synthetic Tea 32 fl oz",
    );
    expect(comparable([tea, peer16]).size).toBe(0);
    const withTwoVolumePeers = comparable([tea, peer16, peer32]);
    expect(withTwoVolumePeers.has("tea")).toBe(false);
    expect(withTwoVolumePeers.get("p16")).toMatchObject({
      price: 1,
      unit: "fl oz",
    });
    expect(withTwoVolumePeers.get("p32")?.price).toBeCloseTo(0.75, 5);

    // Even without a stored mapping, conflicting "8 oz" + size "1 lb" must not invent volume.
    const unmappedConflict = priced(
      "conflict",
      avg(8),
      { amount: "1 lb" },
      "Synthetic Tea 8 oz",
      { size: "1 lb" },
    );
    expect(comparable([unmappedConflict, peer16]).size).toBe(0);
  });

  it("lets a matching explicit measurement settle what a bare oz means", () => {
    const volPeer = priced(
      "vol-peer",
      avg(16),
      { amount: "16 fl oz" },
      "Synthetic Peer 16 fl oz",
    );
    const volPeer2 = priced(
      "vol-peer-2",
      avg(24),
      { amount: "32 fl oz" },
      "Synthetic Peer 32 fl oz",
    );

    // 16 oz (1 lb) at $8 beside a volume peer gets no volume price.
    const ozWithLb = priced(
      "oz-lb",
      avg(8),
      { amount: "16 oz" },
      "Synthetic Oats 16 oz (1 lb)",
    );
    expect(comparable([ozWithLb, volPeer]).size).toBe(0);
    expect(comparable([ozWithLb, volPeer, volPeer2]).has("oz-lb")).toBe(false);

    // 8 oz / 227 g at $8 beside a volume peer gets no volume price.
    const ozWithGrams = priced(
      "oz-g",
      avg(8),
      { amount: "8 oz" },
      "Synthetic Oats 8 oz / 227 g",
    );
    expect(comparable([ozWithGrams, volPeer]).size).toBe(0);
    expect(comparable([ozWithGrams, volPeer, volPeer2]).has("oz-g")).toBe(
      false,
    );

    // 1 pint 16 oz and 2 pint 32 oz compare by volume (fl oz), not mass.
    const onePint = priced(
      "pt-1",
      avg(8),
      { amount: "1 pint" },
      "Synthetic Broth 1 pint 16 oz",
    );
    const twoPints = priced(
      "pt-2",
      avg(8),
      { amount: "2 pint" },
      "Synthetic Broth 2 pint 32 oz",
    );
    const pintPrices = comparable([onePint, twoPints]);
    expect(pintPrices.get("pt-1")).toMatchObject({ price: 0.5, unit: "fl oz" });
    expect(pintPrices.get("pt-2")).toMatchObject({
      price: 0.25,
      unit: "fl oz",
    });

    // Independent explicit volume measurements still compare by volume.
    const explicitDual = priced(
      "dual-vol",
      avg(6),
      { amount: "12 fl oz" },
      "Synthetic Drink 12 fl oz (355 ml)",
    );
    const dualPrices = comparable([explicitDual, volPeer]);
    expect(dualPrices.get("dual-vol")).toMatchObject({
      price: 0.5,
      unit: "fl oz",
    });
    expect(dualPrices.get("vol-peer")).toMatchObject({
      price: 1,
      unit: "fl oz",
    });

    // Plain bare 8 oz still compares by mass beside mass and by volume beside volume.
    const plainBare = priced(
      "bare-8",
      avg(4),
      { amount: "8 oz" },
      "Synthetic Syrup 8 oz",
    );
    const massPeer = priced(
      "mass-peer",
      avg(8),
      { amount: "1 lb" },
      "Synthetic Syrup 1 lb",
    );
    expect(comparable([plainBare, massPeer]).get("bare-8")).toMatchObject({
      price: 0.5,
      unit: "oz",
    });
    expect(comparable([plainBare, volPeer]).get("bare-8")).toMatchObject({
      price: 0.5,
      unit: "fl oz",
    });
  });

  it("still prices an explicit fluid volume when a Product also has a stored weight", () => {
    const explicitVol = priced(
      "vol",
      avg(8),
      { amount: "16 fl oz" },
      "Synthetic Broth 16 fl oz",
      {
        unitMappings: [
          { a: { value: 1, unit: "each" }, b: { value: 1, unit: "lb" } },
        ],
      },
    );
    const peer = priced(
      "peer",
      avg(12),
      { amount: "32 fl oz" },
      "Synthetic Broth 32 fl oz",
    );
    const prices = comparable([explicitVol, peer]);
    expect(prices.get("vol")).toMatchObject({ price: 0.5, unit: "fl oz" });
    expect(prices.get("peer")?.price).toBeCloseTo(0.375, 5);
  });

  it("breaks equal-size basis ties deterministically (mass before volume before count, then basis key)", () => {
    const massVsCount = [
      priced("a", avg(16, "lb"), {}, "Synthetic Bean Bulk A"),
      priced("b", avg(32, "lb"), {}, "Synthetic Bean Bulk B"),
      priced("c", avg(12), { count: "4 pack" }, "Synthetic Bean 4 pack"),
      priced("d", avg(16), { count: "8 pack" }, "Synthetic Bean 8 pack"),
    ];
    const forward = comparable(massVsCount);
    const reversed = comparable([...massVsCount].reverse());
    expect(forward).toEqual(reversed);
    expect(forward.get("a")).toMatchObject({ price: 1, unit: "oz" });
    expect(forward.get("b")).toMatchObject({ price: 2, unit: "oz" });
    expect(forward.has("c")).toBe(false);
    expect(forward.has("d")).toBe(false);

    const volumeVsCount = [
      priced("v1", avg(8), { amount: "16 fl oz" }, "Synthetic Juice 16 fl oz"),
      priced("v2", avg(12), { amount: "32 fl oz" }, "Synthetic Juice 32 fl oz"),
      priced("c1", avg(12), { count: "4 pack" }, "Synthetic Juice 4 pack"),
      priced("c2", avg(16), { count: "8 pack" }, "Synthetic Juice 8 pack"),
    ];
    const volForward = comparable(volumeVsCount);
    const volReversed = comparable([...volumeVsCount].reverse());
    expect(volForward).toEqual(volReversed);
    expect(volForward.get("v1")).toMatchObject({ price: 0.5, unit: "fl oz" });
    expect(volForward.has("c1")).toBe(false);

    const countVsCount = [
      priced("p1", avg(12), { count: "4 pack" }, "Synthetic Pod 4 pack"),
      priced("p2", avg(16), { count: "8 pack" }, "Synthetic Pod 8 pack"),
      priced("b1", avg(10), { count: "5 bags" }, "Synthetic Pod 5 bags"),
      priced("b2", avg(20), { count: "10 bags" }, "Synthetic Pod 10 bags"),
    ];
    const cntForward = comparable(countVsCount);
    const cntReversed = comparable([...countVsCount].reverse());
    expect(cntForward).toEqual(cntReversed);
    // "count:bag:" sorts before "count:pack:".
    expect(cntForward.get("b1")).toMatchObject({ price: 2, unit: "each" });
    expect(cntForward.has("p1")).toBe(false);
  });

  it("lets a stored size override a disagreeing stated size", () => {
    const storedMappings = [
      { a: { value: 1, unit: "each" }, b: { value: 500, unit: "g" } },
    ];
    const member = priced(
      "stored",
      avg(10),
      { amount: "16 oz" },
      "Synthetic Flour 16 oz",
      {
        unitMappings: storedMappings,
      },
    );
    const [display] = getProductDisplays([
      {
        id: member.shortcode,
        unitMappings: storedMappings,
        food: null,
        labelNutrition: null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      },
    ]);
    const header = display?.unitPrice.natural;
    expect(header?.unit).toBe("oz");
    const prices = comparable([
      member,
      priced(
        "peer",
        avg(8),
        { amount: "16 oz" },
        "Synthetic Flour Small 16 oz",
      ),
    ]);
    expect(prices.get("stored")?.unit).toBe("oz");
    expect(prices.get("stored")?.price).toBeCloseTo(header!.price, 4);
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
