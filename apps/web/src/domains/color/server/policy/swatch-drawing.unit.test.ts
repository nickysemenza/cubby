import type { ProductColorDrawing } from "@cubby/schemas/color";
import { standardProductSwatch } from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import {
  drawingFor,
  readDrawingWords,
  segmentsDrawing,
  type DrawingShade,
} from "./swatch-drawing";

const BLACK = standardProductSwatch("Black");
const WHITE = standardProductSwatch("White");
const CREAM = standardProductSwatch("Cream");
const RED = standardProductSwatch("Red");
const GREEN = standardProductSwatch("Green");
const BLUE = standardProductSwatch("Blue");
const NAVY = standardProductSwatch("Navy");
const PINK = standardProductSwatch("Pink");
const ORANGE = standardProductSwatch("Orange");
const TAN = "#D2A565";
const BROWN = "#5B3A22";

describe("readDrawingWords", () => {
  it.each<[name: string, kind: string | null, rest?: string]>([
    ["Clear", "clear", ""],
    ["Clear matte", "clear", ""],
    ["Satin Translucent", "clear", ""],
    ["Glossy Transparent", "clear", ""],
    ["Crystal Clear", "clear", ""],
    ["Crystal-Clear Semi-Gloss", "clear", ""],
    ["Clear (11100)", "clear", ""],
    ["Clear / Translucent", "clear", ""],
    ["Multicolor", "rainbow", ""],
    ["Multi", "rainbow", ""],
    ["Multi-colored assorted", "rainbow", ""],
    ["Multi-Coloured", "rainbow", ""],
    ["Assorted", "rainbow", ""],
    ["Assorted Colors", "rainbow", ""],
    ["Assorted Colours", "rainbow", ""],
    ["RGB", "rainbow", ""],
    ["RGBW", "rainbow", ""],
    ["Tricolor", "rainbow", ""],
    ["Tri-Color", "rainbow", ""],
    ["Color Varies", "rainbow", ""],
    ["Colors Vary", "rainbow", ""],
    ["Combo Colors", "rainbow", ""],
    ["Color Combo", "rainbow", ""],
    ["Matte Rainbow", "rainbow", ""],
    ["Mint stripe", "stripe", "Mint"],
    ["Navy stripes", "stripe", "Navy"],
    ["Striped Red", "stripe", "Red"],
    ["Navy / White stripe", "stripe", "Navy / White"],
    ["Blue-Grey Pinstripe", "stripe", "Blue-Grey"],
    ["Pin-Stripe Gray", "stripe", "Gray"],
    ["Red-stripe", "stripe", "Red"],
    ["Off-White Stripe Print", "stripe", "Off-White"],
    ["Red grid", "plaid", "Red"],
    ["Black plaid", "plaid", "Black"],
    ["Blue gingham", "plaid", "Blue"],
    ["Red gingham check", "plaid", "Red"],
    ["Checkered", "plaid", ""],
    ["Black and White Checkered", "plaid", "Black and White"],
    ["Checked Navy", "plaid", "Navy"],
    ["Red Check", "plaid", "Red"],
    ["Grey / White Checks", "plaid", "Grey / White"],
    ["Red Check Print", "plaid", "Red"],
    ["Red Check with White", "plaid", "Red with White"],
    ["Pink with white dots", "dots", "Pink with white"],
    ["Pink w/ white dots", "dots", "Pink w/ white"],
    ["White dots on Navy", "dots", "White on Navy"],
    ["Red Polka-Dot", "dots", "Red"],
    ["Black & White Polka Dots", "dots", "Black & White"],
    ["Dotted Blue", "dots", "Blue"],
    ["Polka Dot Print", "dots", ""],
    ["Leopard", "leopard", ""],
    ["Leopard Print", "leopard", ""],
    ["Matte Leopard", "leopard", "Matte"],
    ["Pink Leopard", "leopard", "Pink"],
    ["Snake", "snake", ""],
    ["Snake print", "snake", ""],
    ["Snakeskin", "snake", ""],
    ["Snake-Skin Green", "snake", "Green"],
    ["Python", "snake", ""],
    ["Gray Python Print", "snake", "Gray"],
    ["Striped (Playa/White)", "stripe", "(Playa/White)"],
    ["Playa (Stripe)", "stripe", "Playa"],
    ["Gray Pinstripe Mix", "stripe", "Gray"],
    ["Fog & Striped & Ember", "stripe", "Fog & Ember"],

    // near-misses & ordinary names
    ["Check Red", null],
    ["Check-in Red", null],
    ["Check Clear", null],
    ["Multi-tool Black", null],
    ["Multi-pack", null],
    ["Assorted Blue", null],
    ["Clear Blue", null],
    ["Clear and Green", null],
    ["Crystal / Clear", null],
    ["Translucent Red", null],
    ["Matte", null],
    ["Crystal", null],
    ["Clearcoat", null],
    ["Blue Strip", null],
    ["Antidote", null],
    ["Offgrid Gray", null],
    ["Checklist Blue", null],
    ["Black / White / Navy", null],
    ["", null],
    [" / & ", null],
    // a see-through word beside a print stays, so it stays unknown
    ["Clear stripe", "stripe", "Clear"],
  ])("%s", (name, kind, rest) => {
    const words = readDrawingWords(name);
    expect(words?.kind ?? null).toBe(kind);
    expect(words?.rest).toBe(rest);
  });

  it.each([
    ["Snake River Blue", "River Blue"],
    ["Grid Gray / White", "Gray"],
    ["Leopard Print Pink", ""],
    ["Gray Pinstripe Mix", ""],
    ["Striped Red", ""],
    ["White dots on Navy", ""],
    ["Stripe (Playa)", ""],
  ])("%s runs into %j", (name, after) => {
    expect(readDrawingWords(name)?.after).toBe(after);
  });
});

describe("drawingFor", () => {
  it.each<
    [
      string,
      Parameters<typeof drawingFor>[0],
      (DrawingShade | undefined)[],
      ProductColorDrawing | null,
    ]
  >([
    ["clear has empty hexes", "clear", [], { kind: "clear", hexes: [] }],
    ["rainbow has empty hexes", "rainbow", [], { kind: "rainbow", hexes: [] }],
    [
      "one-color print pairs with white",
      "stripe",
      [{ family: "Green", hex: "#9ED9B0" }],
      { kind: "stripe", hexes: ["#9ED9B0", WHITE] },
    ],
    [
      "white print pairs with dark neutral",
      "plaid",
      [{ family: "White", hex: WHITE }],
      { kind: "plaid", hexes: [WHITE, BLACK] },
    ],
    [
      "cream print pairs with dark neutral",
      "dots",
      [{ family: "Cream", hex: CREAM }],
      { kind: "dots", hexes: [CREAM, BLACK] },
    ],
    [
      "two-color print keeps named shades in order",
      "dots",
      [
        { family: "Pink", hex: PINK },
        { family: "White", hex: WHITE },
      ],
      { kind: "dots", hexes: [PINK, WHITE] },
    ],
    [
      "duplicate shades in a print fall back to default contrast",
      "dots",
      [
        { family: "White", hex: WHITE },
        { family: "White", hex: WHITE.toLowerCase() },
      ],
      { kind: "dots", hexes: [WHITE, BLACK] },
    ],
    [
      "leopard defaults to tan and brown",
      "leopard",
      [],
      { kind: "leopard", hexes: [TAN, BROWN] },
    ],
    [
      "snake defaults to tan and brown",
      "snake",
      [],
      { kind: "snake", hexes: [TAN, BROWN] },
    ],
    [
      "colored leopard uses the named shade plus contrast",
      "leopard",
      [{ family: "Pink", hex: PINK }],
      { kind: "leopard", hexes: [PINK, WHITE] },
    ],
    [
      "two-color snake uses both named shades",
      "snake",
      [
        { family: "Green", hex: GREEN },
        { family: "Black", hex: BLACK },
      ],
      { kind: "snake", hexes: [GREEN, BLACK] },
    ],
    [
      "colorless plaid uses monochrome default",
      "plaid",
      [],
      { kind: "plaid", hexes: [BLACK, WHITE] },
    ],
    ["missing shade makes print unknown", "stripe", [undefined], null],
    [
      "partially unknown print stays unknown",
      "dots",
      [{ family: "Pink", hex: PINK }, undefined],
      null,
    ],
  ])("%s", (_what, kind, shades, want) => {
    expect(drawingFor(kind, shades)).toEqual(want);
  });
});

describe("segmentsDrawing", () => {
  it.each<[string, string[], ProductColorDrawing | null]>([
    ["two colors need no segments drawing", [BLACK, WHITE], null],
    [
      "three colors with a duplicate collapse to two",
      [BLACK, WHITE, BLACK.toLowerCase()],
      null,
    ],
    [
      "three distinct colors",
      [BLACK, WHITE, NAVY],
      { kind: "segments", hexes: [BLACK, WHITE, NAVY] },
    ],
    [
      "four distinct colors",
      [WHITE, GREEN, BLUE, NAVY],
      { kind: "segments", hexes: [WHITE, GREEN, BLUE, NAVY] },
    ],
    [
      "five colors keep the first four distinct in order",
      [RED, ORANGE, GREEN, RED, BLUE, NAVY],
      { kind: "segments", hexes: [RED, ORANGE, GREEN, BLUE] },
    ],
  ])("%s", (_what, hexes, want) => {
    expect(segmentsDrawing(hexes)).toEqual(want);
  });
});
