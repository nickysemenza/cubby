import {
  hasKnownEstimate,
  type MeasureEstimate,
  type MeasureEstimateCoverage,
} from "@cubby/schemas/nutrition";

import { formatCount } from "~/lib/number-format";

type AlternativeCoverage = MeasureEstimateCoverage & {
  alternativesCovered?: number;
  alternativesTotal?: number;
  mean?: number;
};

export function alternativeCoverage(
  estimate: MeasureEstimate,
): AlternativeCoverage | undefined {
  return estimate.status === "pending" ? undefined : estimate.coverage;
}

export function hasMissingAlternatives(estimate: MeasureEstimate): boolean {
  const coverage = alternativeCoverage(estimate);
  return (
    coverage?.alternativesCovered != null &&
    coverage.alternativesTotal != null &&
    coverage.alternativesCovered < coverage.alternativesTotal
  );
}

export function estimateQualification(
  estimate: MeasureEstimate,
): string | undefined {
  if (estimate.status === "pending") {
    return estimate.reason === "totals_stale"
      ? "Stale · recalculating"
      : "Pending";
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
  if (hasMissingAlternatives(estimate)) {
    return alternativeCoverage(estimate)?.alternativesCovered === 1
      ? "Proxy"
      : "Known alternatives only";
  }
  if (estimate.status === "partial") return "Known subtotal";
  if ((estimate.coverage.inferredZero ?? 0) > 0)
    return "Includes inferred zero";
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
      Number(value.toFixed(precision)) - Number(boundary.toFixed(precision)),
    );
  while (
    places < 20 &&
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
    Number(value.toFixed(precision)) === Number(boundary.toFixed(precision))
      ? String(value)
      : value !== 0 && Number(value.toFixed(precision)) === 0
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
  const bounds = amountRange(
    estimate.lower,
    estimate.upper ?? estimate.lower,
    kind === "kcal" ? 0 : 1,
    options.target ?? undefined,
  );
  const qualifiers = [
    qualification,
    estimate.status === "partial" && qualification !== "Known subtotal"
      ? "Known subtotal"
      : undefined,
    options.incompleteAlternatives && !hasMissingAlternatives(estimate)
      ? "Includes incomplete source choices"
      : undefined,
    options.rough ? "Rough estimate" : undefined,
  ].filter(Boolean);
  return {
    text: [`${bounds.text} ${unit}`.trim(), ...qualifiers].join(" · "),
    spoken: [
      `${bounds.spoken} ${unit === "g" ? "grams" : unit === "kcal" ? "kilocalories" : unit}`.trim(),
      ...qualifiers,
    ].join(". "),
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

/** Automatic decisions require a supported point. A span may mix portion and source variation. */
export function supportedNutritionPoint(
  estimate: MeasureEstimate,
): number | null {
  return estimate.status === "complete" &&
    !hasMissingAlternatives(estimate) &&
    (estimate.upper == null || estimate.upper === estimate.lower)
    ? estimate.lower
    : null;
}
