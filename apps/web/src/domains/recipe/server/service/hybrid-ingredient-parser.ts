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

const sanitizeAmount = (amount: WAmount): WAmount | null => {
  if (!Number.isFinite(amount.value) || amount.value < 0) return null;
  const upper =
    amount.upper_value !== undefined &&
    Number.isFinite(amount.upper_value) &&
    amount.upper_value > amount.value
      ? amount.upper_value
      : undefined;
  if (amount.value === 0 && upper === undefined) return null;
  return {
    unit: amount.unit.trim(),
    value: amount.value,
    ...(upper !== undefined ? { upper_value: upper } : {}),
  };
};

const sanitizeAmountExpr = (expr: AmountExpr): AmountExpr => ({
  terms: expr.terms.flatMap((term) => {
    const measure = sanitizeAmount(term.measure);
    if (!measure) return [];
    const perUnit = term.per_unit ? sanitizeAmount(term.per_unit) : null;
    return [{ measure, ...(perUnit ? { per_unit: perUnit } : {}) }];
  }),
});

/**
 * Resolve `effective_amounts` from structured v2 `equivalents` (and optional
 * `plus_extra`) through Rust's canonical `effective_amounts_for_quantity`
 * resolver, keeping preview quantities aligned with Pass A and persisted
 * costing across units, ranges, container sizes, additive sums, and `plus_extra`.
 */
export function computeEffectiveAmounts(
  equivalents: readonly AmountExpr[],
  plusExtra?: {
    text?: string;
    amount?: { terms: readonly AmountExpr["terms"][number][] };
    purpose?: string;
  },
): WAmount[] {
  const cleanEquivalents = equivalents
    .map(sanitizeAmountExpr)
    .filter((expr) => expr.terms.length > 0);
  if (cleanEquivalents.length === 0) return [];

  const quantity: Quantity = {
    kind: "measured",
    value: {
      equivalents: cleanEquivalents,
      ...(plusExtra
        ? {
            plus_extra: {
              text: plusExtra.text ?? "",
              ...(plusExtra.amount !== undefined
                ? {
                    amount: sanitizeAmountExpr({
                      terms: [...plusExtra.amount.terms],
                    }),
                  }
                : {}),
              ...(plusExtra.purpose?.trim()
                ? { purpose: plusExtra.purpose.trim() }
                : {}),
            },
          }
        : {}),
    },
  };

  return wasm.effective_amounts_for_quantity(quantity);
}

function mergeRepairedLine(
  passA: WIngredient,
  repaired: IngredientBatchLine,
): WIngredient {
  const items: IngredientItem[] = repaired.items
    .map((item) => {
      // Defense in depth: a model echoing a table row must not mint
      // `Water | BAKER’S %: 85%` as an ingredient name.
      const name = wasm.normalize_ingredient_line(item.name);
      if (!name) return null;
      const canonical = (
        wasm.normalize_ingredient_line(item.canonical_name ?? "") ||
        wasm.canonicalize_ingredient_name(name)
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
    return passA;
  }

  const cleanEquivalents = repaired.equivalents
    .map(sanitizeAmountExpr)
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
                          amount: sanitizeAmountExpr(
                            repaired.plus_extra.amount,
                          ),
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

  // Both passes read the cleaned text (baker's-% columns stripped, EPUB-glued
  // fractions re-split), and `result.raw` carries it.
  // WASM returns immutable data. Clone plain records before exposing mutable results.
  const passA = structuredClone(
    wasm.parse_ingredient_lines(rawLines.map(wasm.normalize_ingredient_line)),
  ) as WIngredient[];
  const results = [...passA];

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
        results[repaired.index] = mergeRepairedLine(
          passA[repaired.index]!,
          repaired,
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
