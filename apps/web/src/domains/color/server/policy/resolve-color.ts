import type { ProductColorFact } from "@cubby/schemas/color";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  measuredProductColorFamily,
  productColorFamily,
  productSwatchHex,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";

import type { ColorRow } from "~/server/db/tables/color";

import { isSurfaceFinishOnly, withoutFinish } from "./finish";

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
    .replace(/\(\d+\)\s*$/u, "")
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

/**
 * Trailing part words ("Yellow Lid") and effect words ("Green Gradations")
 * describe a part or pattern, not which color it is.
 */
const TRAILING_DESCRIPTORS =
  /\s+(?:lids?|covers?|box(?:es)?|frames?|handles?|lens(?:es)?|trims?|bases?|caps?|bod(?:y|ies)|straps?|gradations?|gradients?|ombr(?:[eé]|e\u0301)s?)$/iu;

function withoutTrailingWord(name: string): string {
  let current = name.trim();
  while (true) {
    const next = current.replace(TRAILING_DESCRIPTORS, "").trim();
    if (next === current || !colorNameKey(next)) return current;
    current = next;
  }
}

const hasDanglingSeparator = (text: string) => /^[/&+,]|[/&+,]$/u.test(text);

const isBracketCode = (text: string) =>
  /^#?\d+$/u.test(text.trim()) || /^[\p{Lu}\d-]{1,5}$/u.test(text.trim());

const familyNamed = (name: string) =>
  productColorFamily.options.find(
    (family) => family.toLowerCase() === colorNameKey(name),
  );

/**
 * The name as written, then without finishes, trailing part/effect words, or
 * bracketed notes, keeping exact stored names first and never collapsing across
 * a separator (e.g. "Clear / Green").
 */
function spellings(name: string): string[] {
  const candidates: string[] = [name];
  const addNormalized = (text: string) => {
    const noFinish = withoutFinishOutsideBrackets(text);
    const noTrailing = withoutTrailingWord(text);
    for (const next of [
      text,
      noFinish,
      noTrailing,
      withoutFinishOutsideBrackets(noTrailing),
      withoutTrailingWord(noFinish),
    ]) {
      if (next && !hasDanglingSeparator(next)) candidates.push(next);
    }
  };
  addNormalized(name);
  const bracketed = splitBrackets(name);
  if (bracketed) {
    const unwrapped = colorNameKey(bracketed.outside)
      ? bracketed.outside
      : bracketed.insides.length === 1
        ? bracketed.insides[0]!
        : "";
    if (unwrapped && !hasDanglingSeparator(unwrapped)) addNormalized(unwrapped);
  }
  const seen = new Set<string>();
  return candidates.filter((spelling) => {
    const key = colorNameKey(spelling);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The entries one whole name reaches, nearest first: the brand's, then the
 * shared word's. The first says what color it is.
 */
export function colorRowsFor<Row extends BookRow>(
  book: ColorBook<Row>,
  brandId: VendorId | null,
  name: string,
): Row[] {
  const names = spellings(name);
  return [
    ...names.map((spelling) => book.brand(brandId, spelling)),
    ...names.map((spelling) => book.word(spelling)),
  ].flatMap((row) => row ?? []);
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

/** "Pale & Bright / Red" is two colors when a brand sells "Pale & Bright". */
const SEPARATORS = [
  /\s*\/\s*/u,
  /\s*,\s*(?:and|with)\s+|\s*[&+,]\s*|\s+(?:and|with|on)\s+/iu,
];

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
  const bracketed = splitBrackets(name);
  if (bracketed) {
    if (colorNameKey(bracketed.outside)) {
      const outsideParts = nameParts(book, brandId, bracketed.outside);
      if (
        outsideParts.some(
          (part) => part.shade || /\p{L}/u.test(colorNameKey(part.name)),
        )
      )
        return outsideParts;
      const meaningfulInsides = bracketed.insides.filter(
        (inside) =>
          !isBracketCode(inside) || wholeNameShade(book, brandId, inside),
      );
      return meaningfulInsides.length
        ? meaningfulInsides.flatMap((inside) =>
            nameParts(book, brandId, inside),
          )
        : outsideParts;
    }
    return bracketed.insides.flatMap((inside) =>
      nameParts(book, brandId, inside),
    );
  }
  if (isSurfaceFinishOnly(withoutTrailingWord(name))) return [];
  return [{ name, shade: undefined }];
}

const splitName = (
  book: ColorBook,
  brandId: VendorId | null,
  color: string | null,
): NamePart[] =>
  color && colorNameKey(color)
    ? nameParts(book, brandId, color.trim().replace(/\sw\/\s*/giu, " with "))
    : [];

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
  return shadesFact(splitName(book, brandId, color).map(({ shade }) => shade));
}

/** The first color a name states: "Olive" of "Olive / White". */
export const mainColorName = (
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): string | null => splitName(book, brandId, color)[0]?.name ?? null;

/** A color name without its finish, trailing part/effect word, or bracketed note. */
export function plainColorName(name: string): string {
  const bracketed = splitBrackets(name);
  const unwrapped = bracketed
    ? colorNameKey(bracketed.outside)
      ? bracketed.outside
      : bracketed.insides.join(" / ")
    : name;
  return withoutTrailingWord(withoutFinish(withoutTrailingWord(unwrapped)))
    .replace(/\s*\(\d+\)\s*$/u, "")
    .replace(/^[\s/&+,]+|[\s/&+,]+$/gu, "");
}

/** The family of a name that is one color as a whole, never of a split one. */
export const wholeNameFamily = (
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
): ProductColorFamily | null =>
  wholeNameShade(book, brandId, name)?.family ?? null;

/** "Salt & Pepper" is one color; "Fog / Ember" is always two. */
const maySayOneColor = (color: string) => {
  const bracketed = splitBrackets(color);
  const text =
    bracketed && colorNameKey(bracketed.outside) ? bracketed.outside : color;
  return /&|\band\b/iu.test(text) && !/[/+,]|\b(?:with|on)\b/iu.test(text);
};

/**
 * The names nobody has described yet, each to be asked about once: "Black /
 * Playa" needs only Playa. A finish or a stock number alone is not a color.
 */
export function unknownColorNames(
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): string[] {
  const parts = splitName(book, brandId, color);
  const unknown = parts.filter(({ shade }) => !shade);
  if (!color || unknown.length === 0) return [];
  const names =
    unknown.length === parts.length && parts.length > 1 && maySayOneColor(color)
      ? [color]
      : unknown.map(({ name }) => name);
  return [
    ...new Map(
      names
        .map(plainColorName)
        .filter((name) => /\p{L}/u.test(colorNameKey(name)))
        .map((name) => [colorNameKey(name), name]),
    ).values(),
  ];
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
  const named = noColor ? [] : splitName(book, product.brandId, product.color);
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
