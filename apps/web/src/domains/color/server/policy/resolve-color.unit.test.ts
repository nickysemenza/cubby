import type { VendorId } from "@cubby/schemas/identifiers";
import {
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import {
  colorBook,
  colorNameKey,
  resolveProductColor,
  unknownColorNames,
  type ProductColorInputs,
} from "./resolve-color";

// SAFETY: the resolver only compares brand ids.
const brand = "brand-a" as VendorId;
const entry = (
  name: string,
  [family, secondaryFamily = null]: [ProductColorFamily, ProductColorFamily?],
  hexes: [string?, string?] = [],
  brandId: VendorId | null = brand,
) => ({
  brandId,
  nameKey: colorNameKey(name),
  family,
  secondaryFamily,
  hex: hexes[0] ?? null,
  secondaryHex: hexes[1] ?? null,
});
const word = (
  name: string,
  families: [ProductColorFamily, ProductColorFamily?],
  ...hexes: [string?, string?]
) => entry(name, families, hexes, null);
const std = standardProductSwatch;

const resolve = (
  rows: ReturnType<typeof entry>[],
  color: string | null,
  own: Partial<ProductColorInputs> = {},
) => {
  const { name: _name, ...fact } = resolveProductColor(colorBook(rows), {
    brandId: brand,
    color,
    colorFamily: null,
    secondaryColorFamily: null,
    colorSwatchHex: null,
    secondaryColorSwatchHex: null,
    ...own,
  });
  return fact;
};

type Fact = ReturnType<typeof resolve>;
type Case = [
  what: string,
  rows: ReturnType<typeof entry>[],
  color: string | null,
  own: Partial<ProductColorInputs>,
  want: Fact,
];
const solid = (
  family: ProductColorFamily,
  hex = std(family),
  from: Fact["from"] = "family",
): Fact => ({ families: [family], hexes: [hex], pattern: "solid", from });
const split = (
  families: ProductColorFamily[],
  hexes = families.map(std),
  from: Fact["from"] = "family",
): Fact => ({ families, hexes, pattern: "split", from });
const undrawn = (
  pattern: "many" | "unknown",
  ...families: ProductColorFamily[]
): Fact => ({ families, hexes: [], pattern, from: null });

const cases: Case[] = [
  [
    "a brand's own shade beats the shared word",
    [
      entry("Storm", ["Blue"], ["#123456"]),
      word("Storm", ["Gray"], "#777777"),
    ],
    "storm",
    {},
    solid("Blue", "#123456", "brand"),
  ],
  [
    "a product's own shade beats both",
    [entry("Storm", ["Blue"], ["#123456"])],
    "Storm",
    { colorFamily: "Red", colorSwatchHex: "#AA0000" },
    solid("Red", "#AA0000", "product"),
  ],
  [
    "a brand without a shade borrows the word's while families agree",
    [entry("Storm", ["Gray"]), word("Storm", ["Gray"], "#777777")],
    "Storm",
    {},
    solid("Gray", "#777777", "word"),
  ],
  [
    "a brand of another family never borrows it",
    [entry("Storm", ["Blue"]), word("Storm", ["Gray"], "#777777")],
    "Storm",
    {},
    solid("Blue"),
  ],
  [
    "an own family borrows the name's shade of that family",
    [entry("Storm", ["Blue"], ["#123456"])],
    "Storm",
    { colorFamily: "Blue" },
    solid("Blue", "#123456", "brand"),
  ],
  [
    "an own family alone states the whole color",
    [],
    "Black / White",
    { colorFamily: "Black" },
    solid("Black"),
  ],
  [
    "an own shade may disagree with its family",
    [],
    "Navy",
    { colorFamily: "Navy", colorSwatchHex: "#FFCC00" },
    solid("Navy", "#FFCC00", "product"),
  ],
  ["grey is gray", [], "Grey", {}, solid("Gray")],
  ["a stock number is ignored", [], "White (11100)", {}, solid("White")],
  ["no name is unknown", [], null, {}, undrawn("unknown")],
  ["a new name is unknown", [], "Playa", {}, undrawn("unknown")],
  [
    "two colors split",
    [],
    "White with Navy",
    {},
    split(["White", "Navy"]),
  ],
  // 6. Each own field applies by itself.
  [
    "a lone own shade on an unknown name",
    [],
    "Playa",
    { colorSwatchHex: "#0000FF" },
    solid("Blue", "#0000FF", "product"),
  ],
  [
    "a lone own shade no family fits",
    [],
    "Playa",
    { colorSwatchHex: "#301010" },
    { ...solid("Red", "#301010", "product"), families: [] },
  ],
  [
    "a lone own shade keeps the name's family",
    [],
    "Navy",
    { colorSwatchHex: "#0000FF" },
    solid("Navy", "#0000FF", "product"),
  ],
  [
    "an own second family beside the name",
    [],
    "Navy",
    { secondaryColorFamily: "White" },
    split(["Navy", "White"]),
  ],
  // 7. Each missing shade is borrowed on its own.
  [
    "Duo takes only its missing White from the word",
    [
      entry("Duo", ["Black", "White"], ["#111111"]),
      word("Duo", ["Black", "White"], "#222222", "#F9F9F9"),
    ],
    "Duo",
    {},
    split(["Black", "White"], ["#111111", "#F9F9F9"], null),
  ],
  // 8. Finishes, at each level and in each part.
  [
    "Matte Black / Gold",
    [],
    "Matte Black / Gold",
    {},
    split(["Black", "Gold"]),
  ],
  [
    "Matte Black / Satin Gold",
    [],
    "Matte Black / Satin Gold",
    {},
    split(["Black", "Gold"]),
  ],
  [
    "the brand's Blue beats a shared Matte Blue",
    [
      entry("Blue", ["Blue"], ["#0A0AAA"]),
      word("Matte Blue", ["Blue"], "#445566"),
    ],
    "Matte Blue",
    {},
    solid("Blue", "#0A0AAA", "brand"),
  ],
  [
    "a brand's Matte Plum borrows shared Plum",
    [entry("Matte Plum", ["Purple"]), word("Plum", ["Purple"], "#5A2A5A")],
    "Matte Plum",
    {},
    solid("Purple", "#5A2A5A", "word"),
  ],
  // 9. Splitting.
  [
    "Pale & Bright stays whole beside Red",
    [entry("Pale & Bright", ["Yellow"], ["#EEDD55"])],
    "Pale & Bright / Red",
    {},
    // 10. Parts from different levels have no single source.
    split(["Yellow", "Red"], ["#EEDD55", std("Red")], null),
  ],
  [
    "Red, Orange, and Blue keeps Blue",
    [],
    "Red, Orange, and Blue",
    {},
    undrawn("many", "Red", "Orange", "Blue"),
  ],
  [
    "a two-color name beside a third is many",
    [entry("Duo", ["Black", "White"])],
    "Duo / Red",
    {},
    undrawn("many", "Black", "White", "Red"),
  ],
  [
    "the same color twice is solid",
    [],
    "Black / Matte Black",
    {},
    solid("Black"),
  ],
  [
    "Black / Playa is not solid Black",
    [],
    "Black / Playa",
    {},
    undrawn("unknown", "Black"),
  ],
  // 12. A person's None.
  [
    "a cleared second color stays cleared",
    [],
    "Black / White",
    { noSecondColor: true },
    solid("Black"),
  ],
  [
    "a cleared color stays cleared",
    [],
    "Black / White",
    { noColor: true },
    undrawn("unknown"),
  ],
];

describe("resolveProductColor", () => {
  it.each(cases)("%s", (_what, rows, color, own, want) => {
    expect(resolve(rows, color, own)).toEqual(want);
  });

  it("shows the name exactly as the product states it", () => {
    const fact = resolveProductColor(colorBook([]), {
      brandId: null,
      color: "Matte Grey (123)",
      colorFamily: null,
      secondaryColorFamily: null,
      colorSwatchHex: null,
      secondaryColorSwatchHex: null,
    });
    expect(fact.name).toBe("Matte Grey (123)");
  });
});

describe("colorNameKey", () => {
  // 11. Settled before any key is stored.
  it("ignores spacing around a separator but not the separator", () => {
    expect(colorNameKey("Black/Gold")).toBe(colorNameKey("Black / Gold"));
    expect(colorNameKey("Black, Gold")).not.toBe(colorNameKey("Black Gold"));
  });
  it("has no key for a name without letters or numbers", () => {
    expect(colorNameKey(" / & ")).toBe("");
  });
});

describe("unknownColorNames", () => {
  it.each<[string, string[]]>([
    ["Matte Playa (11100)", ["Playa"]],
    ["Black / Playa", ["Playa"]],
    ["Salt & Pepper", ["Salt & Pepper"]],
    ["Black / Gold", []],
    ["Clear", []],
    ["11100", []],
  ])("%s", (color, want) => {
    expect(unknownColorNames(colorBook([]), { brandId: brand, color })).toEqual(
      want,
    );
  });
});
