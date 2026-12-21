import {
  type MeasureEstimate,
  type NutritionBasis,
  withMacros,
} from "@cubby/schemas/nutrition";
import type { RecipeTimes } from "@cubby/schemas/recipe";
import {
  recipeServingsForRead,
  type RecipeServingBasis,
  type RecipeServingBounds,
} from "@cubby/schemas/recipe-shared";

import { formatCount } from "~/lib/number-format";
import { scaleEstimate, scaleNutrition } from "~/lib/nutrition-estimates";
import {
  compactCostText,
  compactEstimateText,
  formatEstimate,
} from "~/lib/nutrition-format";
import { formatDisplayQuantity } from "~/lib/quantity-presentation";
import type { CalculateTotalsResult } from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { recipeServingBoundsForRead } from "~/lib/recipe-servings";
import { formatRecipeTime } from "~/lib/recipe-time";
import { wasm } from "~/lib/wasm";

import { formatRecipeBounds, formatYield } from "./recipe-yield";

/** Format a gram weight as a display amount, e.g. 184.2 → "184 g". The single
 * grams formatter for the prep sheet, matrix, and shopping list. */
export const gramText = (grams: number): string =>
  formatDisplayQuantity(grams, "g");

/**
 * A component's full-batch yield for the "makes …" label — the recipe's own
 * yield when set ("8 servings", "1.2 kg"), else the resolved batch weight in
 * grams. One helper so the prep header and the matrix column header always
 * agree on how a batch is described.
 */
export const formatMakes = (
  recipeYield: Parameters<typeof formatYield>[0] | null | undefined,
  batchWeightGrams: number | null,
): string | null => {
  if (recipeYield?.value) return formatYield(recipeYield);
  return batchWeightGrams != null ? gramText(batchWeightGrams) : null;
};

export const getEffectiveServings = recipeServingsForRead;

/** How to express a per-portion figure: the count to divide totals by and the
 * noun to label it. Prefers the resolved servings count ("serving"); otherwise
 * falls back to the yield count, labelled by its unit — so "makes 2 cups" reads
 * "/ cup" and "makes 12 churros" reads "/ churro". A "servings" yield unit reads
 * "serving"; the parser's bare-count sentinel ("whole") and a unitless yield
 * have no noun, so they read "each" (e.g. "$0.29 each"). Returns null when
 * there's nothing meaningful to divide by (no servings/yield, or a count of one
 * — where the per-unit figure would just equal the total). */
export type ServingBasis = {
  divisor: number;
  divisorUpper?: number;
  noun: string;
};

export const getServingBasis = (
  recipe: RecipeServingBasis,
): ServingBasis | null => {
  const servings = recipeServingBoundsForRead(recipe);
  if (servings && (servings.upper ?? servings.lower) > 1)
    return {
      divisor: servings.lower,
      ...(servings.upper != null ? { divisorUpper: servings.upper } : {}),
      noun: "serving",
    };
  const y = recipe.yield;
  if (y?.unit === "servings" || y?.unit === "serving") return null;
  if (y?.value && (y.upperValue ?? y.value) > 1) {
    const noun =
      !y.unit || y.unit === "whole" ? "each" : wasm.singularize_unit(y.unit);
    return {
      divisor: y.value,
      ...(y.upperValue != null ? { divisorUpper: y.upperValue } : {}),
      noun,
    };
  }
  return null;
};

/** Inline suffix for a per-unit figure: "each" (short "ea"), else "/ {noun}".
 * → "$0.29 each", "$0.42 / serving", "$1.10 / cup". */
export const perUnitSuffix = (
  noun: string,
  opts?: { short?: boolean },
): string => (noun === "each" ? (opts?.short ? "ea" : "each") : `/ ${noun}`);

/** Shared display basis, independent from the recipe's authored/scaled amounts. */
export function getRecipeNutritionBasis(
  recipe: RecipeServingBasis,
  requested: NutritionBasis = "whole",
  recipeScale = 1,
) {
  const servings = recipeServingBoundsForRead(recipe);
  if (
    requested === "serving" &&
    servings &&
    Number.isFinite(recipeScale) &&
    recipeScale > 0
  )
    return {
      basis: "serving" as const,
      factor: 1 / ((servings.upper ?? servings.lower) * recipeScale),
      upperFactor:
        servings.upper == null ? undefined : 1 / (servings.lower * recipeScale),
      label: "per serving",
      hasServing: true,
    };
  return {
    basis: "whole" as const,
    factor: 1,
    upperFactor: undefined,
    label: "whole scaled recipe",
    hasServing: servings != null,
  };
}

export const estimatePerRecipeUnit = (
  estimate: MeasureEstimate,
  basis: ServingBasis,
) =>
  scaleEstimate(
    estimate,
    1 / (basis.divisorUpper ?? basis.divisor),
    basis.divisorUpper == null ? undefined : 1 / basis.divisor,
  );

const estimatesPerRecipeUnit = (
  totals: CalculateTotalsResult["estimates"],
  basis: ServingBasis | null,
) =>
  basis
    ? withMacros({
        cost: estimatePerRecipeUnit(totals.cost, basis),
        nutrition: scaleNutrition(
          totals.nutrition,
          1 / (basis.divisorUpper ?? basis.divisor),
          basis.divisorUpper == null ? undefined : 1 / basis.divisor,
        ),
      })
    : totals;

/**
 * The recipe vitals line — "Makes X · Serves Y · $cost / serving · kcal · g
 * protein" — built once for every surface that shows it. Without `opts.totals`
 * (the draft live-preview, where nothing's costed yet) it degrades to just the
 * Makes/Serves prefix. Callers join the parts with their own separator. The
 * yield label follows `formatYield`'s "whole"-sentinel handling (a bare count
 * drops the unit).
 */
export function buildRecipeKicker(
  input: {
    yield?: {
      value?: number | null;
      upperValue?: number | null;
      unit?: string | null;
    } | null;
    servings?: number | RecipeServingBounds | null;
  },
  opts?: { totals: CalculateTotalsResult; basis: ServingBasis | null },
): string[] {
  const y = input.yield;
  const servings =
    typeof input.servings === "number"
      ? { lower: input.servings }
      : input.servings;
  const yieldIsServings = y?.unit === "servings" || y?.unit === "serving";
  const sameServingYield =
    yieldIsServings &&
    y?.value === servings?.lower &&
    (y?.upperValue ?? undefined) === servings?.upper;
  const parts: Array<string | null> = [
    y?.value ? `Makes ${formatYield({ ...y, value: y.value })}` : null,
    servings?.lower && !sameServingYield
      ? `Serves ${formatRecipeBounds(servings.lower, servings.upper)}`
      : null,
  ];

  if (opts) {
    const { basis } = opts;
    const estimates = estimatesPerRecipeUnit(opts.totals.estimates, basis);
    parts.push(
      `${formatEstimate(estimates.cost, "cost")}${basis ? ` ${perUnitSuffix(basis.noun)}` : " total"}`,
      `${formatEstimate(estimates.nutrition.kcal, "kcal", "kcal")}${basis ? ` ${perUnitSuffix(basis.noun)}` : ""}`,
      `${formatEstimate(estimates.nutrition.protein, "macro", "g protein")}${basis ? ` ${perUnitSuffix(basis.noun)}` : ""}`,
    );
  }

  return parts.filter((p): p is string => Boolean(p));
}

/**
 * The compact cost + macro segments shown by the Read kicker and (per-serving)
 * the Prep component headers — `["$0.42", "740 kcal", "9 g P", "5 g F", "6 g C"]`.
 * Values are divided by `basis` when one is given (per-serving) and shown as
 * totals otherwise; `basisLabel` ("per serving" / "total") is the single label a
 * caller prepends. Each segment retains its known range and completeness. */
export function recipeMacroSegments(
  totals: CalculateTotalsResult,
  basis: ServingBasis | null,
  opts?: { includeCost?: boolean },
): RecipeMacroSegmentList {
  const estimates = estimatesPerRecipeUnit(totals.estimates, basis);

  const { kcal, protein, fat, carbs } = estimates.nutrition;
  const macros = [
    { estimate: kcal, measure: "kcal", unit: "kcal" },
    { estimate: protein, measure: "macro", unit: "g P" },
    { estimate: fat, measure: "macro", unit: "g F" },
    { estimate: carbs, measure: "macro", unit: "g C" },
  ] as const;
  const showCost = opts?.includeCost !== false;
  const parts = [
    ...(showCost ? [compactCostText(estimates.cost)] : []),
    ...macros.map(({ estimate, measure, unit }) => {
      // The shared formatter can add an alternatives suffix. Summarize coverage below.
      const [figure] = compactEstimateText(estimate, measure).split(" · ");
      return figure === "—" ? figure : `${figure} ${unit}`;
    }),
  ];

  // Nutrients can have different coverage. Report the lowest share in the strip.
  let coverage: { covered: number; total: number } | undefined;
  for (const estimate of [
    kcal,
    protein,
    fat,
    carbs,
    ...(showCost ? [estimates.cost] : []),
  ]) {
    if (estimate.status !== "complete" && estimate.status !== "partial")
      continue;
    const { covered, total, alternativesCovered, alternativesTotal } =
      estimate.coverage;
    const gap =
      alternativesCovered != null &&
      alternativesTotal != null &&
      alternativesCovered < alternativesTotal
        ? { covered: alternativesCovered, total: alternativesTotal }
        : estimate.status === "partial" && total > 0
          ? { covered, total }
          : undefined;
    if (
      gap &&
      (!coverage || gap.covered / gap.total < coverage.covered / coverage.total)
    ) {
      coverage = gap;
    }
  }
  if (coverage)
    parts.push(
      `coverage ${formatCount(coverage.covered)}/${formatCount(coverage.total)}`,
    );

  return { basisLabel: basis ? `per ${basis.noun}` : "total", parts };
}

interface RecipeMacroSegmentList {
  basisLabel: string;
  parts: string[];
}

export const getIngredientName = getRecipeIngredientName;

/** The recipe's times as ordered display rows, skipping the ones the source
 * never printed. Total leads: it is the axis the list sorts on. */
export const recipeTimeEntries = (
  times: RecipeTimes | null | undefined,
): { label: string; value: string }[] =>
  (
    [
      ["Total", times?.total, times?.totalMinutes],
      ["Active", times?.active, times?.activeMinutes],
      ["Prep", times?.prep, times?.prepMinutes],
      ["Cook", times?.cook, times?.cookMinutes],
    ] as const
  ).flatMap(([label, prose, minutes]) => {
    const value = formatRecipeTime(prose, minutes);
    return value ? [{ label, value }] : [];
  });
