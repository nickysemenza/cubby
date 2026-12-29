import type {
  AmountExpr,
  IngredientItem,
  Quantity,
  WAmount,
  WIngredient,
} from "@cubby/recipebridge";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { ReadonlyDeep } from "type-fest";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import { INGREDIENT_BATCH_PARSE_FEATURE } from "~/server/ai/policy/features";
import {
  type IngredientBatchLine,
  type IngredientBatchLineInput,
  type IngredientBatchParseOutput,
  ingredientBatchParseRequest,
} from "~/server/ai/policy/prompts/recipe-import";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import { createLogger } from "~/server/observability/log";
import { wasm } from "~/server/wasm";

const log = createLogger("recipe.hybrid-ingredient-parser");

const DEFAULT_BATCH_CHUNK_SIZE = 30;
const MAX_BATCH_CHUNK_SIZE = 40;

export interface HybridIngredientParseOptions {
  /**
   * AI run context for Pass B repair. When omitted or `null`, Pass B is skipped
   * and Pass A (Rust WASM) results are returned verbatim. `ai.interactive`
   * flows directly into `runStructuredFeature`, giving bulk jobs Flex pricing
   * and interactive single-recipe imports fast standard tier.
   */
  ai?: AiRunContext | null;
  /** Maximum ambiguous lines per Pass B LLM call (default 30, capped at 40). */
  chunkSize?: number;
  /** Test seam for Pass A WASM parsing. */
  parseLines?: (lines: string[]) => readonly ReadonlyDeep<WIngredient>[];
  /** Test seam for canonicalizing repaired item names. */
  canonicalizeName?: (input: string) => string;
  /** Test seam for cleaning a line's extraction artifacts before parsing. */
  normalizeLine?: (input: string) => string;
  /** Test seam for Pass B structured repair. */
  runBatchRepair?: (
    request: AiChatRequest,
    ctx: AiRunContext<IngredientBatchParseOutput>,
  ) => Promise<IngredientBatchParseOutput>;
}

const MULTI_ITEM_CUE_RE = /\b(?:or|and)\b/i;

/**
 * Determine whether a Pass A Rust parse needs Pass B LLM repair.
 * Targets only ambiguous/hard lines (~10–15% of real-world recipe lines).
 */
export function needsHybridRepair(parsed: ReadonlyDeep<WIngredient>): boolean {
  if (!parsed.raw.trim()) return false;
  // No items: a table header row the parser recognized, not a hard line.
  if (parsed.items.length === 0) return false;
  const notes = parsed.parse_notes;
  if (
    notes.confidence !== "high" ||
    notes.fell_back ||
    notes.unparsed_digit ||
    (notes.ambiguous_unit && parsed.effective_amounts.length === 0)
  ) {
    return true;
  }
  if (
    parsed.items.length === 1 &&
    !notes.alternate_items &&
    MULTI_ITEM_CUE_RE.test(parsed.items[0]?.name ?? "")
  ) {
    return true;
  }
  return false;
}

const cloneAmount = (amount: ReadonlyDeep<WAmount>): WAmount => ({
  unit: amount.unit,
  value: amount.value,
  ...(amount.upper_value !== undefined
    ? { upper_value: amount.upper_value }
    : {}),
});

const cloneAmountExpr = (expr: ReadonlyDeep<AmountExpr>): AmountExpr => ({
  terms: expr.terms.map((term) => ({
    measure: cloneAmount(term.measure),
    ...(term.per_unit ? { per_unit: cloneAmount(term.per_unit) } : {}),
  })),
});

const cloneQuantity = (quantity: ReadonlyDeep<Quantity>): Quantity =>
  quantity.kind === "none"
    ? { kind: "none" }
    : {
        kind: "measured",
        value: {
          equivalents: quantity.value.equivalents.map(cloneAmountExpr),
          ...(quantity.value.divided ? { divided: true } : {}),
          ...(quantity.value.plus_extra
            ? {
                plus_extra: {
                  text: quantity.value.plus_extra.text,
                  ...(quantity.value.plus_extra.amount
                    ? {
                        amount: cloneAmountExpr(
                          quantity.value.plus_extra.amount,
                        ),
                      }
                    : {}),
                  ...(quantity.value.plus_extra.purpose !== undefined
                    ? { purpose: quantity.value.plus_extra.purpose }
                    : {}),
                },
              }
            : {}),
        },
      };

const cloneWIngredient = (parsed: ReadonlyDeep<WIngredient>): WIngredient => ({
  parser_version: parsed.parser_version,
  raw: parsed.raw,
  items: parsed.items.map((item) => ({
    name: item.name,
    canonical_name: item.canonical_name,
    ...(item.form !== undefined ? { form: item.form } : {}),
    ...(item.prep ? { prep: [...item.prep] } : {}),
    ...(item.edible_state !== undefined
      ? { edible_state: item.edible_state }
      : {}),
    ...(item.brand !== undefined ? { brand: item.brand } : {}),
  })),
  items_relation: parsed.items_relation,
  quantity: cloneQuantity(parsed.quantity),
  effective_amounts: parsed.effective_amounts.map(cloneAmount),
  ...(parsed.modifier !== undefined ? { modifier: parsed.modifier } : {}),
  ...(parsed.optional ? { optional: true } : {}),
  usage: parsed.usage,
  ...(parsed.density_qualifier !== undefined
    ? { density_qualifier: parsed.density_qualifier }
    : {}),
  ...(parsed.sub_recipe_hint
    ? {
        sub_recipe_hint: {
          referenced_title: parsed.sub_recipe_hint.referenced_title,
          ...(parsed.sub_recipe_hint.page !== undefined
            ? { page: parsed.sub_recipe_hint.page }
            : {}),
          method: parsed.sub_recipe_hint.method,
        },
      }
    : {}),
  parse_notes: {
    confidence: parsed.parse_notes.confidence,
    fell_back: parsed.parse_notes.fell_back,
    unparsed_digit: parsed.parse_notes.unparsed_digit,
    ambiguous_unit: parsed.parse_notes.ambiguous_unit,
    compound_sum: parsed.parse_notes.compound_sum,
    container_size: parsed.parse_notes.container_size,
    alternate_items: parsed.parse_notes.alternate_items,
  },
});

const sanitizeAmount = (amount: WAmount): WAmount | null => {
  if (!Number.isFinite(amount.value) || amount.value <= 0) return null;
  const upper =
    amount.upper_value !== undefined &&
    Number.isFinite(amount.upper_value) &&
    amount.upper_value > amount.value
      ? amount.upper_value
      : undefined;
  return {
    unit: amount.unit.trim(),
    value: amount.value,
    ...(upper !== undefined ? { upper_value: upper } : {}),
  };
};

const resolveTermMeasure = (term: {
  measure: WAmount;
  per_unit?: WAmount;
}): WAmount | null => {
  const base = sanitizeAmount(term.measure);
  if (!base) return null;
  if (!term.per_unit) return base;
  const perUnit = sanitizeAmount(term.per_unit);
  if (!perUnit) return base;
  const value = base.value * perUnit.value;
  const hasRange =
    base.upper_value !== undefined || perUnit.upper_value !== undefined;
  const upperValue = hasRange
    ? (base.upper_value ?? base.value) * (perUnit.upper_value ?? perUnit.value)
    : undefined;
  return sanitizeAmount({
    unit: perUnit.unit,
    value,
    ...(upperValue !== undefined ? { upper_value: upperValue } : {}),
  });
};

const WEIGHT_TO_GRAMS: Record<string, number> = {
  mg: 0.001,
  g: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
  oz: 28.349523125,
  ounce: 28.349523125,
  ounces: 28.349523125,
  lb: 453.59237,
  lbs: 453.59237,
  pound: 453.59237,
  pounds: 453.59237,
};

// Exact US culinary volume ratios in teaspoons (1 cup = 48 tsp, 1 tbsp = 3 tsp).
const VOLUME_TO_TSP: Record<string, number> = {
  tsp: 1,
  teaspoon: 1,
  teaspoons: 1,
  tbsp: 3,
  tablespoon: 3,
  tablespoons: 3,
  "fl oz": 6,
  floz: 6,
  "fluid ounce": 6,
  "fluid ounces": 6,
  cup: 48,
  cups: 48,
  pt: 96,
  pint: 96,
  pints: 96,
  qt: 192,
  quart: 192,
  quarts: 192,
  gal: 768,
  gallon: 768,
  gallons: 768,
  ml: 1 / 4.92892159375,
  milliliter: 1 / 4.92892159375,
  milliliters: 1 / 4.92892159375,
  dl: 100 / 4.92892159375,
  l: 1000 / 4.92892159375,
  liter: 1000 / 4.92892159375,
  liters: 1000 / 4.92892159375,
};

const convertUnitValue = (
  value: number,
  fromUnit: string,
  toUnit: string,
): number | null => {
  const from = fromUnit.trim().toLowerCase();
  const to = toUnit.trim().toLowerCase();
  if (from === to) return value;

  const fromWeight = WEIGHT_TO_GRAMS[from];
  const toWeight = WEIGHT_TO_GRAMS[to];
  if (fromWeight !== undefined && toWeight !== undefined) {
    return (value * fromWeight) / toWeight;
  }

  const fromVol = VOLUME_TO_TSP[from];
  const toVol = VOLUME_TO_TSP[to];
  if (fromVol !== undefined && toVol !== undefined) {
    return (value * fromVol) / toVol;
  }

  return null;
};

/**
 * Resolve `effective_amounts` from structured v2 `equivalents` (and optional
 * quantified `plus_extra`), matching Rust's `quantity::resolve_quantity()`:
 * multiplies container counts by `per_unit`, sums additive terms within each
 * equivalent expression, and folds compatible quantified `plus_extra` into
 * each matching equivalent without inventing quantities for unquantified
 * phrases like `"plus more for dusting"`.
 */
export function computeEffectiveAmounts(
  equivalents: readonly AmountExpr[],
  plusExtra?: {
    amount?: { terms: readonly AmountExpr["terms"][number][] };
  },
): WAmount[] {
  const resolved: WAmount[] = [];
  for (const expr of equivalents) {
    const termAmounts = expr.terms
      .map(resolveTermMeasure)
      .filter((amount): amount is WAmount => amount !== null);
    if (termAmounts.length === 0) continue;
    if (termAmounts.length === 1) {
      resolved.push(termAmounts[0]!);
      continue;
    }

    const first = termAmounts[0]!;
    let summedValue = first.value;
    let summedUpper = first.upper_value ?? first.value;
    let hasRange = first.upper_value !== undefined;
    let allCombinable = true;

    for (let i = 1; i < termAmounts.length; i += 1) {
      const next = termAmounts[i]!;
      const convertedLow = convertUnitValue(next.value, next.unit, first.unit);
      if (convertedLow === null) {
        allCombinable = false;
        break;
      }
      summedValue += convertedLow;
      if (next.upper_value !== undefined) {
        const convertedHigh = convertUnitValue(
          next.upper_value,
          next.unit,
          first.unit,
        );
        if (convertedHigh === null) {
          allCombinable = false;
          break;
        }
        hasRange = true;
        summedUpper += convertedHigh;
      } else {
        summedUpper += convertedLow;
      }
    }

    if (allCombinable) {
      const combined = sanitizeAmount({
        unit: first.unit,
        value: summedValue,
        ...(hasRange && summedUpper > summedValue
          ? { upper_value: summedUpper }
          : {}),
      });
      if (combined) resolved.push(combined);
    } else {
      resolved.push(...termAmounts);
    }
  }

  if (plusExtra?.amount && plusExtra.amount.terms.length > 0) {
    const extraAmounts = computeEffectiveAmounts([
      { terms: [...plusExtra.amount.terms] },
    ]);
    for (const extra of extraAmounts) {
      for (let i = 0; i < resolved.length; i += 1) {
        const base = resolved[i]!;
        const convertedLow = convertUnitValue(
          extra.value,
          extra.unit,
          base.unit,
        );
        if (convertedLow === null) continue;
        const nextValue = base.value + convertedLow;
        const convertedHigh =
          extra.upper_value !== undefined
            ? convertUnitValue(extra.upper_value, extra.unit, base.unit)
            : null;
        const hasRange =
          base.upper_value !== undefined || convertedHigh !== null;
        const nextUpper =
          (base.upper_value ?? base.value) + (convertedHigh ?? convertedLow);
        const combined = sanitizeAmount({
          unit: base.unit,
          value: nextValue,
          ...(hasRange && nextUpper > nextValue
            ? { upper_value: nextUpper }
            : {}),
        });
        if (combined) resolved[i] = combined;
      }
    }
  }

  return resolved;
}

function mergeRepairedLine(
  passA: ReadonlyDeep<WIngredient>,
  repaired: IngredientBatchLine,
  canonicalizeName: (input: string) => string,
  normalizeLine: (input: string) => string,
): WIngredient {
  const items: IngredientItem[] = repaired.items
    .map((item) => {
      // Defense in depth: a model echoing a table row must not mint
      // `Water | BAKER’S %: 85%` as an ingredient name.
      const name = normalizeLine(item.name);
      if (!name) return null;
      const canonical = (
        normalizeLine(item.canonical_name ?? "") || canonicalizeName(name)
      ).trim();
      const prep = item.prep?.map((p) => p.trim()).filter(Boolean);
      const entry: IngredientItem = {
        name,
        canonical_name: canonical || name.toLowerCase(),
        ...(item.form?.trim() ? { form: item.form.trim() } : {}),
        ...(prep && prep.length > 0 ? { prep } : {}),
        ...(item.edible_state !== undefined
          ? { edible_state: item.edible_state }
          : {}),
        ...(item.brand?.trim() ? { brand: item.brand.trim() } : {}),
      };
      return entry;
    })
    .filter((item): item is IngredientItem => item !== null);

  if (items.length === 0) {
    return cloneWIngredient(passA);
  }

  const cleanEquivalents: AmountExpr[] = repaired.equivalents
    .map((expr) => ({
      terms: expr.terms
        .map((term) => {
          const measure = sanitizeAmount(term.measure);
          if (!measure) return null;
          const perUnit = term.per_unit
            ? sanitizeAmount(term.per_unit)
            : undefined;
          return {
            measure,
            ...(perUnit ? { per_unit: perUnit } : {}),
          };
        })
        .filter((term): term is NonNullable<typeof term> => term !== null),
    }))
    .filter((expr) => expr.terms.length > 0);

  const quantity: Quantity =
    cleanEquivalents.length === 0
      ? { kind: "none" }
      : {
          kind: "measured",
          value: {
            equivalents: cleanEquivalents,
            ...(repaired.divided ? { divided: true } : {}),
            ...(repaired.plus_extra
              ? {
                  plus_extra: {
                    text: repaired.plus_extra.text,
                    ...(repaired.plus_extra.amount
                      ? {
                          amount: {
                            terms: repaired.plus_extra.amount.terms
                              .map((term) => {
                                const measure = sanitizeAmount(term.measure);
                                if (!measure) return null;
                                const perUnit = term.per_unit
                                  ? sanitizeAmount(term.per_unit)
                                  : undefined;
                                return {
                                  measure,
                                  ...(perUnit ? { per_unit: perUnit } : {}),
                                };
                              })
                              .filter(
                                (term): term is NonNullable<typeof term> =>
                                  term !== null,
                              ),
                          },
                        }
                      : {}),
                    ...(repaired.plus_extra.purpose?.trim()
                      ? { purpose: repaired.plus_extra.purpose.trim() }
                      : {}),
                  },
                }
              : {}),
          },
        };

  const effectiveAmounts = computeEffectiveAmounts(
    cleanEquivalents,
    quantity.kind === "measured" ? quantity.value.plus_extra : undefined,
  );
  const modifier = repaired.modifier?.trim() || undefined;
  const compoundSum = cleanEquivalents.some((expr) => expr.terms.length > 1);
  const containerSize = cleanEquivalents.some((expr) =>
    expr.terms.some((term) => term.per_unit !== undefined),
  );

  return {
    parser_version: passA.parser_version,
    raw: passA.raw,
    items,
    items_relation: repaired.items_relation,
    quantity,
    effective_amounts: effectiveAmounts,
    ...(modifier !== undefined ? { modifier } : {}),
    ...(repaired.optional ? { optional: true } : {}),
    usage: repaired.usage,
    ...(repaired.density_qualifier !== undefined
      ? { density_qualifier: repaired.density_qualifier }
      : {}),
    ...(repaired.sub_recipe_hint
      ? {
          sub_recipe_hint: {
            referenced_title: repaired.sub_recipe_hint.referenced_title.trim(),
            ...(repaired.sub_recipe_hint.page !== undefined
              ? { page: repaired.sub_recipe_hint.page }
              : {}),
            method: repaired.sub_recipe_hint.method,
          },
        }
      : {}),
    parse_notes: {
      confidence: "high",
      fell_back: false,
      unparsed_digit: false,
      ambiguous_unit: false,
      compound_sum: compoundSum,
      container_size: containerSize,
      alternate_items: repaired.items_relation === "alternate",
    },
  };
}

/**
 * Two-pass hybrid ingredient line parser:
 * - Pass A ($0): Rust WASM `parse_ingredient_lines` on every line.
 * - Pass B: Batches only ambiguous/hard lines (chunks of up to 30) into
 *   `INGREDIENT_BATCH_PARSE_FEATURE` (`FAST_MODEL`, `effort: "none"`), merging
 *   cleanly back into v2 `WIngredient`. Falls back gracefully to Pass A if AI
 *   is absent or fails.
 */
export async function parseIngredientLinesHybrid(
  rawLines: readonly string[],
  options?: HybridIngredientParseOptions,
): Promise<WIngredient[]> {
  if (rawLines.length === 0) return [];

  const parseLines =
    options?.parseLines ??
    ((lines: string[]) => wasm.parse_ingredient_lines(lines));
  const canonicalizeName =
    options?.canonicalizeName ??
    ((input: string) => wasm.canonicalize_ingredient_name(input));
  const normalizeLine =
    options?.normalizeLine ??
    ((input: string) => wasm.normalize_ingredient_line(input));

  // Both passes read the cleaned text (baker's-% columns stripped, EPUB-glued
  // fractions re-split), and `result.raw` carries it.
  const passA = parseLines(rawLines.map(normalizeLine));
  const results = passA.map(cloneWIngredient);

  const ai = options?.ai;
  if (!ai) return results;

  const hardInputs: IngredientBatchLineInput[] = [];
  for (let index = 0; index < passA.length; index += 1) {
    const line = passA[index]!;
    if (!needsHybridRepair(line)) continue;
    hardInputs.push({
      index,
      raw: line.raw,
      passAHint: {
        primaryName: line.items[0]?.name ?? "",
        confidence: line.parse_notes.confidence,
        fellBack: line.parse_notes.fell_back,
        unparsedDigit: line.parse_notes.unparsed_digit,
        ambiguousUnit: line.parse_notes.ambiguous_unit,
      },
    });
  }

  if (hardInputs.length === 0) return results;

  const requestedChunkSize = options?.chunkSize ?? DEFAULT_BATCH_CHUNK_SIZE;
  const chunkSize = Number.isFinite(requestedChunkSize)
    ? Math.max(
        1,
        Math.min(MAX_BATCH_CHUNK_SIZE, Math.floor(requestedChunkSize)),
      )
    : DEFAULT_BATCH_CHUNK_SIZE;
  const runBatchRepair =
    options?.runBatchRepair ??
    ((request: AiChatRequest, ctx: AiRunContext<IngredientBatchParseOutput>) =>
      runStructuredFeature(INGREDIENT_BATCH_PARSE_FEATURE, request, ctx));

  for (let offset = 0; offset < hardInputs.length; offset += chunkSize) {
    const chunk = hardInputs.slice(offset, offset + chunkSize);
    const allowedIndices = new Set(chunk.map((item) => item.index));
    try {
      const output = await runBatchRepair(ingredientBatchParseRequest(chunk), {
        ...ai,
        operation: ai.operation || "recipe.ingredientBatchParse",
      });
      for (const repaired of output.lines) {
        if (!allowedIndices.has(repaired.index)) continue;
        const original = passA[repaired.index];
        if (!original) continue;
        results[repaired.index] = mergeRepairedLine(
          original,
          repaired,
          canonicalizeName,
          normalizeLine,
        );
      }
    } catch (error) {
      log.warn(
        "Pass B hybrid ingredient repair failed; keeping Pass A Rust parse",
        {
          chunkSize: chunk.length,
          error: getErrorMessage(error),
        },
      );
    }
  }

  return results;
}
