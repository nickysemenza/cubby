import type { WIngredient } from "@cubby/recipebridge";
import { amount as amountSchema } from "@cubby/schemas/codec";
import { uniq } from "es-toolkit";
import type { ReadonlyDeep } from "type-fest";

import { wasm } from "~/lib/wasm";

import type { IngredientMatch } from "../use-ingredient-matches";
import type { IngItem } from "./types";

export interface ParsedIngredientLine {
  raw: string;
  parsed: ReadonlyDeep<WIngredient>;
}

interface ParseIngredientLinesOptions {
  requireName?: boolean;
}

/** Primary display name of a v2 `WIngredient` (`items[0].name`, or `""`). */
export const primaryIngredientName = (
  parsed: Pick<ReadonlyDeep<WIngredient>, "items">,
): string => parsed.items[0]?.name ?? "";

export const parseIngredientLines = (
  lines: readonly string[],
  options: ParseIngredientLinesOptions = {},
): ParsedIngredientLine[] => {
  const filtered = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  // One batch WASM call instead of one per line — output order matches input
  // (contract guaranteed by parse_ingredient_lines), so lengths line up and
  // `[i]!` is safe right after the length-matched zip.
  const parsed = wasm.parse_ingredient_lines(filtered);
  return filtered
    .map((line, i) => ({ raw: line, parsed: parsed[i]! }))
    .filter(
      // Trimmed: a whitespace-only name is no more an ingredient than an empty
      // one, and the server drops it (it keys on the trimmed name) — a row kept
      // here would find no match and abort the whole import.
      (item) =>
        !options.requireName ||
        primaryIngredientName(item.parsed).trim().length > 0,
    );
};

/**
 * Use already-parsed v2 ingredients (e.g. from the server's hybrid Rust + LLM
 * pipeline) when aligned 1-to-1 with raw lines, falling back to browser WASM
 * parsing otherwise.
 */
export const parsedIngredientLinesFromSection = (
  section: {
    ingredients: readonly string[];
    parsedIngredients?: readonly ReadonlyDeep<WIngredient>[];
  },
  options: ParseIngredientLinesOptions = {},
): ParsedIngredientLine[] => {
  if (
    section.parsedIngredients &&
    section.parsedIngredients.length === section.ingredients.length
  ) {
    return section.ingredients
      .map((raw, index) => ({
        raw: raw.trim(),
        parsed: section.parsedIngredients![index]!,
      }))
      .filter(
        (item) =>
          item.raw.length > 0 &&
          (!options.requireName ||
            primaryIngredientName(item.parsed).trim().length > 0),
      );
  }
  return parseIngredientLines(section.ingredients, options);
};

export const parsedIngredientNames = (
  parsed: readonly ParsedIngredientLine[],
): string[] =>
  uniq(
    parsed
      .map((item) => primaryIngredientName(item.parsed))
      .filter((name) => name.trim().length > 0),
  );

// Carry `aliases` onto the row so the Re-parse drift check treats an alias hit
// (e.g. a "granulated sugar" line matched to the "White sugar" ingredient) as a
// match, not drift. Without this the import path leaves aliases empty and every
// alias-matched line falsely shows a Re-parse button.
export const parsedIngredientToFormItem = (
  item: ParsedIngredientLine,
  match: Pick<IngredientMatch, "id" | "name" | "aliases">,
): IngItem => ({
  type: "ingredient",
  ingredient: { id: match.id, name: match.name },
  recipe: null,
  amounts: item.parsed.effective_amounts.map((a) =>
    amountSchema.parse({
      value: a.value,
      unit: a.unit,
      ...(a.upper_value != null && a.upper_value > a.value
        ? { upperValue: a.upper_value }
        : {}),
    }),
  ),
  rawLine: item.raw,
  modifier: item.parsed.modifier ?? null,
  aliases: match.aliases ?? [],
});

export async function resolveParsedIngredientGroups(
  parsedGroups: readonly (readonly ParsedIngredientLine[])[],
  resolveName: (
    name: string,
  ) => Promise<Pick<IngredientMatch, "id" | "name" | "aliases">>,
): Promise<IngItem[][]> {
  const resolved = new Map<
    string,
    Pick<IngredientMatch, "id" | "name" | "aliases">
  >();

  for (const name of parsedIngredientNames(parsedGroups.flat())) {
    resolved.set(name, await resolveName(name));
  }

  return parsedGroups.map((group) =>
    group.map((item) => {
      const name = primaryIngredientName(item.parsed);
      const match = resolved.get(name);
      if (!match) {
        throw new Error(`No match found for ingredient: ${name}`);
      }
      return parsedIngredientToFormItem(item, match);
    }),
  );
}
