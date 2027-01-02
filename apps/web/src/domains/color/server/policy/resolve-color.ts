import type { ProductColorFact } from "@cubby/schemas/color";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  measuredProductColorFamily,
  productColorFamily,
  productSwatchHex,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { minBy, uniqBy } from "es-toolkit";

import type { ColorRow } from "~/server/db/tables/color";

import { isSurfaceFinishOnly, withoutFinish } from "./finish";
import {
  drawingFor,
  isOnlyDrawingWords,
  readDrawingWords,
  segmentsDrawing,
  type DrawingWords,
} from "./swatch-drawing";

type BookRow = Pick<ColorRow, "family" | "hex" | "brandId" | "nameKey">;

/**
 * Case, accents, spacing and punctuation never make a different color. The
 * separators stay, tight: `Black/Gold` is `Black / Gold`, and neither is the
 * single color `Black Gold`.
 */
export function colorNameKey(name: string): string {
  const key = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\bgrey\b/gu, "gray")
    // A maker's stock number, as in "Ivory White (11100)".
    .replace(/(?:\(\d+\)[\s-]*)+$/u, "")
    .replace(/['’]/gu, "")
    .replace(/[^\p{L}\p{N}/&+,]+/gu, " ")
    .replace(/\s*([/&+,])\s*/gu, "$1")
    .replace(/^[/&+, ]+|[/&+, ]+$/gu, "");
  return /[\p{L}\p{N}]/u.test(key) ? key : "";
}

export interface ColorBook<Row extends BookRow = BookRow> {
  readonly rows: readonly Row[];
  brand(brandId: VendorId | null, name: string): Row | undefined;
  word(name: string): Row | undefined;
}

export function colorBook<Row extends BookRow>(
  rows: readonly Row[],
): ColorBook<Row> {
  const byKey = new Map(
    rows.map((row) => [`${row.brandId ?? ""}:${row.nameKey}`, row]),
  );
  return {
    rows,
    brand: (brandId, name) =>
      brandId ? byKey.get(`${brandId}:${colorNameKey(name)}`) : undefined,
    word: (name) => byKey.get(`:${colorNameKey(name)}`),
  };
}

const CLOSE_BRACKET: Readonly<Record<string, string>> = { "(": ")", "[": "]" };

/** Top-level balanced `(...)` and `[...]` spans `[start, end)` in `text`. */
function bracketSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  const stack: { close: string; start: number }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const close = CLOSE_BRACKET[ch];
    if (close) {
      stack.push({ close, start: i });
      continue;
    }
    const top = stack.at(-1);
    if (top && ch === top.close) {
      stack.pop();
      if (stack.length === 0) spans.push([top.start, i + 1]);
    }
  }
  return spans;
}

/** Split `text` on `separator`, never inside balanced `(...)` or `[...]`. */
function splitOutsideBrackets(text: string, separator: RegExp): string[] {
  const spans = bracketSpans(text);
  const matcher = new RegExp(
    separator.source,
    separator.flags.includes("g") ? separator.flags : `${separator.flags}g`,
  );
  const parts: string[] = [];
  let from = 0;
  for (const match of text.matchAll(matcher)) {
    const at = match.index;
    const end = at + match[0].length;
    if (spans.some(([start, stop]) => at < stop && end > start)) continue;
    parts.push(text.slice(from, at));
    from = end;
  }
  parts.push(text.slice(from));
  return parts;
}

function splitBrackets(text: string): {
  outside: string;
  insides: string[];
} | null {
  const spans = bracketSpans(text);
  if (!spans.length) return null;
  let outside = "";
  let cursor = 0;
  const insides: string[] = [];
  for (const [start, end] of spans) {
    outside += `${text.slice(cursor, start)} `;
    insides.push(text.slice(start + 1, end - 1).trim());
    cursor = end;
  }
  outside = `${outside}${text.slice(cursor)}`.replace(/\s+/gu, " ").trim();
  return { outside, insides: insides.filter((inside) => colorNameKey(inside)) };
}

/** Drop finish words only outside brackets so "(Matte Black)" stays intact. */
function withoutFinishOutsideBrackets(name: string): string {
  const spans = bracketSpans(name);
  if (!spans.length) return withoutFinish(name);
  let out = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    out += ` ${withoutFinish(name.slice(cursor, start))} ${name.slice(start, end)}`;
    cursor = end;
  }
  out += ` ${withoutFinish(name.slice(cursor))}`;
  return out.replace(/\s+/gu, " ").trim();
}

/** Words for a part ("Yellow Lid") or an effect ("Green Gradations"). */
const DESCRIPTORS =
  "(?:lids?|covers?|box(?:es)?|frames?|handles?|lens(?:es)?|trims?|bases?|caps?|bod(?:y|ies)|straps?|gradations?|gradients?|ombr(?:[eé]|e\\u0301)s?)";
const TRAILING_DESCRIPTOR = new RegExp(`\\s+${DESCRIPTORS}[\\s-]*$`, "iu");
const EVERY_DESCRIPTOR = new RegExp(
  `(?<![\\p{L}\\p{N}])${DESCRIPTORS}(?![\\p{L}\\p{N}])`,
  "giu",
);

function withoutTrailingWord(name: string): string {
  let current = name.trim();
  while (true) {
    const next = current.replace(TRAILING_DESCRIPTOR, "").trim();
    if (next === current || !colorNameKey(next)) return current;
    current = next;
  }
}

/** "Matte" and "Lid" say how a thing looks or which part, never a color. */
function statesNoColor(text: string): boolean {
  const rest = text.replace(EVERY_DESCRIPTOR, " ");
  return (
    colorNameKey(text) !== "" &&
    (colorNameKey(rest) === "" || isSurfaceFinishOnly(rest))
  );
}

const familyNamed = (name: string) =>
  productColorFamily.options.find(
    (family) => family.toLowerCase() === colorNameKey(name),
  );

/** A maker's code, as in "Espresso (EP)", unless it is a color: "(RED)". */
const isBracketCode = (text: string) =>
  !familyNamed(text) &&
  /^(?:#?[\d-]+|\p{Lu}{1,3}|(?=.*\d)[\p{Lu}\d-]{1,6})$/u.test(text);

/** The text outside the brackets when it states a color, else what they hold. */
function unbracketed(name: string): string[] {
  const split = splitBrackets(name);
  if (!split) return [name];
  const { outside, insides } = split;
  if (/\p{L}/u.test(colorNameKey(outside)) && !statesNoColor(outside))
    return [outside];
  const colors = insides.filter((inside) => !isBracketCode(inside));
  if (colors.length) return colors;
  return colorNameKey(outside) ? [outside] : insides;
}

/** "Pale & Bright / Red" is two colors when a brand sells "Pale & Bright". */
const SEPARATORS = [
  /\s*\/\s*/u,
  /\s*,\s*(?:and|with)\s+|\s*[&+,]\s*|\s+(?:and|with|on)\s+|-(?:and|with|on)-/iu,
];
const ANY_SEPARATOR = SEPARATORS.map(({ source }) => source).join("|");

/** The texts that separators put side by side. */
const splitText = (text: string) =>
  splitOutsideBrackets(text, new RegExp(ANY_SEPARATOR, "iu"))
    .map((part) => part.trim())
    .filter((part) => colorNameKey(part));

/** Distinct respellings, never one that lost a side of "Clear / Green". */
const respellings = (name: string, others: readonly string[]) => {
  const count = splitText(name).length;
  return uniqBy(
    [
      name,
      ...others.filter((other) => splitText(other).length === count),
    ].filter((spelling) => colorNameKey(spelling)),
    colorNameKey,
  );
};

/** The name as written, then without its finish ("Matte Black" is black). */
const writtenSpellings = (name: string) =>
  respellings(name, [withoutFinishOutsideBrackets(name)]);

/**
 * Every spelling that means the same color, nearest first: as written, then
 * without a part or effect word, then without a bracketed note.
 */
function spellings(name: string): string[] {
  const inner = splitText(name).length === 1 ? unbracketed(name) : [];
  return respellings(
    name,
    [name, ...(inner.length === 1 ? inner : [])].flatMap((text) => {
      const noFinish = withoutFinishOutsideBrackets(text);
      const noPart = withoutTrailingWord(text);
      return [
        text,
        noFinish,
        noPart,
        withoutFinishOutsideBrackets(noPart),
        withoutTrailingWord(noFinish),
      ];
    }),
  );
}

/**
 * The entries one whole name reaches, nearest first: the brand's, then the
 * shared word's. The first says what color it is. An entry for the name as
 * written comes before any for a name without its part word or note.
 */
export function colorRowsFor<Row extends BookRow>(
  book: ColorBook<Row>,
  brandId: VendorId | null,
  name: string,
): Row[] {
  const written = writtenSpellings(name);
  const writtenSet = new Set(written);
  const rest = spellings(name).filter((spelling) => !writtenSet.has(spelling));
  const rows = [written, rest].flatMap((names) => [
    ...names.map((spelling) => book.brand(brandId, spelling)),
    ...names.map((spelling) => book.word(spelling)),
  ]);
  return [...new Set(rows.flatMap((row) => row ?? []))];
}

type Level = NonNullable<ProductColorFact["from"]>;
interface Shade {
  family: ProductColorFamily | null;
  hex: string;
  from: Level;
}

const standardShade = (family: ProductColorFamily): Shade => ({
  family,
  hex: standardProductSwatch(family),
  from: "family",
});

/** The nearest shade of one family: a blue is never drawn as a green. */
const shadeOf = (
  family: ProductColorFamily,
  nearest: readonly Shade[],
): Shade =>
  nearest.find((shade) => shade.family === family) ?? standardShade(family);

/**
 * One whole name is one shade. An entry without its own borrows the next
 * entry's of the same family, so a brand's color can lean on the shared word.
 */
function wholeNameShade(
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
): Shade | undefined {
  const rows = colorRowsFor(book, brandId, name);
  const family =
    rows[0]?.family ?? spellings(name).map(familyNamed).find(Boolean);
  return (
    family &&
    shadeOf(
      family,
      rows.flatMap((row): Shade[] =>
        row.hex
          ? [
              {
                family: row.family,
                hex: row.hex,
                from: row.brandId ? "brand" : "word",
              },
            ]
          : [],
      ),
    )
  );
}

interface NamePart {
  name: string;
  shade: Shade | undefined;
}

function nameParts(
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
  separators = SEPARATORS,
): NamePart[] {
  const shade = wholeNameShade(book, brandId, name);
  if (shade) return [{ name, shade }];
  const [separator, ...finer] = separators;
  if (separator) {
    const pieces = splitOutsideBrackets(name, separator)
      .map((part) => part.trim())
      .filter((part) => colorNameKey(part));
    if (pieces.length > 1)
      return pieces.flatMap((part) => nameParts(book, brandId, part, finer));
    return nameParts(book, brandId, pieces[0] ?? name, finer);
  }
  const inner = unbracketed(name);
  if (inner.length !== 1 || inner[0] !== name)
    return inner.flatMap((text) => nameParts(book, brandId, text));
  return statesNoColor(name) ? [] : [{ name, shade: undefined }];
}

const LEADING_SEPARATOR = new RegExp(`^(?:${ANY_SEPARATOR})`, "iu");
const TRAILING_SEPARATOR = new RegExp(`(?:${ANY_SEPARATOR})$`, "iu");

/**
 * The text without parts at either end that state no color, so "Salt & Pepper
 * & Matte" is looked up and asked about as "Salt & Pepper".
 */
function statedText(
  book: ColorBook,
  brandId: VendorId | null,
  color: string,
): string {
  const says = (part: string) =>
    !statesNoColor(part) || wholeNameShade(book, brandId, part);
  let text = color.trim().replace(/\sw\/\s*/giu, " with ");
  while (true) {
    const parts = splitOutsideBrackets(text, new RegExp(ANY_SEPARATOR, "iu"));
    if (parts.length < 2) return text;
    const [first, last] = [parts[0]!, parts.at(-1)!];
    if (!says(last))
      text = text
        .slice(0, text.length - last.length)
        .replace(TRAILING_SEPARATOR, "")
        .trim();
    else if (!says(first))
      text = text.slice(first.length).replace(LEADING_SEPARATOR, "").trim();
    else return text;
  }
}

function splitName(
  book: ColorBook,
  brandId: VendorId | null,
  color: string | null,
): NamePart[] {
  if (!color || !colorNameKey(color)) return [];
  const shade = wholeNameShade(book, brandId, color);
  return shade
    ? [{ name: color.trim(), shade }]
    : nameParts(book, brandId, statedText(book, brandId, color));
}

/**
 * The colors a name states, and the print, see-through or multicolor word
 * around them. A name with an entry of its own is that color, never a print,
 * and "Snake River Blue" is a print only if "River Blue" is a known color.
 */
function readName(
  book: ColorBook,
  brandId: VendorId | null,
  color: string | null,
): { words: DrawingWords | null; parts: NamePart[] } {
  const words =
    color && !wholeNameShade(book, brandId, color)
      ? readDrawingWords(color)
      : null;
  if (words) {
    const parts = splitName(book, brandId, words.rest);
    const mayBeMakerName = words.after && !statesNoColor(words.after);
    // Every part, not only the words after the print: a color learned for one
    // part must never change how the rest of the name is read.
    if (!mayBeMakerName || parts.every(({ shade }) => shade))
      return { words, parts };
  }
  return { words: null, parts: splitName(book, brandId, color) };
}

type Resolved = Omit<ProductColorFact, "name">;

/** One entry per part, in order; a part nobody can place is undefined. */
function shadesFact(parts: readonly (Shade | undefined)[]): Resolved {
  const shades = parts.flatMap((shade) => shade ?? []);
  const families = [...new Set(shades.flatMap(({ family }) => family ?? []))];
  const undrawn = { families, hexes: [], from: null };
  if (shades.length < parts.length || !shades.length)
    return { ...undrawn, pattern: "unknown" };
  const distinct = shades.filter(
    (shade, index) =>
      shades.findIndex(
        (other) => other.family === shade.family && other.hex === shade.hex,
      ) === index,
  );
  if (distinct.length > 2) return { ...undrawn, pattern: "many" };
  const { from } = shades[0]!;
  return {
    families,
    hexes: distinct.map(({ hex }) => hex),
    pattern: distinct.length === 2 ? "split" : "solid",
    from: shades.every((shade) => shade.from === from) ? from : null,
  };
}

/** What the product's brand and color name say, ignoring its own shade. */
export function resolveNamedColor(
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): Resolved {
  const { words, parts } = readName(book, brandId, color);
  const shades = parts.map(({ shade }) => shade);
  const fact = shadesFact(shades);
  const drawing = words
    ? drawingFor(words.kind, shades)
    : fact.pattern === "many"
      ? segmentsDrawing(shades.flatMap((shade) => shade?.hex ?? []))
      : null;
  return drawing ? { ...fact, drawing } : fact;
}

/** The first color a name states: "Olive" of "Olive / White", else its text. */
export const mainColorName = (
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): string | null =>
  readName(book, brandId, color).parts[0]?.name ?? (color?.trim() || null);

/**
 * A color name without its finish, part word or bracketed note: its shortest
 * spelling, so a color stored under it is found again from the full name.
 */
export const plainColorName = (name: string): string =>
  (minBy(spellings(name), (spelling) => colorNameKey(spelling).length) ?? "")
    .replace(/(?:[\s-]*\(\d+\))+[\s-]*$/u, "")
    .replace(/^[\s/&+,:-]+|[\s/&+,:-]+$/gu, "");

/** The family of a name that is one color as a whole, never of a split one. */
export const wholeNameFamily = (
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
): ProductColorFamily | null =>
  wholeNameShade(book, brandId, name)?.family ?? null;

/**
 * Something is left to describe once every finish and part word is gone.
 * "Multicolor" and "Stripes" are drawn, never one shade.
 */
const canAskAbout = (name: string) => {
  const rest = withoutFinish(name);
  return (
    /\p{L}/u.test(colorNameKey(rest)) &&
    !statesNoColor(rest) &&
    // As written too: "Crystal Clear" is only "Crystal" without its finish.
    ![name, withoutTrailingWord(name), plainColorName(name)].some(
      isOnlyDrawingWords,
    )
  );
};

/**
 * "Salt & Pepper" is one color; "Fog / Ember" is always two. A finish may sit
 * around the whole name; one inside it, as in "Fog & Matte Ember", splits it.
 */
const maySayOneColor = (text: string) => {
  const pieces = splitText(text);
  const last = pieces.length - 1;
  return (
    pieces.length > 1 &&
    !/[/+,]|\b(?:with|on)\b/iu.test(text) &&
    pieces.every(
      (piece, index) =>
        canAskAbout(piece) &&
        // "(Fog) and (Ember)" lists two notes.
        !/^[([]/u.test(piece) &&
        (index === 0 || piece.startsWith(withoutFinish(piece))) &&
        (index === last ||
          (piece.endsWith(withoutFinish(piece)) &&
            plainColorName(piece) === withoutFinish(piece))),
    )
  );
};

/**
 * The names nobody has described yet, each to be asked about once: "Black /
 * Playa" needs only Playa. A finish, a part or a stock number is not a color.
 */
export function unknownColorNames(
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): string[] {
  const { words, parts } = readName(book, brandId, color);
  const unknown = parts.filter(({ shade }) => !shade);
  if (!color || unknown.length === 0) return [];
  const text = statedText(book, brandId, color);
  const names =
    !words && unknown.length === parts.length && maySayOneColor(text)
      ? [text]
      : unknown.map(({ name }) => name).filter(canAskAbout);
  return uniqBy(names.map(plainColorName), colorNameKey);
}

export interface ProductColorInputs {
  readonly brandId: VendorId | null;
  readonly color: string | null;
  readonly colorFamily: string | null;
  readonly secondaryColorFamily: string | null;
  readonly colorSwatchHex: string | null;
  /**
   * A person said the product has no color, or no second one. An own family
   * answers the first, so then it says nothing.
   */
  readonly noColor?: boolean;
  readonly noSecondColor?: boolean;
}

/**
 * The product's own family and shade over what each part of its name says. An
 * own family states the whole color, so only a product without one keeps the
 * name's second color.
 */
function ownShades(
  product: ProductColorInputs,
  named: readonly (Shade | undefined)[],
): (Shade | undefined)[] {
  const family = productColorFamily.safeParse(product.colorFamily).data;
  const second = productColorFamily.safeParse(
    product.secondaryColorFamily,
  ).data;
  const hex = productSwatchHex.safeParse(product.colorSwatchHex).data;
  const known = named.flatMap((shade) => shade ?? []);
  const main: (Shade | undefined)[] = hex
    ? [
        {
          family: family ?? named[0]?.family ?? measuredProductColorFamily(hex),
          hex,
          from: "product",
        },
      ]
    : family
      ? [shadeOf(family, known)]
      : named.slice(0, 1);
  return [
    ...main,
    ...(second
      ? [shadeOf(second, known)]
      : family || product.noSecondColor
        ? []
        : named.slice(1)),
  ];
}

/**
 * The one owner of what color a product is: its own shade, then its brand's
 * color, then the shared word, then the family's standard shade.
 */
export function resolveProductColor(
  book: ColorBook,
  product: ProductColorInputs,
): ProductColorFact {
  const name = product.color?.trim() || null;
  const noColor = product.noColor && !product.colorFamily;
  // No main color is no color, whatever second one was left behind.
  if (noColor && !product.colorSwatchHex) return { name, ...shadesFact([]) };
  const named = noColor
    ? []
    : readName(book, product.brandId, product.color).parts;
  // "No second color" changes nothing about a "Leopard" or a "Pink Leopard".
  const ownsColor =
    product.colorFamily ||
    product.secondaryColorFamily ||
    product.colorSwatchHex ||
    (product.noSecondColor && named.length > 1);
  if (!ownsColor) return { name, ...resolveNamedColor(book, product) };
  return {
    name,
    ...shadesFact(
      ownShades(
        product,
        named.map(({ shade }) => shade),
      ),
    ),
  };
}
