import { addDays, format, startOfWeek } from "date-fns";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { parsePlainDate } from "~/lib/plain-date";
import { urlStringParam } from "~/lib/search-params";

const dateParamSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .catch(undefined);

/** A renderer, not a view: all three draw the same server-selected set. */
export type ShoppingListView = "list" | "meal" | "matrix";

export const shoppingListSearchSchema = z.object({
  // A bare enum is right here — none of the tokens is a JSON literal, so
  // TanStack's parseSearch won't coerce it (that's what `urlStringParam` is for).
  view: z.enum(["list", "meal", "matrix"]).optional().catch(undefined),
  from: dateParamSchema,
  to: dateParamSchema,
  // Comma-joined meal shortcodes rather than a JSON array, so a shared list
  // stays readable (`?excluded=MEL-4K7M,MEL-ZX4C`). `urlStringParam` because
  // TanStack's parseSearch JSON-parses every value; shortcodes aren't JSON
  // tokens today, but the helper is the house rule and costs nothing.
  excluded: urlStringParam,
});

/**
 * `stripSearchParams` drops any key whose value equals its default, so a key
 * missing here would leak into every URL; the `Record` makes that a type error.
 */
export const shoppingListSearchDefaults = {
  view: undefined,
  from: undefined,
  to: undefined,
  excluded: undefined,
} as const satisfies Record<
  keyof z.infer<typeof shoppingListSearchSchema>,
  undefined
>;

/** `?excluded=` text ⇄ the set the renderers use. Empty means nothing hidden. */
export const parseExcludedMeals = (value: string | undefined): string[] =>
  value ? value.split(",").filter(Boolean) : [];

export const serializeExcludedMeals = (ids: ReadonlySet<string>): string =>
  [...ids].join(",");

export const mealSuggestionFilters = [
  { label: "All", value: "all", minCoverage: 0 },
  { label: "Almost there", value: "almost", minCoverage: 0.5 },
  { label: "Ready", value: "ready", minCoverage: 1 },
] as const;

export type MealSuggestionFilter =
  (typeof mealSuggestionFilters)[number]["value"];

export const mealSuggestionsSearchSchema = z.object({
  filter: z.enum(["almost", "ready"]).optional().catch(undefined),
});

export const mealSuggestionsSearchDefaults = { filter: undefined } as const;

const getCurrentWeekStart = (referenceDate = new Date()) =>
  startOfWeek(referenceDate, { weekStartsOn: 0 });

/**
 * The week holding `referenceDate`, by default the household's today, so the
 * server's route loader and the client page pick the same range.
 */
export const getDefaultShoppingRange = (
  referenceDate = parsePlainDate(householdLocalDate()),
) => {
  const weekStart = getCurrentWeekStart(referenceDate);
  return {
    from: format(weekStart, "yyyy-MM-dd"),
    to: format(addDays(weekStart, 6), "yyyy-MM-dd"),
  };
};
