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

function shadesFact(shades: readonly Shade[], complete = true): Resolved {
  const distinct = shades.filter(
    (shade, index) =>
      shades.findIndex(
        (other) => other.family === shade.family && other.hex === shade.hex,
      ) === index,
  );
  const families = [...new Set(distinct.flatMap(({ family }) => family ?? []))];
  if (!complete || distinct.length === 0)
    return { families, hexes: [], pattern: "unknown", from: null };
  if (distinct.length > 2)
    return { families, hexes: [], pattern: "many", from: null };
  const [first, second] = distinct;
  return {
    families,
    hexes: distinct.map(({ hex }) => hex),
    pattern: second ? "split" : "solid",
    from: !second || second.from === first!.from ? first!.from : null,
  };
}

/** What the product's brand and color name say, ignoring its own shade. */
export function resolveNamedColor(
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): Resolved {
  const parts = splitName(book, brandId, color);
  return shadesFact(
    parts.flatMap(({ shade }) => shade ?? []),
    parts.every(({ shade }) => shade),
  );
}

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
  /** A person said the product has no color, or no second one. */
  readonly noColor?: boolean;
  readonly noSecondColor?: boolean;
}

/**
 * The product's own family and shade over what its name says. An own family
 * states the whole color, so only a product without one keeps the name's
 * second color.
 */
function ownShades(
  product: ProductColorInputs,
  named: readonly Shade[],
): Shade[] {
  const family = productColorFamily.safeParse(product.colorFamily).data;
  const second = productColorFamily.safeParse(
    product.secondaryColorFamily,
  ).data;
  const hex = productSwatchHex.safeParse(product.colorSwatchHex).data;
  const [namedFirst, ...namedRest] = named;
  const first: Shade | undefined = hex
    ? {
        family: family ?? namedFirst?.family ?? measuredProductColorFamily(hex),
        hex,
        from: "product",
      }
    : family
      ? shadeOf(family, named)
      : namedFirst;
  return [
    ...(first ? [first] : []),
    ...(second
      ? [shadeOf(second, named)]
      : family || product.noSecondColor
        ? []
        : namedRest),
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
  const own =
    product.colorFamily ??
    product.secondaryColorFamily ??
    product.colorSwatchHex;
  // No main color is no color, whatever second one was left behind.
  if (product.noColor && !product.colorFamily && !product.colorSwatchHex)
    return { name, ...shadesFact([]) };
  if (!own && !product.noSecondColor)
    return { name, ...resolveNamedColor(book, product) };
  const parts = splitName(book, product.brandId, product.color);
  return {
    name,
    ...shadesFact(
      ownShades(
        product,
        product.noColor ? [] : parts.flatMap(({ shade }) => shade ?? []),
      ),
      // An unknown second color stays unknown until something replaces it.
      Boolean(own) || parts.every(({ shade }) => shade),
    ),
  };
}
