import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  legacyInventoryShelfType,
  selectInventoryShelfRows,
  inventoryShelfTextFilter,
} from "./inventory-shelf-read-facets";

const firstMaker = {
  id: parseShortcodeFor("vendor", "VEN-2222"),
  name: "Example Studio",
};
const secondMaker = {
  id: parseShortcodeFor("vendor", "VEN-3333"),
  name: "Sample Works",
};

type StockFixture = Parameters<typeof selectInventoryShelfRows>[0][number];

const stock = [
  {
    maker: firstMaker,
    type: "Shirt",
    size: "M",
    color: { families: ["Black", "White", "Red"] },
    quantity: 4,
    unit: "each",
    categoryPath: [],
    groups: [
      { tags: ["Needs tailoring"], quantity: 2 },
      { tags: ["To discard"], quantity: 1 },
      { tags: ["Needs tailoring", "To discard"], quantity: 1 },
    ],
  },
  {
    maker: firstMaker,
    type: "Shirt",
    size: "US 8",
    color: { families: ["Navy"] },
    quantity: 1,
    unit: "each",
    categoryPath: [],
    groups: [],
  },
  {
    maker: secondMaker,
    type: "Shirt",
    size: null,
    color: { families: ["Black"] },
    quantity: 2,
    unit: "each",
    categoryPath: [],
    groups: [{ tags: ["To discard"], quantity: 1 }],
  },
] satisfies [StockFixture, StockFixture, StockFixture];

const facets = ["maker", "color", "type", "size", "tag", "category"];

describe("wardrobe legacy descriptors", () => {
  it("accepts exact singular and plural categories for controlled types", () => {
    expect(legacyInventoryShelfType(" SHIRT ")).toBe("Shirt");
    expect(legacyInventoryShelfType("T-shirts")).toBe("T-shirt");
    expect(legacyInventoryShelfType("dresses")).toBe("Dress");
    expect(legacyInventoryShelfType("Tops")).toBeUndefined();
    expect(legacyInventoryShelfType("Casual shirts")).toBeUndefined();
    expect(legacyInventoryShelfType("Shirts & blouses")).toBeUndefined();
  });
});

describe("wardrobe search", () => {
  const garment = {
    title: "Navy satin raincoat",
    maker: { ...firstMaker, name: "Q.Field" },
    size: "M",
    type: "Spaghetti-strap tank",
    colorFamily: "Black",
    secondaryColorFamily: "White",
    colorway: "Navy",
    categoryNames: ["Apparel", "Coats"],
  } satisfies Parameters<ReturnType<typeof inventoryShelfTextFilter>>[0];

  it.each([
    "q field",
    "qfield",
    "q fie",
    "QField shirt",
    "white top",
    "spaghetti-strap",
    "satin",
    "M",
    "m shirt",
  ])(
    "matches %s using normalized maker, specific type, synonyms and both colors",
    (text) => expect(inventoryShelfTextFilter(text)(garment)).toBe(true),
  );

  it.each(["q.field", "q field", "qfield"])(
    "finds a stored joined maker with %s",
    (text) =>
      expect(
        inventoryShelfTextFilter(text)({
          ...garment,
          maker: { ...garment.maker, name: "QField" },
        }),
      ).toBe(true),
  );

  it("finds a joined maker even when its initial is also the garment size", () => {
    const sameInitial = {
      ...garment,
      maker: { ...garment.maker, name: "MField" },
    };
    expect(inventoryShelfTextFilter("m field")(sameInitial)).toBe(true);
    expect(inventoryShelfTextFilter("m shirt")(sameInitial)).toBe(true);
  });

  it.each(["navy", "raincoat", "coat", "fieldwork", "ield", "q", "l shirt"])(
    "keeps %s outside current matches",
    (text) => expect(inventoryShelfTextFilter(text)(garment)).toBe(false),
  );

  it("finds a maker's color name after its family is corrected", () => {
    const named = { ...garment, colorway: "Harbor Navy" };
    expect(inventoryShelfTextFilter("harbor")(named)).toBe(true);
    expect(inventoryShelfTextFilter("harbor navy")(named)).toBe(false);
    // Families the name itself supplied leave its own words alone.
    expect(
      inventoryShelfTextFilter("harbor navy")(named, undefined, {
        colorFamily: "Black",
        secondaryColorFamily: "White",
      }),
    ).toBe(true);
  });

  it("searches legacy colorway and taxonomy until the member intentionally clears those fields", () => {
    const legacy = {
      ...garment,
      type: null,
      colorFamily: null,
      secondaryColorFamily: null,
    };
    expect(inventoryShelfTextFilter("navy coat")(legacy)).toBe(true);
    expect(
      inventoryShelfTextFilter("navy")(legacy, {
        primaryColor: true,
        secondaryColor: false,
        type: false,
      }),
    ).toBe(false);
    expect(
      inventoryShelfTextFilter("coat")(legacy, {
        primaryColor: false,
        secondaryColor: false,
        type: true,
      }),
    ).toBe(false);
  });

  it("keeps useful aliases and codes after apparel descriptors are corrected or cleared", () => {
    const catalog = {
      ...garment,
      type: "T-shirt" as const,
      catalog: {
        isApparel: true,
        descriptions: ["The Zephyr Navy Raincoat", "Inventory batch 4444"],
        identifiers: ["INV-2222", "PRD-3333"],
        model: "X-742",
      },
    };
    const cleared = {
      ...catalog,
      colorFamily: null,
      secondaryColorFamily: null,
      type: null,
    };
    const decisions = { primaryColor: true, secondaryColor: true, type: true };
    for (const text of [
      "the zephyr",
      "q field zephyr",
      "x 742",
      "qfield x-742",
      "inv-2222",
      "prd-3333",
      "p-3333",
    ]) {
      const matches = inventoryShelfTextFilter(text);
      expect(matches(catalog)).toBe(true);
      expect(matches(cleared, decisions)).toBe(true);
    }
    expect(inventoryShelfTextFilter("zephyr t shirt")(catalog)).toBe(true);
    expect(inventoryShelfTextFilter("zephyr t shirt")(cleared, decisions)).toBe(
      false,
    );
    for (const text of [
      "navy",
      "raincoat",
      "more zephyr",
      "x",
      "x-743",
      "INV-4444",
      "PRD-2222",
    ]) {
      const matches = inventoryShelfTextFilter(text);
      expect(matches(catalog)).toBe(false);
      expect(matches(cleared, decisions)).toBe(false);
    }

    const colorCodedModel = {
      ...cleared,
      catalog: { ...cleared.catalog, model: "Navy-742" },
    };
    expect(
      inventoryShelfTextFilter("navy-742")(colorCodedModel, decisions),
    ).toBe(true);
    expect(inventoryShelfTextFilter("navy")(colorCodedModel, decisions)).toBe(
      false,
    );
  });

  it.each(["title", "alias"])(
    "suppresses joined garment terms from the %s after correction or clearing",
    (source) => {
      const original = {
        ...garment,
        title: source === "title" ? "Voyager Tshirt" : "Synthetic garment",
        type: "T-shirt" as const,
        catalog: {
          isApparel: true,
          descriptions: source === "alias" ? ["Voyager Tshirt"] : [],
          identifiers: [],
          model: null,
        },
      };
      const corrected = { ...original, type: "Dress" as const };
      const cleared = { ...original, type: null };
      const decisions = {
        type: true,
        primaryColor: false,
        secondaryColor: false,
      };
      for (const text of [
        "voyager t-shirt",
        "voyager tshirt",
        "voyager shirt",
      ]) {
        const matches = inventoryShelfTextFilter(text);
        expect(matches(original)).toBe(true);
        expect(matches(corrected)).toBe(false);
        expect(matches(cleared, decisions)).toBe(false);
      }
      expect(inventoryShelfTextFilter("voyager dress")(corrected)).toBe(true);
      expect(inventoryShelfTextFilter("voyager")(cleared, decisions)).toBe(
        true,
      );
    },
  );

  it("indexes joined spellings from the current multiword garment type", () => {
    const polo = {
      ...garment,
      title: "Voyager Poloshirt",
      type: "Polo shirt" as const,
    };
    const dress = { ...polo, type: "Dress" as const };
    expect(inventoryShelfTextFilter("voyager poloshirt")(polo)).toBe(true);
    expect(inventoryShelfTextFilter("voyager poloshirt")(dress)).toBe(false);
  });

  it("can join a garment term with an initial without matching all shirts", () => {
    const tShirt = { ...garment, type: "T-shirt" as const };
    expect(inventoryShelfTextFilter("t shirt")(tShirt)).toBe(true);
    expect(inventoryShelfTextFilter("t-shi")(tShirt)).toBe(true);
    expect(inventoryShelfTextFilter("t-shirt")(garment)).toBe(false);
  });

  it.each([
    ["Short Sleeve Crew", "short sleeve", "Canvas Shorts", "shorts"],
    ["Tight Knit Crew", "tight knit", "Opaque Tights", "tights"],
  ])(
    "preserves adjectives in %s and removes stale plural types",
    (title, text, staleTitle, staleType) => {
      const tShirt = { ...garment, title, type: "T-shirt" as const };
      expect(inventoryShelfTextFilter(text)(tShirt)).toBe(true);
      expect(
        inventoryShelfTextFilter(staleType)({ ...tShirt, title: staleTitle }),
      ).toBe(false);
    },
  );

  it("matches singular and plural forms of the corrected type", () => {
    const skirt = {
      ...garment,
      title: "Garden Dresses",
      type: "Skirt" as const,
      categoryNames: ["Apparel", "Dresses"],
    };
    for (const text of ["garden skirt", "garden skirts"])
      expect(inventoryShelfTextFilter(text)(skirt)).toBe(true);
    for (const text of ["dress", "dresses"])
      expect(inventoryShelfTextFilter(text)(skirt)).toBe(false);
  });
});

describe("non-apparel catalog search", () => {
  it.each(["title", "alias"])(
    "suppresses stale color from the %s after correction or clearing",
    (source) => {
      const original = {
        title:
          source === "title" ? "Voyager Navy Raincoat" : "Synthetic record",
        maker: null,
        type: null,
        size: null,
        colorFamily: null,
        secondaryColorFamily: null,
        colorway: "Navy",
        categoryNames: ["Records"],
        catalog: {
          isApparel: false,
          descriptions: source === "alias" ? ["Voyager Navy Raincoat"] : [],
          identifiers: [],
          model: null,
        },
      };
      const corrected = { ...original, colorFamily: "Black" as const };
      const decisions = {
        type: false,
        primaryColor: true,
        secondaryColor: false,
      };
      const matchesOldColor = inventoryShelfTextFilter("voyager navy");
      expect(matchesOldColor(original)).toBe(true);
      expect(matchesOldColor(corrected)).toBe(false);
      expect(matchesOldColor(original, decisions)).toBe(false);
      expect(inventoryShelfTextFilter("voyager black")(corrected)).toBe(true);
      expect(
        inventoryShelfTextFilter("voyager raincoat")(original, decisions),
      ).toBe(true);
    },
  );
});

describe("wardrobe facets", () => {
  it("replaces one filter at a time and counts physical pieces under an active marker", () => {
    const result = selectInventoryShelfRows(
      stock,
      {
        maker: firstMaker.id,
        color: "Black",
        tag: "To discard",
      },
      { maker: firstMaker.name },
      facets,
    );
    expect(result.rows).toEqual([stock[0]]);
    expect([result.count, result.quantity]).toEqual([1, 2]);
    expect(result.facets.colors).toEqual([
      { value: "@all", label: "All colors", count: 1, quantity: 2, hex: null },
      { value: "Black", label: "Black", count: 1, quantity: 2, hex: "#242428" },
      { value: "Red", label: "Red", count: 1, quantity: 2, hex: "#B9323B" },
      { value: "White", label: "White", count: 1, quantity: 2, hex: "#F5F5F3" },
    ]);
    expect(
      result.facets.makers.map(({ value, count, quantity }) => [
        value,
        count,
        quantity,
      ]),
    ).toEqual([
      ["@all", 2, 3],
      [firstMaker.id, 1, 2],
      [secondMaker.id, 1, 1],
    ]);
    expect(
      result.facets.tags.map(({ value, count, quantity }) => [
        value,
        count,
        quantity,
      ]),
    ).toEqual([
      ["@all", 1, 4],
      ["Needs tailoring", 1, 3],
      ["To discard", 1, 2],
    ]);
  });

  it("keeps selected zero-count choices and widens color only on request", () => {
    const input = { maker: firstMaker.id, color: "Gray" as const };
    const exact = selectInventoryShelfRows(
      stock,
      input,
      { maker: firstMaker.name },
      facets,
    );
    expect(exact.count).toBe(0);
    expect(exact.facets.colors).toContainEqual({
      value: "Gray",
      label: "Gray",
      count: 0,
      quantity: 0,
      hex: "#808087",
    });
    expect(exact.facets.makers).toContainEqual({
      value: firstMaker.id,
      label: firstMaker.name,
      count: 0,
      quantity: 0,
      hex: null,
    });
    const nearby = selectInventoryShelfRows(
      stock,
      { ...input, includeNearbyColors: true },
      { maker: firstMaker.name },
      facets,
    );
    expect(nearby.rows).toEqual([stock[0]]);
    expect(nearby.facets.colors).toContainEqual({
      value: "Gray",
      label: "Gray",
      count: 1,
      quantity: 4,
      hex: "#808087",
    });
  });
  it("uses entry counts for mixed units and includes matching descendants", () => {
    const category = {
      id: parseShortcodeFor("productCategory", "CAT-2222"),
      name: "Supplies",
    };
    const child = {
      id: parseShortcodeFor("productCategory", "CAT-3333"),
      name: "Hardware",
    };
    const measured = {
      ...stock[1],
      unit: "kg",
      quantity: 2.5,
      categoryPath: [category, child],
      groups: [{ tags: ["To discard"], quantity: 2.5 }],
    };
    const pieces = { ...stock[0], categoryPath: [category] };
    const result = selectInventoryShelfRows(
      [pieces, measured, stock[2]],
      { category: category.id, tag: "To discard" },
      {},
      facets,
    );
    expect(result).toMatchObject({
      rows: [pieces, measured],
      count: 2,
      quantity: 0,
      facets: {
        categories: expect.arrayContaining([
          {
            value: category.id,
            label: "Supplies",
            count: 2,
            quantity: 0,
            hex: null,
          },
          {
            value: child.id,
            label: "Hardware",
            count: 1,
            quantity: 2.5,
            hex: null,
          },
        ]),
      },
    });
  });

  it("exposes exact-label size facets sorted in size order without cross-scale merging or wire-prefix leaks", () => {
    const shoes: StockFixture[] = [
      { ...stock[0], type: "Sneaker", size: "US 10", quantity: 1, groups: [] },
      { ...stock[0], type: "Sneaker", size: "US 8", quantity: 1, groups: [] },
      { ...stock[0], type: "Sneaker", size: "UK 8", quantity: 1, groups: [] },
      { ...stock[0], type: "Sneaker", size: "US W 8", quantity: 1, groups: [] },
      { ...stock[0], type: "Loafer", size: "IT 38", quantity: 1, groups: [] },
      { ...stock[0], type: "Shirt", size: "M", quantity: 1, groups: [] },
      { ...stock[0], type: "Coat", size: null, quantity: 1, groups: [] },
    ];
    const all = selectInventoryShelfRows(shoes, {}, {}, facets);
    expect(
      all.facets.sizes.map((choice) => [choice.value, choice.label]),
    ).toEqual([
      ["@all", "All sizes"],
      ["size:m", "M"],
      ["size:us 8", "US 8"],
      ["size:us 10", "US 10"],
      ["size:us w 8", "US W 8"],
      ["size:it 38", "IT 38"],
      ["size:uk 8", "UK 8"],
      ["@unknown", "No size"],
    ]);
    expect(all.choices.sizeScales).toEqual([
      "US",
      "US W",
      "US M",
      "EU",
      "IT",
      "UK",
    ]);

    const onlyUs8 = selectInventoryShelfRows(
      shoes,
      { size: "size:us 8" },
      {},
      facets,
    );
    expect(onlyUs8.rows).toHaveLength(1);
    expect(onlyUs8.rows[0]?.size).toBe("US 8");

    // Zero-result selected size preserves human label without leaking the `size:` wire prefix.
    const empty = selectInventoryShelfRows(
      shoes,
      { type: "Coat", size: "size:it 38" },
      {},
      facets,
    );
    expect(empty.count).toBe(0);
    expect(empty.facets.sizes).toContainEqual({
      value: "size:it 38",
      label: "IT 38",
      count: 0,
      quantity: 0,
      hex: null,
    });
  });
});
