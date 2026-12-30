import type { ProductColorDrawing } from "@cubby/schemas/color";
import { standardProductSwatch } from "@cubby/schemas/product-color";
import { describe, expect, it } from "vite-plus/test";

import {
  drawingFor,
  readDrawingWords,
  segmentsDrawing,
  type DrawingShade,
  type DrawingWords,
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
  it.each<[string, DrawingWords | null]>([
    // clear
    ["Clear", { kind: "clear", colors: [] }],
    ["Clear matte", { kind: "clear", colors: [] }],
    ["Satin Translucent", { kind: "clear", colors: [] }],
    ["Glossy Transparent", { kind: "clear", colors: [] }],
    ["Crystal Clear", { kind: "clear", colors: [] }],
    ["Crystal-Clear Semi-Gloss", { kind: "clear", colors: [] }],
    ["Clear (11100)", { kind: "clear", colors: [] }],
    ["Clear / Translucent", { kind: "clear", colors: [] }],

    // rainbow
    ["Multicolor", { kind: "rainbow", colors: [] }],
    ["Multi", { kind: "rainbow", colors: [] }],
    ["Multi-colored assorted", { kind: "rainbow", colors: [] }],
    ["Multi-Coloured", { kind: "rainbow", colors: [] }],
    ["Assorted", { kind: "rainbow", colors: [] }],
    ["Assorted Colors", { kind: "rainbow", colors: [] }],
    ["Assorted Colours", { kind: "rainbow", colors: [] }],
    ["RGB", { kind: "rainbow", colors: [] }],
    ["RGBW", { kind: "rainbow", colors: [] }],
    ["Tricolor", { kind: "rainbow", colors: [] }],
    ["Tri-Color", { kind: "rainbow", colors: [] }],
    ["Color Varies", { kind: "rainbow", colors: [] }],
    ["Colors Vary", { kind: "rainbow", colors: [] }],
    ["Combo Colors", { kind: "rainbow", colors: [] }],
    ["Color Combo", { kind: "rainbow", colors: [] }],
    ["Matte Rainbow", { kind: "rainbow", colors: [] }],

    // stripe
    ["Mint stripe", { kind: "stripe", colors: ["Mint"] }],
    ["Navy stripes", { kind: "stripe", colors: ["Navy"] }],
    ["Striped Red", { kind: "stripe", colors: ["Red"] }],
    ["Navy / White stripe", { kind: "stripe", colors: ["Navy", "White"] }],
    ["Blue-Grey Pinstripe", { kind: "stripe", colors: ["Blue-Grey"] }],
    ["Pin-Stripe Gray", { kind: "stripe", colors: ["Gray"] }],
    ["Red-stripe", { kind: "stripe", colors: ["Red"] }],
    ["Off-White Stripe Print", { kind: "stripe", colors: ["Off-White"] }],

    // plaid
    ["Red grid", { kind: "plaid", colors: ["Red"] }],
    ["Black plaid", { kind: "plaid", colors: ["Black"] }],
    ["Blue gingham", { kind: "plaid", colors: ["Blue"] }],
    ["Red gingham check", { kind: "plaid", colors: ["Red"] }],
    ["Checkered", { kind: "plaid", colors: [] }],
    [
      "Black and White Checkered",
      { kind: "plaid", colors: ["Black", "White"] },
    ],
    ["Checked Navy", { kind: "plaid", colors: ["Navy"] }],
    ["Red Check", { kind: "plaid", colors: ["Red"] }],
    ["Grey / White Checks", { kind: "plaid", colors: ["Grey", "White"] }],
    ["Red Check Print", { kind: "plaid", colors: ["Red"] }],
    ["Red Check with White", { kind: "plaid", colors: ["Red", "White"] }],

    // dots
    ["Pink with white dots", { kind: "dots", colors: ["Pink", "white"] }],
    ["Pink w/ white dots", { kind: "dots", colors: ["Pink", "white"] }],
    ["White dots on Navy", { kind: "dots", colors: ["White", "Navy"] }],
    ["Red Polka-Dot", { kind: "dots", colors: ["Red"] }],
    ["Black & White Polka Dots", { kind: "dots", colors: ["Black", "White"] }],
    ["Dotted Blue", { kind: "dots", colors: ["Blue"] }],
    ["Polka Dot Print", { kind: "dots", colors: [] }],

    // leopard & snake
    ["Leopard", { kind: "leopard", colors: [] }],
    ["Leopard Print", { kind: "leopard", colors: [] }],
    ["Matte Leopard", { kind: "leopard", colors: [] }],
    ["Pink Leopard", { kind: "leopard", colors: ["Pink"] }],
    ["Snake", { kind: "snake", colors: [] }],
    ["Snake print", { kind: "snake", colors: [] }],
    ["Snakeskin", { kind: "snake", colors: [] }],
    ["Snake-Skin Green", { kind: "snake", colors: ["Green"] }],
    ["Python", { kind: "snake", colors: [] }],
    ["Gray Python Print", { kind: "snake", colors: ["Gray"] }],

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
  ])("%s", (name, want) => {
    expect(readDrawingWords(name)).toEqual(want);
  });

  it("keeps a see-through word beside a print so it stays unknown", () => {
    expect(readDrawingWords("Clear stripe")).toEqual({
      kind: "stripe",
      colors: ["Clear"],
    });
  });
});

describe("drawingFor", () => {
  it.each<
    [
      string,
      DrawingWords,
      (DrawingShade | null | undefined)[],
      ProductColorDrawing | null,
    ]
  >([
    [
      "clear has empty hexes",
      { kind: "clear", colors: [] },
      [],
      { kind: "clear", hexes: [] },
    ],
    [
      "rainbow has empty hexes",
      { kind: "rainbow", colors: [] },
      [],
      { kind: "rainbow", hexes: [] },
    ],
    [
      "one-color print pairs with white",
      { kind: "stripe", colors: ["Mint"] },
      [{ family: "Green", hex: "#9ED9B0" }],
      { kind: "stripe", hexes: ["#9ED9B0", WHITE] },
    ],
    [
      "white print pairs with dark neutral",
      { kind: "plaid", colors: ["White"] },
      [{ family: "White", hex: WHITE }],
      { kind: "plaid", hexes: [WHITE, BLACK] },
    ],
    [
      "cream print pairs with dark neutral",
      { kind: "dots", colors: ["Cream"] },
      [{ family: "Cream", hex: CREAM }],
      { kind: "dots", hexes: [CREAM, BLACK] },
    ],
    [
      "plain hex string detects white/cream via measured family",
      { kind: "stripe", colors: ["Ivory"] },
      [CREAM],
      { kind: "stripe", hexes: [CREAM, BLACK] },
    ],
    [
      "two-color print keeps named shades in order",
      { kind: "dots", colors: ["Pink", "white"] },
      [
        { family: "Pink", hex: PINK },
        { family: "White", hex: WHITE },
      ],
      { kind: "dots", hexes: [PINK, WHITE] },
    ],
    [
      "duplicate shades in a print fall back to default contrast",
      { kind: "dots", colors: ["White", "Matte White"] },
      [
        { family: "White", hex: WHITE },
        { family: "White", hex: WHITE.toLowerCase() },
      ],
      { kind: "dots", hexes: [WHITE, BLACK] },
    ],
    [
      "leopard defaults to tan and brown",
      { kind: "leopard", colors: [] },
      [],
      { kind: "leopard", hexes: [TAN, BROWN] },
    ],
    [
      "snake defaults to tan and brown",
      { kind: "snake", colors: [] },
      [],
      { kind: "snake", hexes: [TAN, BROWN] },
    ],
    [
      "colored leopard uses the named shade plus contrast",
      { kind: "leopard", colors: ["Pink"] },
      [{ family: "Pink", hex: PINK }],
      { kind: "leopard", hexes: [PINK, WHITE] },
    ],
    [
      "two-color snake uses both named shades",
      { kind: "snake", colors: ["Green", "Black"] },
      [
        { family: "Green", hex: GREEN },
        { family: "Black", hex: BLACK },
      ],
      { kind: "snake", hexes: [GREEN, BLACK] },
    ],
    [
      "colorless plaid uses monochrome default",
      { kind: "plaid", colors: [] },
      [],
      { kind: "plaid", hexes: [BLACK, WHITE] },
    ],
    [
      "missing shade makes print unknown",
      { kind: "stripe", colors: ["Playa"] },
      [undefined],
      null,
    ],
    [
      "partially unknown print stays unknown",
      { kind: "dots", colors: ["Pink", "Playa"] },
      [{ family: "Pink", hex: PINK }, undefined],
      null,
    ],
    [
      "fewer shades than named colors stays unknown",
      { kind: "plaid", colors: ["Red", "White"] },
      [{ family: "Red", hex: RED }],
      null,
    ],
  ])("%s", (_what, words, shades, want) => {
    expect(drawingFor(words, shades)).toEqual(want);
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
