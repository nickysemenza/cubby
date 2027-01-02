import { startOfWeek } from "date-fns";
import { z } from "zod";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";

export const mealSuggestionFilters = [
  { label: "All", value: "all", minCoverage: 0 },
  { label: "Almost there", value: "almost", minCoverage: 0.5 },
  { label: "Ready", value: "ready", minCoverage: 1 },
] as const;

export type MealSuggestionFilter =
  (typeof mealSuggestionFilters)[number]["value"];

/**
 * A readiness filter's recipes from the one unfiltered read. That read ranks
 * by coverage, highest first, before taking its top rows, so the rows at or
 * above a threshold are exactly the top rows the server returns when asked
 * for that threshold — switching filters re-scores nothing.
 */
export const suggestionsAtCoverage = <T extends { coverage: number }>(
  recipes: readonly T[],
  minCoverage: number,
): T[] => recipes.filter((recipe) => recipe.coverage >= minCoverage);

export const mealSuggestionsSearchSchema = z.object({
  filter: z.enum(["almost", "ready"]).optional().catch(undefined),
});

export const mealSuggestionsSearchDefaults = { filter: undefined } as const;

const getDefaultShoppingRange = (
  referenceDate = parsePlainDate(householdLocalDate()),
) => {
  const weekStart = formatPlainDate(
    startOfWeek(referenceDate, { weekStartsOn: 0 }),
  );
  return {
    from: weekStart,
    to: shiftPlainDate(weekStart, 6),
  };
};

/** Allocate current stock to upcoming plans only. Past dates retain their historical week. */
export function mealAllocationStart(
  date: string,
  today = householdLocalDate(),
) {
  if (date >= today) return today;
  return getDefaultShoppingRange(parsePlainDate(date)).from;
}
