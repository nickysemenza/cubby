import type { MealPreparationYieldBasis } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";

import { hasMissingAlternatives } from "~/domains/meal/intake-evidence";
import { compactCostText } from "~/lib/nutrition-format";
import { wasm, wasmFormat } from "~/lib/wasm";
import type { Icon } from "~/ui/icon";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { FiberIcon } from "~/ui/icons/fiber.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";

export const DIARY_MACRO_FILL = {
  kcal: "bg-primary",
  protein: "bg-category-1",
  carbs: "bg-category-2",
  fat: "bg-category-3",
  fiber: "bg-category-4",
} as const;

export function estimateQualification(
  estimate: MeasureEstimate,
): string | undefined {
  return wasmFormat.estimate_qualification(estimate) ?? undefined;
}

export function amountRange(
  lower: number,
  upper: number,
  places: number,
  boundary?: number,
): { text: string; spoken: string } {
  return wasmFormat.amount_range(lower, upper, places, boundary);
}

export function mealEstimateText(
  estimate: MeasureEstimate,
  kind: "kcal" | "macro",
  unit: string,
  options: {
    target?: number | null;
    rough?: boolean;
    incompleteAlternatives?: boolean;
  } = {},
) {
  return wasmFormat.meal_estimate_text(
    estimate,
    kind,
    unit,
    options.target ?? undefined,
    options.rough ?? false,
    options.incompleteAlternatives ?? false,
  );
}

export type GoalAssessment = {
  status:
    | "Goal reached"
    | "Below goal"
    | "May have reached goal"
    | "Goal status uncertain";
  headroom: { lower: number | null; upper: number } | null;
};

export function assessMealGoal(
  estimate: MeasureEstimate,
  target: number,
  evidence: { fullySupported: boolean; supportedLower: number | null },
): GoalAssessment {
  const result = wasm.assess_meal_goal(estimate, target, evidence);
  return {
    status: result.status,
    headroom: result.headroom
      ? {
          lower: result.headroom.lower ?? null,
          upper: result.headroom.upper,
        }
      : null,
  };
}

export function headroomText(
  headroom: NonNullable<GoalAssessment["headroom"]>,
  kind: "kcal" | "macro",
  unit: string,
): string {
  return wasmFormat.headroom_text(headroom, kind, unit);
}

export const EMPTY_INTAKE: MeasureEstimate = {
  status: "complete",
  lower: 0,
  upper: null,
  coverage: { covered: 0, total: 0 },
};

/** Automatic decisions read bounds only when every contributor is known; a proxy bounds nothing. */
export const supportedNutritionBounds = (
  estimate: MeasureEstimate,
): { lower: number; upper: number | null } | null => {
  const bounds = wasm.supported_nutrition_bounds(estimate);
  return bounds ? { lower: bounds.lower, upper: bounds.upper ?? null } : null;
};

// ── Figures with their qualifiers stated once ────────────────────────────────

export const MEAL_MEASURES = {
  kcal: { label: "Calories", unit: "kcal" },
  protein: { label: "Protein", unit: "g" },
  carbs: { label: "Carbs", unit: "g" },
  fat: { label: "Fat", unit: "g" },
  fiber: { label: "Fiber", unit: "g" },
  cost: { label: "Cost", unit: "" },
} as const;

export type MealMeasure = keyof typeof MEAL_MEASURES;

/** The glyph that leads each measure's label wherever macros are scanned. */
export const MEAL_MEASURE_ICONS: Record<MealMeasure, Icon> = {
  kcal: CaloriesIcon,
  protein: ProteinIcon,
  carbs: CarbsIcon,
  fat: FatIcon,
  fiber: FiberIcon,
  cost: MoneyIcon,
};

export const mealMeasureEstimate = (
  totals: NutritionTotals,
  measure: MealMeasure,
): MeasureEstimate =>
  measure === "cost" ? totals.cost : totals.nutrition[measure];

/**
 * The figure or range alone; a known subtotal keeps its `+`. Coverage and
 * proxy qualifiers belong to `mealMeasureNotes`, once for the whole group.
 */
export function mealMeasureText(
  estimate: MeasureEstimate,
  measure: MealMeasure,
  target?: number | null,
): { text: string; spoken: string } {
  if (!hasKnownEstimate(estimate)) {
    const label =
      measure === "cost" &&
      estimate.status === "unavailable" &&
      estimate.reason === "no_data"
        ? "No price"
        : (estimateQualification(estimate) ?? "No data");
    return { text: label, spoken: label };
  }
  const partial = estimate.status === "partial";
  if (measure === "cost") {
    const text = compactCostText(estimate);
    const spoken = text
      .replace("–", " to ")
      .replace("≈", "approximately ")
      .replace(/\+$/, "");
    return { text, spoken: partial ? `${spoken}, known subtotal` : spoken };
  }
  const { unit } = MEAL_MEASURES[measure];
  const bounds = amountRange(
    estimate.lower,
    estimate.upper ?? estimate.lower,
    measure === "kcal" ? 0 : 1,
    target ?? undefined,
  );
  return {
    text: `${bounds.text}${partial ? "+" : ""} ${unit}`,
    spoken: `${bounds.spoken} ${unit === "g" ? "grams" : "kilocalories"}${partial ? ", known subtotal" : ""}`,
  };
}

/** Every qualifier of a group of figures, each said once and naming its figures when it is not all of them. */
export function mealMeasureNotes(
  rows: readonly {
    measure: MealMeasure;
    estimate: MeasureEstimate;
    incompleteAlternatives?: boolean;
  }[],
  rough = false,
): string[] {
  const known = rows.flatMap(({ estimate, ...row }) =>
    hasKnownEstimate(estimate) ? [{ ...row, estimate }] : [],
  );
  const scoped = (note: string, matches: readonly (typeof known)[number][]) =>
    matches.length === 0
      ? []
      : [
          matches.length === known.length
            ? note
            : `${note} (${matches.map(({ measure }) => MEAL_MEASURES[measure].label.toLowerCase()).join(", ")})`,
        ];
  const missing = known.filter(({ estimate }) =>
    hasMissingAlternatives(estimate),
  );
  const coverageNote = (label: "Proxy" | "Coverage") => {
    const matches = missing.filter(
      ({ estimate }) =>
        (estimate.coverage.alternativesCovered === 1) === (label === "Proxy"),
    );
    const fractions = matches
      .map(({ estimate: { coverage } }) => ({
        share:
          (coverage.alternativesCovered ?? 0) /
          (coverage.alternativesTotal ?? 1),
        text: `${coverage.alternativesCovered}/${coverage.alternativesTotal}`,
      }))
      .toSorted((a, b) => a.share - b.share);
    const low = fractions[0]?.text;
    const high = fractions.at(-1)?.text;
    return scoped(
      low === high ? `${label} ${low}` : `${label} ${low} to ${high}`,
      matches,
    );
  };
  return [
    ...coverageNote("Proxy"),
    ...coverageNote("Coverage"),
    ...scoped(
      "Includes incomplete source choices",
      known.filter(
        ({ estimate, incompleteAlternatives }) =>
          incompleteAlternatives && !hasMissingAlternatives(estimate),
      ),
    ),
    ...scoped(
      "Known subtotal",
      known.filter(({ estimate }) => estimate.status === "partial"),
    ),
    ...scoped(
      "Includes inferred zero",
      known.filter(
        ({ estimate }) =>
          estimate.status === "complete" &&
          !hasMissingAlternatives(estimate) &&
          (estimate.coverage.inferredZero ?? 0) > 0,
      ),
    ),
    ...scoped(
      "Includes USDA estimate",
      known.filter(
        ({ estimate }) => !!estimate.coverage.supplementFdcIds?.length,
      ),
    ),
    ...(rough ? ["Rough estimate"] : []),
  ];
}

const YIELD_BASIS_LABELS = {
  actual: "weighed",
  estimated: "estimated",
  recipe: "from the recipe",
} satisfies Record<
  Exclude<MealPreparationYieldBasis["kind"], "missing">,
  string
>;

/** What a batch made, keeping a range as a range and naming where it came from. */
export const preparationYieldText = (basis: MealPreparationYieldBasis) =>
  basis.kind === "missing"
    ? "Yield not entered"
    : `Made ${amountRange(basis.lowerGrams, basis.upperGrams ?? basis.lowerGrams, 0).text} g, ${YIELD_BASIS_LABELS[basis.kind]}`;
