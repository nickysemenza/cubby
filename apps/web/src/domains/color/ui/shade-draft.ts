import type {
  ColorFamilyShade,
  ColorRecord,
  ProductColorFact,
  ProductColorOut,
} from "@cubby/schemas/color";
import type { ProductColorFamily } from "@cubby/schemas/product-color";

type Shades = Pick<ProductColorFact, "families" | "hexes" | "pattern">;
type SavedShade =
  | Pick<ColorRecord, "family" | "hex">
  | NonNullable<ProductColorOut["own"]>;

export const NO_SHADE: Shades = {
  families: [],
  hexes: [],
  pattern: "unknown",
};

/** What the editor's fields hold; a blank shade falls back when drawn. */
export interface ShadeDraft {
  family: ProductColorFamily | null;
  /** Only one product's own shade has a second color; a color never does. */
  secondaryFamily: ProductColorFamily | null;
  shade: string;
}

/** Seed from what is saved, else from what the color resolves to today. */
export function shadeDraft(saved: SavedShade | null, fact: Shades): ShadeDraft {
  const [first = null, second = null] = fact.families;
  const savedSecond =
    saved && "secondaryFamily" in saved ? saved.secondaryFamily : null;
  return {
    family: saved?.family ?? first,
    secondaryFamily: saved?.family ? savedSecond : (savedSecond ?? second),
    shade: saved?.hex?.toUpperCase() ?? "",
  };
}

/** `#RRGGBB` for a typed shade, null when blank, undefined when unreadable. */
export function parseShade(text: string): string | null | undefined {
  const digits = text.trim().replace(/^#/u, "").toUpperCase();
  if (!digits) return null;
  if (/^[\dA-F]{3}$/u.test(digits)) return `#${digits.replace(/./gu, "$&$&")}`;
  return /^[\dA-F]{6}$/u.test(digits) ? `#${digits}` : undefined;
}

/** The draft as it would be saved and drawn, with what stops it. */
export function readShadeDraft(
  { family, secondaryFamily, shade }: ShadeDraft,
  palette: readonly ColorFamilyShade[],
  /** What a blank shade falls back to while the families still agree. */
  fallback: Shades,
) {
  const hex = parseShade(shade);
  const families = [family, secondaryFamily].flatMap((value) => value ?? []);
  const standard = families.flatMap(
    (value) => palette.find((entry) => entry.family === value)?.hex ?? [],
  );
  const agrees =
    fallback.hexes.length > 0 && families.join() === fallback.families.join();
  const blank = agrees ? fallback.hexes : standard;
  const hexes = hex ? [hex, ...standard.slice(1)] : blank;
  return {
    value:
      family && hex !== undefined ? { family, secondaryFamily, hex } : null,
    error: hex === undefined ? "Use a hex shade like #7A2036." : undefined,
    preview: {
      pattern:
        (["unknown", "solid", "split"] as const)[hexes.length] ?? "split",
      hexes,
    },
  };
}
