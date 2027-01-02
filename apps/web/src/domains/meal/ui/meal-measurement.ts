import type { MealPreparationYieldBasis } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";

import { hasMissingAlternatives } from "~/domains/meal/intake-evidence";
import { formatCount } from "~/lib/number-format";
import { compactCostText } from "~/lib/nutrition-format";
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

const QUALIFIER_KNOWN_SUBTOTAL = "Known subtotal";
const QUALIFIER_INFERRED_ZERO = "Includes inferred zero";
const QUALIFIER_USDA_ESTIMATE = "Includes USDA estimate";
const QUALIFIER_INCOMPLETE_SOURCES = "Includes incomplete source choices";
const QUALIFIER_ROUGH_ESTIMATE = "Rough estimate";

const coverageLabel = (alternativesCovered: number | undefined) =>
  alternativesCovered === 1 ? "Proxy" : "Coverage";

const spokenUnit = (unit: string) =>
  unit === "g" ? "grams" : unit === "kcal" ? "kilocalories" : unit;

const measureRange = (
  estimate: Extract<MeasureEstimate, { lower: number }>,
  kind: "kcal" | "macro",
  target?: number | null,
) =>
  amountRange(
    estimate.lower,
    estimate.upper ?? estimate.lower,
    kind === "kcal" ? 0 : 1,
    target ?? undefined,
  );

export function estimateQualification(
  estimate: MeasureEstimate,
): string | undefined {
  if (estimate.status === "pending") {
    return estimate.reason === "totals_stale" ? "Stale" : "Pending";
  }
  if (estimate.status === "unavailable") {
    switch (estimate.reason) {
      case "empty":
        return "Nothing logged";
      case "not_applicable":
        return "Not applicable";
      case "yield_missing":
        return "Yield missing";
      default:
        return "No data";
    }
  }
  const notes: string[] = [];
  if (hasMissingAlternatives(estimate)) {
    const { alternativesCovered, alternativesTotal } = estimate.coverage;
    notes.push(
      `${coverageLabel(alternativesCovered)} ${alternativesCovered}/${alternativesTotal}`,
    );
  }
  if (estimate.status === "partial" && !notes.length)
    notes.push(QUALIFIER_KNOWN_SUBTOTAL);
  if ((estimate.coverage.inferredZero ?? 0) > 0)
    notes.push(QUALIFIER_INFERRED_ZERO);
  const sources = estimate.coverage.supplementFdcIds;
  if (sources?.length)
    notes.push(`${QUALIFIER_USDA_ESTIMATE} · FDC ${sources.join(", ")}`);
  if (notes.length) return notes.join(" · ");
  return undefined;
}

function amountPrecision(
  values: readonly number[],
  places: number,
  boundary?: number,
) {
  if (boundary == null) return places;
  const side = (value: number) => Math.sign(value - boundary);
  const approximateSide = (value: number, precision: number) =>
    Math.sign(
      // oxlint-disable-next-line cubby/no-raw-to-fixed -- numeric precision boundary comparison
      Number(value.toFixed(precision)) - Number(boundary.toFixed(precision)),
    );
  while (
    places < 20 &&
    // oxlint-disable-next-line cubby/no-raw-to-fixed -- numeric precision boundary comparison
    (Number(boundary.toFixed(places)) !== boundary ||
      values.some((value) => side(value) !== approximateSide(value, places)))
  ) {
    places += 1;
  }
  return places;
}

export function amountRange(
  lower: number,
  upper: number,
  places: number,
  boundary?: number,
): { text: string; spoken: string } {
  const precision = amountPrecision([lower, upper], places, boundary);
  const format = (value: number) =>
    boundary != null &&
    value !== boundary &&
    precision === 20 &&
    // oxlint-disable-next-line cubby/no-raw-to-fixed -- numeric precision boundary comparison
    Number(value.toFixed(precision)) === Number(boundary.toFixed(precision))
      ? String(value)
      : // oxlint-disable-next-line cubby/no-raw-to-fixed -- numeric precision boundary comparison
        value !== 0 && Number(value.toFixed(precision)) === 0
        ? `${value < 0 ? "-" : ""}<${formatCount(10 ** -precision, precision)}`
        : formatCount(value, precision);
  const low = format(lower);
  const high = format(upper);
  if (lower === upper)
    return { text: low, spoken: low.replace("<", "less than ") };
  if (low === high)
    return low.includes("<")
      ? { text: low, spoken: low.replace("<", "less than ") }
      : { text: `≈${low}`, spoken: `approximately ${low}` };
  return {
    text: `${low}–${high}`,
    spoken: `${low.replace("<", "less than ")} to ${high.replace("<", "less than ")}`,
  };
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
  const qualification = estimateQualification(estimate);
  if (!hasKnownEstimate(estimate)) {
    const label = qualification ?? "No data";
    return { text: label, spoken: label };
  }
  const bounds = measureRange(estimate, kind, options.target);
  const qualifiers = [
    qualification,
    estimate.status === "partial" &&
    !qualification?.includes(QUALIFIER_KNOWN_SUBTOTAL)
      ? QUALIFIER_KNOWN_SUBTOTAL
      : undefined,
    options.incompleteAlternatives && !hasMissingAlternatives(estimate)
      ? QUALIFIER_INCOMPLETE_SOURCES
      : undefined,
    options.rough ? QUALIFIER_ROUGH_ESTIMATE : undefined,
  ].filter(Boolean);
  return {
    text: [`${bounds.text} ${unit}`.trim(), ...qualifiers].join(" · "),
    spoken: [`${bounds.spoken} ${spokenUnit(unit)}`.trim(), ...qualifiers].join(
      ". ",
    ),
  };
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
  if (
    hasKnownEstimate(estimate) &&
    estimate.status === "complete" &&
    evidence.fullySupported &&
    !estimate.coverage.supplementFdcIds?.length &&
    !hasMissingAlternatives(estimate)
  ) {
    const high = estimate.upper ?? estimate.lower;
    return {
      status:
        estimate.lower >= target
          ? "Goal reached"
          : high < target
            ? "Below goal"
            : "May have reached goal",
      headroom: { lower: target - high, upper: target - estimate.lower },
    };
  }
  const lower = evidence.supportedLower;
  return {
    status:
      lower != null && lower >= target
        ? "Goal reached"
        : "Goal status uncertain",
    headroom: lower != null ? { lower: null, upper: target - lower } : null,
  };
}

export function headroomText(
  headroom: NonNullable<GoalAssessment["headroom"]>,
  kind: "kcal" | "macro",
  unit: string,
): string {
  const { lower, upper } = headroom;
  const precision = kind === "kcal" ? 0 : 1;
  const format = (low: number, high: number) =>
    amountRange(low, high, precision, 0).text;
  if (lower == null) {
    return upper < 0
      ? `At least ${format(-upper, -upper)} ${unit} over`
      : `Up to ${format(upper, upper)} ${unit} left`;
  }
  if (lower === 0 && upper === 0) return `0 ${unit} left`;
  if (upper <= 0) return `${format(-upper, -lower)} ${unit} over`;
  if (lower >= 0) return `${format(lower, upper)} ${unit} left`;
  return `${format(-lower, -lower)} ${unit} over to ${format(upper, upper)} ${unit} left`;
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
): { lower: number; upper: number | null } | null =>
  estimate.status === "complete" &&
  !hasMissingAlternatives(estimate) &&
  !estimate.coverage.supplementFdcIds?.length
    ? { lower: estimate.lower, upper: estimate.upper }
    : null;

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
  const bounds = measureRange(
    estimate,
    measure === "kcal" ? "kcal" : "macro",
    target,
  );
  return {
    text: `${bounds.text}${partial ? "+" : ""} ${unit}`,
    spoken: `${bounds.spoken} ${spokenUnit(unit)}${partial ? ", known subtotal" : ""}`,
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
        coverageLabel(estimate.coverage.alternativesCovered) === label,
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
      QUALIFIER_INCOMPLETE_SOURCES,
      known.filter(
        ({ estimate, incompleteAlternatives }) =>
          incompleteAlternatives && !hasMissingAlternatives(estimate),
      ),
    ),
    ...scoped(
      QUALIFIER_KNOWN_SUBTOTAL,
      known.filter(({ estimate }) => estimate.status === "partial"),
    ),
    ...scoped(
      QUALIFIER_INFERRED_ZERO,
      known.filter(
        ({ estimate }) =>
          estimate.status === "complete" &&
          !hasMissingAlternatives(estimate) &&
          (estimate.coverage.inferredZero ?? 0) > 0,
      ),
    ),
    ...scoped(
      QUALIFIER_USDA_ESTIMATE,
      known.filter(
        ({ estimate }) => !!estimate.coverage.supplementFdcIds?.length,
      ),
    ),
    ...(rough ? [QUALIFIER_ROUGH_ESTIMATE] : []),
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
