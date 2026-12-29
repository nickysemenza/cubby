import type { Amount } from "@cubby/schemas/codec";
import type { RecipeYield, YieldAmount } from "@cubby/schemas/recipe-shared";
import { match } from "ts-pattern";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  type CalculateTotalsResult,
  fromWAmount,
  toWAmount,
} from "~/lib/recipe-costing";
import { wasm } from "~/lib/wasm";

// Recipe scaling is a purely derived, client-side transform: scale every
// ingredient amount (plus yield/servings) by a factor and feed the resulting
// RecipeOut through the existing display + costing pipeline. It sits upstream of
// the TS→WASM costing boundary, so the Rust engine reprices the scaled amounts
// for free. No DB writes, no persisted-totals invalidation.
//
// Which amounts actually scale is the WASM engine's call, not this module's —
// see `scale_amount`.

/** How the user anchors the scale; each resolves to a single numeric factor. */
export type ScaleAnchor =
  | { type: "multiplier"; value: number }
  | { type: "totalWeight"; grams: number }
  | { type: "ingredient"; rowId: string; newValue: number };

type ScalableRecipeLine = {
  readonly id: string;
  readonly amounts: readonly Amount[];
};

type ScalableRecipe = {
  readonly sections: readonly {
    readonly ingredients: readonly ScalableRecipeLine[];
  }[];
};

const findRow = (
  recipe: ScalableRecipe,
  rowId: string,
): ScalableRecipeLine | undefined => {
  for (const section of recipe.sections) {
    const found = section.ingredients.find((i) => i.id === rowId);
    if (found) return found;
  }
  return undefined;
};

/**
 * Resolve an anchor to an absolute scale factor (>0) relative to the *unscaled*
 * recipe, given current costing context. `recipe` must be the original recipe;
 * `totals` reflects the currently-displayed (scaled) recipe, so `currentFactor`
 * is used to back out its unscaled total weight — otherwise a weight target
 * would compound on top of the existing scale.
 */
export const resolveScaleFactor = (
  anchor: ScaleAnchor,
  recipe: ScalableRecipe,
  totals: CalculateTotalsResult | null,
  currentFactor: number,
): number =>
  match(anchor)
    .with({ type: "multiplier" }, (a) => wasm.clamp_scale_factor(a.value))
    // The anchor arithmetic (clamp, unscaled-weight recovery, ratio) is
    // recipebridge's, shared with native through cubby-ffi.
    .with({ type: "totalWeight" }, (a) =>
      wasm.scale_factor_for_total_weight(
        a.grams,
        totals?.weight ?? 0,
        currentFactor,
      ),
    )
    .with({ type: "ingredient" }, (a) =>
      wasm.scale_factor_for_ingredient(
        findRow(recipe, a.rowId)?.amounts[0]?.value ?? 0,
        a.newValue,
      ),
    )
    .exhaustive();

export const scaleAmountList = (amounts: readonly Amount[], factor: number) =>
  amounts.map((a) => ({
    ...a,
    // Multiplying `value` here would resize the pan: a "(9-inch)" crust, a
    // 350°F oven and a 20-minute rest are amounts too, and none of them
    // scale. `scale_amount` applies the kind rule (and carries the range
    // upper bound, else "2–3 cups" would scale to "4–3 cups").
    ...fromWAmount(wasm.scale_amount(toWAmount(a), factor)),
  }));

const scaleYieldAmount = <T extends YieldAmount>(
  amount: T,
  factor: number,
): T => ({
  ...amount,
  value: amount.value * factor,
  ...(amount.upperValue != null
    ? { upperValue: amount.upperValue * factor }
    : {}),
});

const scaleYield = (amount: RecipeYield, factor: number): RecipeYield => ({
  ...scaleYieldAmount(amount, factor),
  ...(amount.equivalents
    ? {
        equivalents: amount.equivalents.map((entry) =>
          scaleYieldAmount(entry, factor),
        ),
      }
    : {}),
  ...(amount.servings
    ? {
        servings: {
          min: amount.servings.min * factor,
          ...(amount.servings.max != null
            ? { max: amount.servings.max * factor }
            : {}),
        },
      }
    : {}),
});

/**
 * Produce a derived recipe with every amount (and yield/servings) multiplied by
 * `factor`. IDs are preserved so strike-through state and the costing data fetch
 * are unaffected. Returns the input untouched at 1×.
 */
export const scaleRecipe = (recipe: RecipeOut, factor: number): RecipeOut => {
  if (factor === 1) return recipe;

  const sections = recipe.sections.map((section) => ({
    ...section,
    ingredients: section.ingredients.map((row) => ({
      ...row,
      amounts: scaleAmountList(row.amounts, factor),
      ...(row.options
        ? {
            options: row.options.map((opt) => ({
              ...opt,
              amounts: scaleAmountList(opt.amounts, factor),
            })),
          }
        : {}),
    })),
  }));

  const result: RecipeOut = {
    ...recipe,
    sections,
    // Scale yield/servings too so the summary card's "Makes" line stays coherent
    // and per-serving cost/calories stay invariant (both numerator and divisor
    // scale by the same factor).
    yield: recipe.yield ? scaleYield(recipe.yield, factor) : recipe.yield,
    fields: {
      ...recipe.fields,
      servings: {
        ...recipe.fields.servings,
        result:
          recipe.fields.servings.result.kind === "missing"
            ? recipe.fields.servings.result
            : {
                ...recipe.fields.servings.result,
                decision: {
                  ...recipe.fields.servings.result.decision,
                  outcome:
                    recipe.fields.servings.result.decision.outcome.kind ===
                    "value"
                      ? {
                          kind: "value",
                          value:
                            recipe.fields.servings.result.decision.outcome
                              .value * factor,
                        }
                      : recipe.fields.servings.result.decision.outcome,
                },
              },
      },
    },
  };
  return result;
};

type RecipeOut = DetailRecordOf<"recipe">;
