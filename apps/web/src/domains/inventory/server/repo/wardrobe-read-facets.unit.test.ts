import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { WardrobeItem } from "@cubby/schemas/wardrobe";
import { describe, expect, it } from "vite-plus/test";

import {
  legacyWardrobeColor,
  legacyWardrobeType,
  selectWardrobeRows,
  wardrobeTextFilter,
} from "./wardrobe-read-facets";

const firstMaker = {
  id: parseShortcodeFor("vendor", "VEN-2222"),
  name: "Example Studio",
};
const secondMaker = {
  id: parseShortcodeFor("vendor", "VEN-3333"),
  name: "Sample Works",
};

const unmarked = {
  tailoringCount: 0,
  discardCount: 0,
  bothCount: 0,
  fitNotes: null,
  reminder: null,
};

type FacetItem = Pick<
  WardrobeItem,
  | "maker"
  | "type"
  | "colorFamily"
  | "secondaryColorFamily"
  | "quantity"
  | "care"
>;
const stock = [
  {
    maker: firstMaker,
    type: "Shirt",
    colorFamily: "Black",
    secondaryColorFamily: "White",
    quantity: 4,
    care: { ...unmarked, tailoringCount: 3, discardCount: 2, bothCount: 1 },
  },
  {
    maker: firstMaker,
    type: "Shirt",
    colorFamily: "Navy",
    secondaryColorFamily: null,
    quantity: 1,
    care: unmarked,
  },
  {
    maker: secondMaker,
    type: "Shirt",
    colorFamily: "Black",
    secondaryColorFamily: null,
    quantity: 2,
    care: { ...unmarked, discardCount: 1 },
  },
] satisfies FacetItem[];

describe("wardrobe legacy descriptors", () => {
  it("accepts only exact canonical color names after normalization", () => {
    expect(legacyWardrobeColor(" nAvY ")).toBe("Navy");
    expect(legacyWardrobeColor("Midnight Navy")).toBeUndefined();
    expect(legacyWardrobeColor("Black / White")).toBeUndefined();
  });

  it("accepts exact singular and plural categories for controlled types", () => {
    expect(legacyWardrobeType(" SHIRT ")).toBe("Shirt");
    expect(legacyWardrobeType("T-shirts")).toBe("T-shirt");
    expect(legacyWardrobeType("dresses")).toBe("Dress");
    expect(legacyWardrobeType("Tops")).toBeUndefined();
    expect(legacyWardrobeType("Casual shirts")).toBeUndefined();
    expect(legacyWardrobeType("Shirts & blouses")).toBeUndefined();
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
  } satisfies Parameters<ReturnType<typeof wardrobeTextFilter>>[0];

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
    (text) => expect(wardrobeTextFilter(text)(garment)).toBe(true),
  );

  it.each(["q.field", "q field", "qfield"])(
    "finds a stored joined maker with %s",
    (text) =>
      expect(
        wardrobeTextFilter(text)({
          ...garment,
          maker: { ...garment.maker, name: "QField" },
        }),
      ).toBe(true),
  );

  it.each(["navy", "raincoat", "coat", "fieldwork", "ield", "q", "l shirt"])(
    "keeps %s outside current matches",
    (text) => expect(wardrobeTextFilter(text)(garment)).toBe(false),
  );

  it("searches legacy colorway and taxonomy until the member intentionally clears those fields", () => {
    const legacy = {
      ...garment,
      type: null,
      colorFamily: null,
      secondaryColorFamily: null,
    };
    expect(wardrobeTextFilter("navy coat")(legacy)).toBe(true);
    expect(
      wardrobeTextFilter("navy")(legacy, {
        primaryColor: true,
        secondaryColor: false,
        type: false,
      }),
    ).toBe(false);
    expect(
      wardrobeTextFilter("coat")(legacy, {
        primaryColor: false,
        secondaryColor: false,
        type: true,
      }),
    ).toBe(false);
  });

  it("can join a garment term with an initial without matching all shirts", () => {
    const tShirt = { ...garment, type: "T-shirt" as const };
    expect(wardrobeTextFilter("t shirt")(tShirt)).toBe(true);
    expect(wardrobeTextFilter("t-shi")(tShirt)).toBe(true);
    expect(wardrobeTextFilter("t-shirt")(garment)).toBe(false);
  });

  it.each([
    ["Short Sleeve Crew", "short sleeve", "Canvas Shorts", "shorts"],
    ["Tight Knit Crew", "tight knit", "Opaque Tights", "tights"],
  ])(
    "preserves adjectives in %s and removes stale plural types",
    (title, text, staleTitle, staleType) => {
      const tShirt = { ...garment, title, type: "T-shirt" as const };
      expect(wardrobeTextFilter(text)(tShirt)).toBe(true);
      expect(
        wardrobeTextFilter(staleType)({ ...tShirt, title: staleTitle }),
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
      expect(wardrobeTextFilter(text)(skirt)).toBe(true);
    for (const text of ["dress", "dresses"])
      expect(wardrobeTextFilter(text)(skirt)).toBe(false);
  });
});

describe("wardrobe facets", () => {
  it("replaces one filter at a time and counts physical pieces under an active marker", () => {
    const result = selectWardrobeRows(
      stock,
      {
        maker: firstMaker.id,
        color: "Black",
        action: "discard",
      },
      firstMaker.name,
    );
    expect(result.rows).toEqual([stock[0]]);
    expect([result.count, result.quantity]).toEqual([1, 2]);
    expect(result.facets.colors).toEqual([
      { value: "@all", label: "All colors", count: 1, quantity: 2 },
      { value: "Black", label: "Black", count: 1, quantity: 2 },
      { value: "White", label: "White", count: 1, quantity: 2 },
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
      result.facets.actions.map(({ value, count, quantity }) => [
        value,
        count,
        quantity,
      ]),
    ).toEqual([
      ["@all", 1, 4],
      ["tailoring", 1, 3],
      ["discard", 1, 2],
    ]);
  });

  it("keeps selected zero-count choices and widens color only on request", () => {
    const input = { maker: firstMaker.id, color: "Gray" as const };
    const exact = selectWardrobeRows(stock, input, firstMaker.name);
    expect(exact.count).toBe(0);
    expect(exact.facets.colors).toContainEqual({
      value: "Gray",
      label: "Gray",
      count: 0,
      quantity: 0,
    });
    expect(exact.facets.makers).toContainEqual({
      value: firstMaker.id,
      label: firstMaker.name,
      count: 0,
      quantity: 0,
    });
    const nearby = selectWardrobeRows(
      stock,
      { ...input, includeNearbyColors: true },
      firstMaker.name,
    );
    expect(nearby.rows).toEqual([stock[0]]);
    expect(nearby.facets.colors).toContainEqual({
      value: "Gray",
      label: "Gray",
      count: 1,
      quantity: 4,
    });
  });
});
