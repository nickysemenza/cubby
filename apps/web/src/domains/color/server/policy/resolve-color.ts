import type { ProductColorFact } from "@cubby/schemas/color";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  productColorFamily,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";

import type { ColorRow } from "~/server/db/tables/color";

import { withoutFinish } from "./finish";

type Shade = Pick<
  ColorRow,
  "family" | "secondaryFamily" | "hex" | "secondaryHex"
>;
type BookRow = Shade & Pick<ColorRow, "brandId" | "nameKey">;

/** Case, accents, spacing and punctuation never make a different color. */
export function colorNameKey(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/\bgrey\b/gu, "gray")
      // A maker's stock number, as in "Ivory White (11100)".
      .replace(/\(\d+\)\s*$/u, "")
      .replace(/[^\p{L}\p{N}/&+]+/gu, " ")
      .trim()
  );
}

/** "Black / Gold" and "white with navy" name two colors at once. */
function colorParts(name: string): string[] {
  return name
    .split(/\s*[/&+,]\s*|\s+(?:with|and)\s+/iu)
    .map((part) => part.trim())
    .filter(Boolean);
}

export interface ColorBook<Row extends BookRow = BookRow> {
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
    brand: (brandId, name) =>
      brandId ? byKey.get(`${brandId}:${colorNameKey(name)}`) : undefined,
    word: (name) => byKey.get(`:${colorNameKey(name)}`),
  };
}

const familyNamed = (name: string) =>
  productColorFamily.options.find(
    (family) => family.toLowerCase() === colorNameKey(name),
  );

type Resolved = Omit<ProductColorFact, "name">;

function shadeFact(
  shade: Shade,
  from: NonNullable<Resolved["from"]>,
  fallback?: Resolved,
): Resolved {
  const families = [
    ...new Set([
      shade.family,
      ...(shade.secondaryFamily ? [shade.secondaryFamily] : []),
    ]),
  ];
  // A shade borrowed from the shared word only holds while both agree on the
  // family; otherwise the family's standard shade is the honest answer.
  const borrowed =
    !shade.hex &&
    fallback?.hexes.length &&
    families.every((family, index) => fallback.families[index] === family) &&
    families.length === fallback.families.length
      ? fallback
      : undefined;
  if (borrowed) return borrowed;
  const hexes = shade.hex
    ? [
        shade.hex,
        ...(shade.secondaryHex
          ? [shade.secondaryHex]
          : shade.secondaryFamily
            ? [standardProductSwatch(shade.secondaryFamily)]
            : []),
      ]
    : families.map(standardProductSwatch);
  return {
    families,
    hexes,
    pattern: hexes.length > 1 ? "split" : "solid",
    from: shade.hex ? from : "family",
  };
}

function resolveName(
  book: ColorBook,
  brandId: VendorId | null,
  name: string,
): Resolved | undefined {
  const wordRow = book.word(name);
  const family = familyNamed(name);
  const word = wordRow
    ? shadeFact(wordRow, "word")
    : family
      ? shadeFact(
          { family, secondaryFamily: null, hex: null, secondaryHex: null },
          "family",
        )
      : undefined;
  const brandRow = book.brand(brandId, name);
  return brandRow ? shadeFact(brandRow, "brand", word) : word;
}

const UNKNOWN: Resolved = {
  families: [],
  hexes: [],
  pattern: "unknown",
  from: null,
};

export interface ProductColorInputs {
  readonly brandId: VendorId | null;
  readonly color: string | null;
  readonly colorFamily: string | null;
  readonly secondaryColorFamily: string | null;
  readonly colorSwatchHex: string | null;
  readonly secondaryColorSwatchHex: string | null;
}

/** What the product's brand and color name say, ignoring its own shade. */
export function resolveNamedColor(
  book: ColorBook,
  { brandId, color }: Pick<ProductColorInputs, "brandId" | "color">,
): Resolved {
  const name = color?.trim();
  if (!name) return UNKNOWN;
  const plain = withoutFinish(name);
  const whole =
    resolveName(book, brandId, name) ??
    (plain && plain !== name ? resolveName(book, brandId, plain) : undefined);
  if (whole) return whole;
  const names = colorParts(name);
  if (names.length < 2) return UNKNOWN;
  const parts = names.flatMap((part) => resolveName(book, brandId, part) ?? []);
  if (!parts.length) return UNKNOWN;
  const families = [...new Set(parts.flatMap((part) => part.families))];
  if (names.length > 2)
    return { families, hexes: [], pattern: "many", from: null };
  const hexes = parts.flatMap((part) => part.hexes.slice(0, 1));
  return {
    families,
    hexes,
    pattern: hexes.length > 1 ? "split" : "solid",
    from: parts[0]!.from,
  };
}

/**
 * The one owner of what color a product is: its own shade, then its brand's
 * color, then the shared word, then the family's standard shade.
 */
export function resolveProductColor(
  book: ColorBook,
  product: ProductColorInputs,
): ProductColorFact {
  const named = resolveNamedColor(book, product);
  const own = productColorFamily.safeParse(product.colorFamily).data;
  const name = product.color?.trim() || null;
  const family: ProductColorFamily | undefined = own ?? named.families[0];
  if (!family || (!own && !product.colorSwatchHex)) return { name, ...named };
  return {
    name,
    ...shadeFact(
      {
        family,
        secondaryFamily:
          productColorFamily.safeParse(product.secondaryColorFamily).data ??
          (own ? null : (named.families[1] ?? null)),
        hex: product.colorSwatchHex,
        secondaryHex: product.secondaryColorSwatchHex,
      },
      "product",
      named,
    ),
  };
}
