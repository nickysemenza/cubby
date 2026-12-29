import pluralize from "pluralize";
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

export const garmentColorFamily = z.enum(
  Object.keys(colorSwatches) as [
    keyof typeof colorSwatches,
    ...(keyof typeof colorSwatches)[],
  ],
);
export type GarmentColorFamily = z.infer<typeof garmentColorFamily>;
export const garmentSwatchHex = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);

const typeTerms = {
  "T-shirt": ["tee", "shirt", "top"],
  Shirt: ["top"],
  Blouse: ["shirt", "top"],
  "Polo shirt": ["polo", "shirt", "top"],
  "Tank top": ["tank", "sleeveless top", "shirt", "top"],
  "Spaghetti-strap tank": [
    "camisole",
    "cami",
    "tank",
    "tank top",
    "shirt",
    "top",
  ],
  "Crop top": ["shirt", "top"],
  Sweater: ["pullover", "knitwear", "top"],
  Cardigan: ["sweater", "knitwear", "top"],
  Sweatshirt: ["top"],
  Hoodie: ["hooded sweatshirt", "sweatshirt", "top"],
  Vest: ["top"],
  Blazer: ["jacket", "outerwear"],
  Jacket: ["outerwear"],
  Coat: ["outerwear"],
  Raincoat: ["coat", "jacket", "outerwear"],
  Dress: [],
  Jumpsuit: [],
  Romper: [],
  Jeans: ["denim", "pants", "trousers", "bottoms"],
  Pants: ["trousers", "bottoms"],
  Leggings: ["pants", "bottoms"],
  Shorts: ["bottoms"],
  Skirt: ["bottoms"],
  Skort: ["skirt", "shorts", "bottoms"],
  Swimwear: ["swimsuit", "bathing suit"],
  Underwear: [],
  Bra: ["underwear"],
  Socks: ["hosiery"],
  Tights: ["hosiery"],
  Pajamas: ["sleepwear", "pyjamas"],
  Sneaker: ["shoe", "footwear", "trainer", "sneakers"],
  Boot: ["shoe", "footwear", "boots"],
  Sandal: ["shoe", "footwear", "sandals"],
  "Flip-flop": ["sandal", "shoe", "footwear", "flip flops"],
  Loafer: ["shoe", "footwear"],
  Flat: ["shoe", "footwear"],
  Heel: ["shoe", "footwear"],
  Slipper: ["shoe", "footwear"],
  Hat: ["headwear"],
  Scarf: ["accessory"],
  Belt: ["accessory"],
  Gloves: ["accessory"],
} as const;

export const garmentType = z.enum(
  Object.keys(typeTerms) as [
    keyof typeof typeTerms,
    ...(keyof typeof typeTerms)[],
  ],
);

export function garmentSearchTerms(type: string | null): string[] {
  const parsed = garmentType.safeParse(type);
  return parsed.success ? [parsed.data, ...typeTerms[parsed.data]] : [];
}

export function garmentTermForms(term: string): string[] {
  return [...new Set([term, pluralize.singular(term), pluralize.plural(term)])];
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
  GarmentColorFamily,
  GarmentColorFamily,
])[];

/** Other families to offer only when the member asks to broaden the filter. */
export function nearbyGarmentColors(color: string): string[] {
  return nearbyPairs.flatMap(([first, second]) =>
    color === first ? [second] : color === second ? [first] : [],
  );
}

/** Pixel shade agreement is intentionally strict around dark, washed-out and
 * metallic shades. An RGB sample cannot establish a metallic finish. */
export function measuredGarmentColorFamily(
  hex: string,
): GarmentColorFamily | null {
  if (!garmentSwatchHex.safeParse(hex).success) return null;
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

export function agreeingGarmentSwatch(
  color: string | null | undefined,
  hex: string | null | undefined,
): string | null {
  const family = garmentColorFamily.safeParse(color);
  if (!family.success) return null;
  return hex && measuredGarmentColorFamily(hex) === family.data
    ? hex.toUpperCase()
    : colorSwatches[family.data];
}
