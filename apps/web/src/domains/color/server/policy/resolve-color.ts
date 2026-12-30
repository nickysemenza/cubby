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

import { withoutFinish } from "./finish";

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

const familyNamed = (name: string) =>
  productColorFamily.options.find(
    (family) => family.toLowerCase() === colorNameKey(name),
  );

/** The name as written, then without its finish ("Matte Black" is black). */
const spellings = (name: string) =>
  [name, withoutFinish(name)].filter(
    (spelling, index, all) =>
      colorNameKey(spelling) && all.indexOf(spelling) === index,
  );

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
  /\s*,\s*(?:and|with)\s+|\s*[&+,]\s*|\s+(?:and|with)\s+/iu,
];

function nameParts(
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
  separators = SEPARATORS,
): NamePart[] {
  const shade = wholeNameShade(book, brandId, name);
  const [separator, ...finer] = separators;
  if (shade || !separator) return [{ name, shade }];
  return name
    .split(separator)
    .filter((part) => colorNameKey(part))
    .flatMap((part) => nameParts(book, brandId, part.trim(), finer));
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

/** A color name without its finish or the maker's stock number. */
export const plainColorName = (name: string) =>
  withoutFinish(name)
    .replace(/\s*\(\d+\)\s*$/u, "")
    .replace(/^[\s/&+,]+|[\s/&+,]+$/gu, "");

/** The family of a name that is one color as a whole, never of a split one. */
export const wholeNameFamily = (
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
): ProductColorFamily | null =>
  wholeNameShade(book, brandId, name)?.family ?? null;

/** "Salt & Pepper" is one color; "Fog / Ember" is always two. */
const maySayOneColor = (color: string) =>
  /&|\band\b/iu.test(color) && !/[/+,]|\bwith\b/iu.test(color);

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
    unknown.length === parts.length && maySayOneColor(color)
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
