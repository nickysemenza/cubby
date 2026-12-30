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

/** Why "Black / Gold" draws two shades, and what saving over it does. */
export const MIXED_NAME =
  "Each color in this name has its own shade. Saving gives the name one shade.";

/** A name drawn from the colors inside it, with no entry of its own. */
export const isMixedName = (
  record: ColorRecord | null,
  { pattern, drawing }: Pick<ProductColorFact, "pattern" | "drawing">,
): boolean => {
  if (record !== null) return false;
  const valid = validColorDrawing(drawing);
  if (valid?.kind === "segments") return true;
  if (valid?.kind === "rainbow") return false;
  return pattern === "split" || pattern === "many";
};

export function productUseText(count: number, own: number): string {
  if (count === 0) return "No products use this color";
  const used = `${countLabel(count, "product", { formatted: true })} in this color`;
  if (own === 0) return used;
  return `${used}, ${own} with ${own === 1 ? "its" : "their"} own shade`;
}

const familyList = new Intl.ListFormat("en", { type: "conjunction" });

export const familiesText = (families: readonly string[]): string =>
  families.length > 0 ? familyList.format(families) : "No family";
