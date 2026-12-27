import {
  parseShortcodeFor,
  type MealShortcode,
} from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-toast";

/** The seven days before `weekStart`, copied day for day onto that week. */
export const lastWeekRange = (weekStart: string) => ({
  from: shiftPlainDate(weekStart, -7),
  to: shiftPlainDate(weekStart, -1),
  targetFrom: weekStart,
});

/**
 * Every way to repeat meals. Copies are plans appended to what is already
 * there: eaters' portions come across as planned, and nothing is logged or
 * recounted. `onCopied` runs only when something was copied.
 */
export function useRepeatMeals(onCopied?: (kind: "meal" | "range") => void) {
  const one = useMutation(
    meal.duplicate.mutationOptions({
      onSuccess: (_, { date }) => {
        toast.success(
          date
            ? `Meal planned for ${formatCalendarDay(date, "monthDay")}`
            : "Meal repeated as a plan",
        );
        onCopied?.("meal");
      },
      onError: (error) => showErrorToast(error),
    }),
  );
  const range = useMutation(
    meal.copyRange.mutationOptions({
      onSuccess: ({ copied }, { from, to, targetFrom }) => {
        if (copied === 0) {
          toast.info(
            from === to
              ? "No meals found on that day to copy."
              : "No meals found last week to copy.",
          );
          return;
        }
        const day = formatCalendarDay(targetFrom, "monthDay");
        toast.success(
          `${countLabel(copied, "meal")} planned for ${from === to ? day : `the week of ${day}`}`,
        );
        onCopied?.("range");
      },
      onError: (error) => showErrorToast(error),
    }),
  );
  return {
    pending: one.isPending || range.isPending,
    repeatingMealId: one.isPending ? one.variables.mealId : null,
    /** Repeats on the meal's own day when `date` is left out. */
    repeatMeal: (mealId: MealShortcode, date?: string) =>
      one.mutate({ mealId, ...(date ? { date } : {}) }),
    repeatDay: (sourceDate: string, targetDate: string) =>
      range.mutate({
        from: sourceDate,
        to: sourceDate,
        targetFrom: targetDate,
      }),
    repeatLastWeek: (weekStart: string) =>
      range.mutate(lastWeekRange(weekStart)),
  };
}

/** Repeats one meal as a new plan on the same day. */
export function RepeatMealButton({ mealId }: { mealId: string }) {
  const { pending, repeatMeal } = useRepeatMeals();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() => repeatMeal(parseShortcodeFor("meal", mealId))}
    >
      <CopyIcon />
      Repeat meal
    </Button>
  );
}
