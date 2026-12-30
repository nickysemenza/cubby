import type { ProductColorDrawing } from "@cubby/schemas/color";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import {
  colorBook,
  colorNameKey,
  plainColorName,
  resolveProductColor,
  unknownColorNames,
  type ProductColorInputs,
} from "./resolve-color";

// SAFETY: the resolver only compares brand ids.
const brand = "brand-a" as VendorId;
const entry = (
  name: string,
  family: ProductColorFamily,
  hex: string | null = null,
  brandId: VendorId | null = brand,
) => ({ brandId, nameKey: colorNameKey(name), family, hex });
const word = (name: string, family: ProductColorFamily, hex?: string) =>
  entry(name, family, hex, null);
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
const drawn = (
  fact: Fact,
  kind: ProductColorDrawing["kind"],
  ...hexes: string[]
): Fact => ({ ...fact, drawing: { kind, hexes } });

const cases: Case[] = [
  [
    "a brand's own shade beats the shared word",
    [entry("Storm", "Blue", "#123456"), word("Storm", "Gray", "#777777")],
    "storm",
    {},
    solid("Blue", "#123456", "brand"),
  ],
  [
    "a product's own shade beats both",
    [entry("Storm", "Blue", "#123456")],
    "Storm",
    { colorFamily: "Red", colorSwatchHex: "#AA0000" },
    solid("Red", "#AA0000", "product"),
  ],
  [
    "a brand without a shade borrows the word's while families agree",
    [entry("Storm", "Gray"), word("Storm", "Gray", "#777777")],
    "Storm",
    {},
    solid("Gray", "#777777", "word"),
  ],
  [
    "a brand of another family never borrows it",
    [entry("Storm", "Blue"), word("Storm", "Gray", "#777777")],
    "Storm",
    {},
    solid("Blue"),
  ],
  [
    "an own family borrows the name's shade of that family",
    [entry("Storm", "Blue", "#123456")],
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
  ["two colors split", [], "White with Navy", {}, split(["White", "Navy"])],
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
  [
    "an own second family takes the name's shade of that family",
    [entry("Chalk", "White", "#F9F9F9")],
    "Navy / Chalk",
    { colorFamily: "Black", secondaryColorFamily: "White" },
    split(["Black", "White"], [std("Black"), "#F9F9F9"], null),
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
    [entry("Blue", "Blue", "#0A0AAA"), word("Matte Blue", "Blue", "#445566")],
    "Matte Blue",
    {},
    solid("Blue", "#0A0AAA", "brand"),
  ],
  [
    "a brand's Matte Plum borrows shared Plum",
    [entry("Matte Plum", "Purple"), word("Plum", "Purple", "#5A2A5A")],
    "Matte Plum",
    {},
    solid("Purple", "#5A2A5A", "word"),
  ],
  // 9. Splitting.
  [
    "Pale & Bright stays whole beside Red",
    [entry("Pale & Bright", "Yellow", "#EEDD55")],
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
    drawn(
      undrawn("many", "Red", "Orange", "Blue"),
      "segments",
      std("Red"),
      std("Orange"),
      std("Blue"),
    ),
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
  [
    "a cleared second color never stands in for an unknown first",
    [],
    "Playa / Gold",
    { noSecondColor: true },
    undrawn("unknown"),
  ],
  [
    "a lone own shade leaves the unknown second half unknown",
    [],
    "Black / Playa",
    { colorSwatchHex: "#101010" },
    undrawn("unknown", "Black"),
  ],
  [
    "a lone own shade is the first half's",
    [],
    "Playa / Gold",
    { colorSwatchHex: "#0000FF" },
    split(["Blue", "Gold"], ["#0000FF", std("Gold")], null),
  ],
  // 11. A held family is a color, so the brand's shade of it still counts.
  [
    "a held own family keeps the name's shade of that family",
    [entry("Tide", "Blue", "#123ABC")],
    "Tide",
    { colorFamily: "Blue", noColor: true },
    solid("Blue", "#123ABC", "brand"),
  ],
  // 15. One shade from two places has no single source.
  [
    "a brand and a word with the same shade",
    [entry("Fog", "Gray", "#777777"), word("Storm", "Gray", "#777777")],
    "Fog / Storm",
    {},
    { ...solid("Gray", "#777777"), from: null },
  ],
  [
    "no color, with a second family left behind",
    [],
    "Navy",
    { noColor: true, secondaryColorFamily: "White" },
    undrawn("unknown"),
  ],
  // Splitting on " on ", finish-only parts, see-through, brackets, parts & gradations.
  [
    "Black on White splits",
    [],
    "Black on White",
    {},
    split(["Black", "White"]),
  ],
  ["words containing on never split", [], "Lemon", {}, undrawn("unknown")],
  ["finish-only part is dropped", [], "Gloss, White", {}, solid("White")],
  [
    "finish-only part beside and is dropped",
    [],
    "Gloss and White",
    {},
    solid("White"),
  ],
  [
    "finish-only part beside two colors is dropped",
    [],
    "Matte / Black / White",
    {},
    split(["Black", "White"]),
  ],
  [
    "stored finish word entry wins over dropping",
    [entry("Eggshell", "Cream", "#F5EFE0")],
    "Eggshell, Black",
    {},
    split(["Cream", "Black"], ["#F5EFE0", std("Black")], null),
  ],
  ["lone Matte stays unknown", [], "Matte", {}, undrawn("unknown")],
  ["Clear is see-through", [], "Clear", {}, drawn(undrawn("unknown"), "clear")],
  [
    "a described Clear keeps its own shade",
    [word("Clear", "Blue", "#DDEEFF")],
    "Clear",
    {},
    solid("Blue", "#DDEEFF", "word"),
  ],
  ["Assorted", [], "Assorted", {}, drawn(undrawn("unknown"), "rainbow")],
  [
    "a stripe draws the brand's shade over white",
    [entry("Playa", "Beige", "#D8C4A0")],
    "Playa Stripe",
    {},
    drawn(
      solid("Beige", "#D8C4A0", "brand"),
      "stripe",
      "#D8C4A0",
      std("White"),
    ),
  ],
  [
    "dots draw both named colors",
    [],
    "Pink with white dots",
    {},
    drawn(split(["Pink", "White"]), "dots", std("Pink"), std("White")),
  ],
  [
    "a stripe of an unknown color stays unknown",
    [],
    "Playa Stripe",
    {},
    undrawn("unknown"),
  ],
  [
    "a maker's color named after a print is that color",
    [entry("Snake River Blue", "Blue", "#335577")],
    "Snake River Blue",
    {},
    solid("Blue", "#335577", "brand"),
  ],
  [
    "a maker's name that starts with a print word is not a print until known",
    [],
    "Snake River Blue",
    {},
    undrawn("unknown"),
  ],
  [
    "a print word before a known color is a print",
    [],
    "Python Green",
    {},
    drawn(solid("Green"), "snake", std("Green"), std("White")),
  ],
  [
    "a print draws a stored name that holds a separator",
    [word("Salt & Pepper", "Gray", "#8A8A8A")],
    "Salt & Pepper Stripe",
    {},
    drawn(solid("Gray", "#8A8A8A", "word"), "stripe", "#8A8A8A", std("White")),
  ],
  [
    "two prints at once stay unknown",
    [],
    "Dots & Stripes",
    {},
    undrawn("unknown"),
  ],
  [
    "no second color keeps a print that names no color",
    [],
    "Leopard",
    { noSecondColor: true },
    drawn(undrawn("unknown"), "leopard", "#D2A565", "#5B3A22"),
  ],
  [
    "no second color keeps a one-color print",
    [],
    "Pink Leopard",
    { noSecondColor: true },
    drawn(solid("Pink"), "leopard", std("Pink"), std("White")),
  ],
  [
    "a product's own family beats the print",
    [],
    "Leopard",
    { colorFamily: "Brown" },
    solid("Brown"),
  ],
  [
    "Clear and Green stays unknown (see-through not dropped)",
    [],
    "Clear and Green",
    {},
    undrawn("unknown", "Green"),
  ],
  [
    "Translucent and Green stays unknown",
    [],
    "Translucent and Green",
    {},
    undrawn("unknown", "Green"),
  ],
  [
    "Transparent / Blue stays unknown",
    [],
    "Transparent / Blue",
    {},
    undrawn("unknown", "Blue"),
  ],
  [
    "Clear, Green stays unknown",
    [],
    "Clear, Green",
    {},
    undrawn("unknown", "Green"),
  ],
  [
    "Clear Green without separator stays green",
    [],
    "Clear Green",
    {},
    solid("Green"),
  ],
  [
    "brackets never split inside: Grey Lens (Blue/Black Frame)",
    [],
    "Grey Lens (Blue/Black Frame)",
    {},
    solid("Gray"),
  ],
  [
    "brackets use outside color when known: Anthracite (Matte Black)",
    [word("Anthracite", "Gray", "#383E42")],
    "Anthracite (Matte Black)",
    {},
    solid("Gray", "#383E42", "word"),
  ],
  [
    "brackets stay unknown when outside is unknown: Anthracite (Matte Black)",
    [],
    "Anthracite (Matte Black)",
    {},
    undrawn("unknown"),
  ],
  [
    "bracketed code ignored when base name is known: Espresso (EP)",
    [entry("Espresso", "Brown", "#3B2F2F")],
    "Espresso (EP)",
    {},
    solid("Brown", "#3B2F2F", "brand"),
  ],
  [
    "stored full bracketed entry wins: Espresso (EP)",
    [
      entry("Espresso (EP)", "Brown", "#4A2C2A"),
      entry("Espresso", "Gray", "#777777"),
    ],
    "Espresso (EP)",
    {},
    solid("Brown", "#4A2C2A", "brand"),
  ],
  [
    "stored full bracketed entry resolves: Architectural White (RW)",
    [entry("Architectural White (RW)", "White", "#F4F4F0")],
    "Architectural White (RW)",
    {},
    solid("White", "#F4F4F0", "brand"),
  ],
  [
    "nothing outside brackets reads inside: (RED)",
    [],
    "(RED)",
    {},
    solid("Red"),
  ],
  [
    "bracketed color beside another: (RED) / Black",
    [],
    "(RED) / Black",
    {},
    split(["Red", "Black"]),
  ],
  [
    "finish-only outside brackets reads inside: Matte (Black)",
    [],
    "Matte (Black)",
    {},
    solid("Black"),
  ],
  [
    "stock number outside brackets reads inside: 001 (Black)",
    [],
    "001 (Black)",
    {},
    solid("Black"),
  ],
  [
    "finish outside and code inside stays unknown: Matte (EP)",
    [],
    "Matte (EP)",
    {},
    undrawn("unknown"),
  ],
  ["trailing part word: Yellow Lid", [], "Yellow Lid", {}, solid("Yellow")],
  [
    "Black with Yellow Lid splits without stored entry",
    [],
    "Black with Yellow Lid",
    {},
    split(["Black", "Yellow"]),
  ],
  [
    "stored full part entry wins over stripped color",
    [entry("Yellow Lid", "Gold", "#E0B000")],
    "Yellow Lid",
    {},
    solid("Gold", "#E0B000", "brand"),
  ],
  [
    "all trailing part words strip when words remain",
    [],
    "Blue Cover / Green Box",
    {},
    split(["Blue", "Green"]),
  ],
  [
    "more trailing part words: frame, handle, trim, base, cap, body, strap",
    [],
    "Black Frame on White Trim",
    {},
    split(["Black", "White"]),
  ],
  ["Brown Base strips base", [], "Brown Base", {}, solid("Brown")],
  ["Navy Cap strips cap", [], "Navy Cap", {}, solid("Navy")],
  ["Pink Body strips body", [], "Pink Body", {}, solid("Pink")],
  ["Orange Strap strips strap", [], "Orange Strap", {}, solid("Orange")],
  ["Red Handle strips handle", [], "Red Handle", {}, solid("Red")],
  ["lone part word is not stripped", [], "Lid", {}, undrawn("unknown")],
  [
    "Black with Clear Lid keeps Clear unplaced",
    [],
    "Black with Clear Lid",
    {},
    undrawn("unknown", "Black"),
  ],
  ["Green Gradations", [], "Green Gradations", {}, solid("Green")],
  ["Red Gradations", [], "Red Gradations", {}, solid("Red")],
  ["Blue Gradation", [], "Blue Gradation", {}, solid("Blue")],
  ["Yellow Gradient", [], "Yellow Gradient", {}, solid("Yellow")],
  ["Purple Ombre", [], "Purple Ombre", {}, solid("Purple")],
  ["Pink Ombré", [], "Pink Ombré", {}, solid("Pink")],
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
    ["Matte Salt & Pepper", ["Salt & Pepper"]],
    ["Fog / Ember", ["Fog", "Ember"]],
    ["Black / Gold", []],
    ["Clear", []],
    ["Matte", []],
    ["Leopard", []],
    ["Multicolor", []],
    ["Playa Stripe", ["Playa"]],
    ["Striped (Playa/White)", ["Playa"]],
    ["Striped Playa", ["Playa"]],
    ["Playa & Ember Stripe", ["Playa", "Ember"]],
    ["Snake River Blue", ["Snake River Blue"]],
    ["Python Green", []],
    ["Pinstripe Gray Mix", []],
    ["Gray Check Mix", []],
    ["Check Print Playa", ["Playa"]],
    ["Striped: Playa", ["Playa"]],
    ["Crystal Clear / Playa", ["Playa"]],
    ["Crystal Clear Stripe", []],
    ["Black with Crystal Clear Lid", []],
    ["Black Check (123) (456)", []],
    ["Playa / Striped: Ember", ["Playa", "Ember"]],
    ["Multicolor Stripe", []],
    ["Multicolor / Playa", ["Playa"]],
    ["Dots & Stripes", []],
    ["Snake Stripe", []],
    ["Stripe Lid / Playa", ["Playa"]],
    ["Glossy Fog & Matte Ember", ["Fog", "Ember"]],
    ["Fog Matte & Ember", ["Fog", "Ember"]],
    ["Fog & Ember Matte", ["Fog & Ember"]],
    ["Clear and Green", []],
    ["Gloss, White", []],
    ["Gloss, Playa", ["Playa"]],
    ["Black on White", []],
    ["Playa on Ember", ["Playa", "Ember"]],
    ["Lemon", ["Lemon"]],
    ["Anthracite (Matte Black)", ["Anthracite"]],
    ["Grey Lens (Blue/Black Frame)", []],
    ["Teal Lens (Blue/Black Frame)", ["Teal"]],
    ["Espresso (EP)", ["Espresso"]],
    ["(RED)", []],
    ["(Playa)", ["Playa"]],
    ["Matte (EP)", []],
    ["Yellow Lid", []],
    ["Black with Yellow Lid", []],
    ["Black with Clear Lid", []],
    ["Teal Handle", ["Teal"]],
    ["Lid", []],
    ["Black with Lid", []],
    ["Yellow Lid/Cover", []],
    ["Lid (Playa)", ["Playa"]],
    ["001 (TEAL)", ["TEAL"]],
    ["Playa Lid & Ember Box", ["Playa", "Ember"]],
    ["Playa & Ember & Matte", ["Playa & Ember"]],
    ["(Playa) & (Ember)", ["Playa", "Ember"]],
    ["(Playa) and (Ember)", ["Playa", "Ember"]],
    ["Playa and (Ember)", ["Playa", "Ember"]],
    ["Playa and Clear", ["Playa"]],
    ["Clear and Clear", []],
    ["Playa & Matte & Ember", ["Playa", "Ember"]],
    ["001 (Playa) & Ember", ["Playa", "Ember"]],
    ["Lid (Playa) & Ember", ["Playa", "Ember"]],
    ["Green Gradations", []],
    ["Playa Gradient", ["Playa"]],
    ["Ombre", []],
    ["11100", []],
  ])("%s", (color, want) => {
    expect(unknownColorNames(colorBook([]), { brandId: brand, color })).toEqual(
      want,
    );
  });

  // An answer stored where the next lookup misses it is asked for forever.
  it.each([
    "Playa & Ember & Matte",
    "Matte & Salt & Pepper",
    "Salt & Pepper & Matte Lid",
    "Salt & Pepper & Clear",
    "(Playa) & (Ember)",
    "Playa Lid & Ember Box",
    "Playa and Ember (Matte Frame)",
    "Matte Playa Lid (EP)",
    "Playa (Ember/Fog) / Storm Lens",
    "Satin, Playa on Ember",
    "Striped (Playa/White)",
    "Matte Playa & Ember Stripe",
    "Playa, Striped, and Ember",
    "Playa-and-Ember Plaid",
    "Snake River Blue",
    "Snake River Lid / Playa",
    "Playa Snake River Print & Ember",
    "Playa Dots & Stripes",
    "Glossy Fog & Matte Ember",
    "Playa & Ember (123) (456)",
    "Dark Plaid Playa / Playa",
    "Snake Playa / Snake Ember / Playa",
  ])("asks about %s once", (color) => {
    const input = { brandId: brand, color };
    const asked = unknownColorNames(colorBook([]), input);
    expect(asked).not.toEqual([]);
    const learned = colorBook(asked.map((name) => entry(name, "Blue")));
    expect(unknownColorNames(learned, input)).toEqual([]);
  });
});

describe("plainColorName", () => {
  it.each([
    ["Matte Playa Lid", "Playa"],
    ["Matte Salt & Pepper", "Salt & Pepper"],
    ["Fog (Matte Black)", "Fog"],
    ["Clear / Green", "Clear / Green"],
    ["(Red) / Black", "(Red) / Black"],
    ["(Red) and (Black)", "(Red) and (Black)"],
    ["Playa / (Black)", "Playa / (Black)"],
  ])("%s", (name, want) => {
    expect(plainColorName(name)).toBe(want);
  });
});

describe("colorRowsFor", () => {
  it("prefers a shared entry for the whole name to a brand's shorter one", () => {
    expect(
      resolve(
        [word("Yellow Lid", "Gold"), entry("Yellow", "Orange")],
        "Yellow Lid",
      ),
    ).toEqual(solid("Gold"));
  });
});
