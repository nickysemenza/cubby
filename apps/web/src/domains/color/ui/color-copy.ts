import type {
  ColorRecord,
  ColorSource,
  ProductColorFact,
} from "@cubby/schemas/color";
import { countLabel } from "@cubby/schemas/values/pluralize";

const SOURCE_TEXT: Record<ColorSource, string> = {
  manufacturer: "From the maker",
  photo: "From a photo",
  ai: "Suggested",
  member: "Set by you",
};

/** Where a color's shade comes from, in plain words. */
export function shadeSourceText(
  record: Pick<ColorRecord, "hexes" | "source"> | null,
  shade: Pick<ProductColorFact, "from" | "pattern">,
): string {
  if (record?.hexes.length) return SOURCE_TEXT[record.source];
  if (shade.from === "word") return "Uses the typical shade";
  if (shade.from === "family") return "Uses the family’s standard shade";
  return shade.pattern === "many" ? "Several colors" : "No shade yet";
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
