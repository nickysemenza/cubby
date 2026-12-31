import { z } from "zod";

const colorSwatches = {
  Black: "#242428",
  Gray: "#808087",
  White: "#F5F5F3",
  Cream: "#F4E7CE",
  Beige: "#CBB79B",
  Brown: "#815434",
  Red: "#B9323B",
  Orange: "#D77332",
  Yellow: "#E4BC39",
  Green: "#50804C",
  Blue: "#4779AB",
  Navy: "#273C60",
  Purple: "#78539B",
  Pink: "#CF7596",
  Gold: "#B69542",
  Silver: "#A7A9AD",
} as const;

export const productColorFamily = z.enum(
  Object.keys(colorSwatches) as [
    keyof typeof colorSwatches,
    ...(keyof typeof colorSwatches)[],
  ],
);
export type ProductColorFamily = z.infer<typeof productColorFamily>;
export const productSwatchHex = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);

/** A swatch that needs more than one or two flat shades. */
export const productColorDrawing = z
  .object({
    /** `clear`, `rainbow` and the prints name what to draw; `segments` lists three or four shades. */
    kind: z.enum([
      "clear",
      "rainbow",
      "segments",
      "stripe",
      "plaid",
      "dots",
      "leopard",
      "snake",
    ]),
    /** Shades to draw with, the main one first. Empty for `clear` and `rainbow`. */
    hexes: z.array(productSwatchHex).max(4),
  })
  .meta({ id: "ProductColorDrawing" });
export type ProductColorDrawing = z.infer<typeof productColorDrawing>;

/** The finished color every client draws (ADR 0040). */
export const productColorFact = z
  .object({
    /** The product's own color text, shown exactly as stored. */
    name: z.string().nullable(),
    /** Families to filter and group by; the first is the main one. */
    families: z.array(productColorFamily),
    /** `solid` draws one shade, `split` two; `many` and `unknown` draw none. */
    pattern: z.enum(["solid", "split", "many", "unknown"]),
    hexes: z.array(productSwatchHex).max(2),
    /** Replaces `pattern` and `hexes` when set. Older apps draw those instead. */
    drawing: productColorDrawing.nullish(),
    /** Which level supplied the shade. */
    from: z.enum(["product", "brand", "word", "family"]).nullable(),
  })
  .meta({ id: "ProductColorFact" });
export type ProductColorFact = z.infer<typeof productColorFact>;

/** The shade a family draws when nothing more exact is known. */
export const standardProductSwatch = (family: ProductColorFamily): string =>
  colorSwatches[family];

/** The shade beside a family's name; null when the text is not a family. */
export function familySwatch(name: string): string | null {
  const family = productColorFamily.safeParse(name).data;
  return family ? standardProductSwatch(family) : null;
}

const nearbyPairs = [
  ["Black", "Gray"],
  ["Black", "Navy"],
  ["Gray", "Silver"],
  ["White", "Cream"],
  ["White", "Silver"],
  ["Cream", "Beige"],
  ["Beige", "Brown"],
  ["Brown", "Orange"],
  ["Brown", "Gold"],
  ["Red", "Orange"],
  ["Red", "Pink"],
  ["Pink", "Purple"],
  ["Orange", "Yellow"],
  ["Yellow", "Gold"],
  ["Yellow", "Green"],
  ["Blue", "Navy"],
  ["Blue", "Green"],
  ["Blue", "Purple"],
] as const satisfies readonly (readonly [
  ProductColorFamily,
  ProductColorFamily,
])[];

/** Other families to offer only when the member asks to broaden the filter. */
export function nearbyProductColors(color: string): string[] {
  return nearbyPairs.flatMap(([first, second]) =>
    color === first ? [second] : color === second ? [first] : [],
  );
}

/** Pixel shade agreement is intentionally strict around dark, washed-out and
 * metallic shades. An RGB sample cannot establish a metallic finish. */
export function measuredProductColorFamily(
  hex: string,
): ProductColorFamily | null {
  if (!productSwatchHex.safeParse(hex).success) return null;
  const rgb = [1, 3, 5].map(
    (offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255,
  );
  const [red, green, blue] = rgb as [number, number, number];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const chroma = max - min;
  if (max <= 0.21 && chroma <= 0.065) return "Black";
  if (chroma <= 0.035)
    return min >= 0.83 ? "White" : max >= 0.29 ? "Gray" : null;
  if (max < 0.19) return null;
  const hue =
    (60 *
      (max === red
        ? (green - blue) / chroma
        : max === green
          ? (blue - red) / chroma + 2
          : (red - green) / chroma + 4) +
      360) %
    360;
  if (max < 0.42) {
    if (hue >= 192 && hue <= 248 && chroma >= 0.13) return "Navy";
    if (hue >= 14 && hue <= 47 && chroma >= 0.12) return "Brown";
    return null;
  }
  if (chroma < 0.1 && (hue < 26 || hue > 68)) return null;
  if (hue >= 26 && hue <= 68) {
    if (max >= 0.87 && chroma < 0.22) return "Cream";
    if (max >= 0.59 && chroma < 0.25) return "Beige";
    if (max < 0.62) return "Brown";
  }
  if (hue < 15 || hue >= 345)
    return max >= 0.65 && chroma < 0.52 ? "Pink" : "Red";
  if (hue < 48) return "Orange";
  if (hue < 69) return "Yellow";
  if (hue < 173) return "Green";
  if (hue >= 185 && hue < 250) return "Blue";
  if (hue >= 260 && hue < 310) return "Purple";
  if (hue >= 315 && max >= 0.58) return "Pink";
  return null;
}

export function agreeingProductSwatch(
  color: string | null | undefined,
  hex: string | null | undefined,
): string | null {
  const family = productColorFamily.safeParse(color);
  if (!family.success) return null;
  return hex && measuredProductColorFamily(hex) === family.data
    ? hex.toUpperCase()
    : colorSwatches[family.data];
}
