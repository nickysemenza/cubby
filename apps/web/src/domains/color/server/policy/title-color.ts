import { withoutFinish } from "./finish";

/**
 * Only these say their color in their name: clothing by category feature,
 * filament and paint by the name of their own category. A paint brush is not
 * paint. The categories above it say nothing: paint can sit under Supplies.
 */
export function statesColorInName(
  category: {
    feature: string | null;
    path: readonly { name: string }[];
  } | null,
): boolean {
  if (!category) return false;
  if (category.feature === "apparel") return true;
  const own = category.path.at(-1)?.name ?? "";
  return (
    /\b(?:filaments?|paints?|3d[ -]printing)\b/iu.test(own) &&
    !/\b(?:brush(?:es)?|rollers?|tools?|trays?|tapes?|thinners?|removers?|strippers?|sprayers?|dryers?|storage|printers?|accessor(?:y|ies))\b/iu.test(
      own,
    )
  );
}

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Whether `words` stands in `name` as written, not inside a longer word. */
function statesWords(name: string, words: string): boolean {
  for (
    let at = name.indexOf(words);
    at !== -1;
    at = name.indexOf(words, at + 1)
  )
    if (
      !isWordCharacter(name[at - 1]) &&
      !isWordCharacter(name[at + words.length])
    )
      return true;
  return false;
}

/** A maker's stock code, such as "XQZT" or "001": it names no color itself. */
export const isColorCode = (name: string) =>
  /^[\p{Lu}\d-]{1,5}$/u.test(name.trim());

/**
 * The color name an answer copied out of a product's name, or null when the
 * name does not say it. Finishes and stock numbers are not part of a color.
 */
export function copiedColorName(
  productName: string,
  answered: string | null,
): string | null {
  const color = withoutFinish(answered ?? "")
    .replace(/\s*[([]?#?\d{3,}[)\]]?\s*$/u, "")
    .replace(/^[\s/&+,()-]+|[\s/&+,(-]+$/gu, "");
  return /\p{L}/u.test(color) &&
    color !== productName.trim() &&
    statesWords(productName, color)
    ? color
    : null;
}
