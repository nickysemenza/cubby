import type {
  ColorRecord,
  ColorSource,
  ProductColorDrawing,
  ProductColorFact,
} from "@cubby/schemas/color";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { validColorDrawing } from "./color-swatch";

const SOURCE_TEXT: Record<ColorSource, string> = {
  manufacturer: "From the maker",
  photo: "From a photo",
  ai: "Suggested",
  member: "Set by you",
};

const DRAWING_TEXT: Record<ProductColorDrawing["kind"], string> = {
  clear: "See-through",
  rainbow: "Several colors",
  segments: "Several colors",
  stripe: "Patterned",
  plaid: "Patterned",
  dots: "Patterned",
  leopard: "Patterned",
  snake: "Patterned",
};

const PATTERNED_DRAWING_KINDS: ReadonlySet<ProductColorDrawing["kind"]> =
  new Set(["stripe", "plaid", "dots", "leopard", "snake"]);

/** Plain words for a valid swatch drawing, or null when none applies. */
export function drawingSourceText(
  drawing: ProductColorFact["drawing"],
): string | null {
  const valid = validColorDrawing(drawing);
  return valid ? DRAWING_TEXT[valid.kind] : null;
}

/** Where a color's shade comes from, in plain words. */
export function shadeSourceText(
  record: Pick<ColorRecord, "hex" | "source"> | null,
  shade: Pick<ProductColorFact, "from" | "pattern" | "drawing">,
): string {
  if (record?.hex) return SOURCE_TEXT[record.source];
  const drawn = drawingSourceText(shade.drawing);
  if (drawn) return drawn;
  if (shade.from === "word") return "Uses the typical shade";
  if (shade.from === "family") return "Uses the family’s standard shade";
  return shade.pattern === "many" ? "Several colors" : "No shade yet";
}

/**
 * Why a name draws more than one plain shade, and what saving over it does.
 * Null when the name has an entry of its own, or nothing drawn to lose.
 */
export function mixedNameText(
  record: ColorRecord | null,
  { pattern, drawing }: Pick<ProductColorFact, "pattern" | "drawing">,
): string | null {
  if (record) return null;
  const valid = validColorDrawing(drawing);
  if (valid && PATTERNED_DRAWING_KINDS.has(valid.kind))
    return "This name draws a pattern. Saving gives the name one plain shade.";
  return pattern === "split" || pattern === "many"
    ? "Each color in this name has its own shade. Saving gives the name one shade."
    : null;
}

export function productUseText(count: number, own: number): string {
  if (count === 0) return "No products use this color";
  const used = `${countLabel(count, "product", { formatted: true })} in this color`;
  if (own === 0) return used;
  return `${used}, ${own} with ${own === 1 ? "its" : "their"} own shade`;
}

const familyList = new Intl.ListFormat("en", { type: "conjunction" });

export const familiesText = (families: readonly string[]): string =>
  families.length > 0 ? familyList.format(families) : "No family";
