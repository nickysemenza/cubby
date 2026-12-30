import type {
  ColorFamilyShade,
  ColorRecord,
  ProductColorFact,
  ProductColorOut,
} from "@cubby/schemas/color";
import type { ProductColorFamily } from "@cubby/schemas/product-color";

type Shades = Pick<ProductColorFact, "families" | "hexes" | "pattern" | "from">;
type SavedShade =
  | Pick<ColorRecord, "family" | "secondaryFamily" | "hexes">
  | NonNullable<ProductColorOut["own"]>;

export const NO_SHADE: Shades = {
  families: [],
  hexes: [],
  pattern: "unknown",
  from: null,
};

/** What the editor's fields hold; a blank shade falls back when drawn. */
export interface ShadeDraft {
  family: ProductColorFamily | null;
  secondaryFamily: ProductColorFamily | null;
  shade: string;
  secondShade: string;
}

/** Seed from what is saved, else from what the color resolves to today. */
export function shadeDraft(saved: SavedShade | null, fact: Shades): ShadeDraft {
  const [family = null, secondary = null] = saved?.family
    ? [saved.family, saved.secondaryFamily]
    : fact.families;
  const hexes =
    saved?.hexes ??
    // Two shades of one family have no second family to stand for them.
    (fact.pattern === "split" && fact.families.length === 1 ? fact.hexes : []);
  return {
    family,
    secondaryFamily: secondary ?? (hexes[1] ? family : null),
    shade: hexes[0]?.toUpperCase() ?? "",
    secondShade: hexes[1]?.toUpperCase() ?? "",
  };
}

/** `#RRGGBB` for a typed shade, null when blank, undefined when unreadable. */
export function parseShade(text: string): string | null | undefined {
  const digits = text.trim().replace(/^#/u, "");
  if (!digits) return null;
  if (/^[\da-f]{3}$/iu.test(digits))
    return `#${[...digits].map((digit) => digit + digit).join("")}`.toUpperCase();
  return /^[\da-f]{6}$/iu.test(digits) ? `#${digits.toUpperCase()}` : undefined;
}

const HEX_ERROR = "Use a hex shade like #7A2036.";

export interface ShadeChoice {
  family: ProductColorFamily;
  secondaryFamily: ProductColorFamily | null;
  hexes: string[];
}

/** The draft as it would be saved and drawn, with what stops it. */
export function readShadeDraft(
  draft: ShadeDraft,
  palette: readonly ColorFamilyShade[],
  fallback: Shades,
) {
  const standard = (family: ProductColorFamily | null) =>
    palette.find((entry) => entry.family === family)?.hex ?? null;
  const first = parseShade(draft.shade);
  const second = draft.secondaryFamily ? parseShade(draft.secondShade) : null;
  // The shade a blank field draws: today's, while the family still agrees.
  const blank =
    draft.family && fallback.families[0] === draft.family
      ? (fallback.hexes[0] ?? standard(draft.family))
      : standard(draft.family);
  const blankSecond = standard(draft.secondaryFamily);
  const repeats =
    draft.secondaryFamily !== null &&
    draft.secondaryFamily === draft.family &&
    second === null;
  const errors = {
    shade: first === undefined ? HEX_ERROR : undefined,
    secondShade:
      second === undefined
        ? HEX_ERROR
        : repeats
          ? "Give the second color its own shade."
          : undefined,
  };
  const leading = first ?? blank;
  const trailing = draft.secondaryFamily ? (second ?? blankSecond) : null;
  // A second shade has nowhere to go without a first.
  const hexes = second
    ? leading
      ? [leading, second]
      : []
    : first
      ? [first]
      : [];
  const value: ShadeChoice | null =
    draft.family && !errors.shade && !errors.secondShade
      ? { family: draft.family, secondaryFamily: draft.secondaryFamily, hexes }
      : null;
  return {
    value,
    errors,
    blank,
    blankSecond,
    preview: {
      pattern: !leading
        ? ("unknown" as const)
        : trailing
          ? ("split" as const)
          : ("solid" as const),
      hexes: [leading, trailing].flatMap((hex) => hex ?? []),
    },
  };
}
