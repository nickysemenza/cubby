import type { WIngredient } from "@cubby/recipebridge";
import { amount as amountSchema } from "@cubby/schemas/codec";
import {
  storedIngredientQuantitySchema,
  storedParseQualitySchema,
} from "@cubby/schemas/recipe-shared";
import { uniq } from "es-toolkit";
import type { ReadonlyDeep } from "type-fest";

import { wasm } from "~/lib/wasm";

import type { IngredientMatch } from "../use-ingredient-matches";
import { ingredientNameKey } from "../use-resolve-ingredient-names";
import type { IngItem, IngOptionDraft } from "./types";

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

/** Alternate item names when the line expresses an "or" substitution. */
export const alternateIngredientNames = (
  parsed: Pick<ReadonlyDeep<WIngredient>, "items" | "items_relation">,
): string[] =>
  parsed.items_relation === "alternate"
    ? parsed.items
        .slice(1)
        .map((item) => item.name.trim())
        .filter((name) => name.length > 0)
    : [];

/**
 * One parsed line per item of an amount-less compound line ("Salt and pepper"),
 * each keeping the shared raw line. Empty for anything else: a quantity shared
 * across the items ("1 tsp salt and pepper") has no per-item split.
 */
export const compoundSplitItems = (
  line: ParsedIngredientLine,
): ParsedIngredientLine[] => {
  const { parsed } = line;
  if (
    parsed.items_relation !== "compound" ||
    parsed.effective_amounts.length > 0
  )
    return [];
  const items = parsed.items.filter((item) => item.name.trim().length > 0);
  if (items.length < 2) return [];
  return items.map((item) => ({
    raw: line.raw,
    parsed: { ...parsed, items: [item] },
  }));
};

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
    parsed.flatMap((item) => {
      const primary = primaryIngredientName(item.parsed);
      return [
        ...(primary.trim().length > 0 ? [primary] : []),
        ...alternateIngredientNames(item.parsed),
      ];
    }),
  );

// Carry `aliases` onto the row so the Re-parse drift check treats an alias hit
// (e.g. a "granulated sugar" line matched to the "White sugar" ingredient) as a
// match, not drift. Without this the import path leaves aliases empty and every
// alias-matched line falsely shows a Re-parse button.
export const parsedIngredientToFormItem = (
  item: ParsedIngredientLine,
  match: Pick<IngredientMatch, "id" | "name" | "aliases">,
  options?: readonly IngOptionDraft[],
): IngItem => {
  const seenIds = new Set<string>([match.id]);
  const dedupedOptions: IngOptionDraft[] = [];
  for (const opt of options ?? []) {
    const key =
      opt.type === "ingredient" ? opt.ingredientId : `r:${opt.recipeId}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    dedupedOptions.push(opt);
  }
  return {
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
    options: dedupedOptions,
    rawLine: item.raw,
    modifier: item.parsed.modifier ?? null,
    parserVersion: item.parsed.parser_version,
    optional: item.parsed.optional ?? false,
    usage: item.parsed.usage,
    form: item.parsed.items[0]?.form ?? null,
    densityQualifier: item.parsed.density_qualifier ?? null,
    itemsRelation: item.parsed.items_relation,
    quantity: storedIngredientQuantitySchema.parse(item.parsed.quantity),
    parseQuality: storedParseQualitySchema.parse(item.parsed.parse_notes),
    aliases: match.aliases ?? [],
  };
};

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
    const key = ingredientNameKey(name);
    if (!resolved.has(key)) {
      resolved.set(key, await resolveName(name));
    }
  }

  return parsedGroups.map((group) =>
    group.map((item) => {
      const name = primaryIngredientName(item.parsed);
      const match = resolved.get(ingredientNameKey(name));
      if (!match) {
        throw new Error(`No match found for ingredient: ${name}`);
      }
      const options: IngOptionDraft[] = alternateIngredientNames(item.parsed)
        .map((altName) => resolved.get(ingredientNameKey(altName)))
        .filter(
          (
            altMatch,
          ): altMatch is Pick<IngredientMatch, "id" | "name" | "aliases"> =>
            Boolean(altMatch),
        )
        .map((altMatch) => ({
          type: "ingredient" as const,
          ingredientId: altMatch.id,
          name: altMatch.name,
        }));
      return parsedIngredientToFormItem(item, match, options);
    }),
  );
}
