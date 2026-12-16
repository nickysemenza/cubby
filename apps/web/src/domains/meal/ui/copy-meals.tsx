import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Button } from "~/ui/primitives/button";

const shiftDays = (date: string, days: number) => {
  const shifted = parsePlainDate(date);
  shifted.setDate(shifted.getDate() + days);
  return formatPlainDate(shifted);
};

/**
 * Copies the previous seven days of meals onto the week that starts at
 * `weekStart`. Copies are plans appended to what is already there: eaters'
 * portions come across as planned, and nothing is logged or recounted.
 */
export function useCopyLastWeek() {
  const copy = useActionMutation({
    mutationFn: () => meal.copyRange.mutationOptions(),
    success: ({ copied }) =>
      copied === 0
        ? "Nothing was planned last week"
        : `Copied ${countLabel(copied, "meal")} from last week`,
    error: (error) => getErrorMessage(error) || "Failed to copy last week",
  });
  return {
    pending: copy.isPending,
    copy: (weekStart: string) =>
      copy.mutate({
        from: shiftDays(weekStart, -7),
        to: shiftDays(weekStart, -1),
        targetFrom: weekStart,
      }),
  };
}

/** Copies one meal as a new plan on the same day. */
export function DuplicateMealButton({
  mealId,
  onDuplicated,
}: {
  mealId: string;
  onDuplicated?: () => void;
}) {
  const duplicate = useActionMutation({
    mutationFn: () => meal.duplicate.mutationOptions(),
    success: "Meal duplicated",
    error: (error) => getErrorMessage(error) || "Failed to duplicate meal",
    onSuccess: () => onDuplicated?.(),
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={duplicate.isPending}
      // SAFETY: a meal calendar item's id is its meal shortcode.
      onClick={() => duplicate.mutate({ mealId: mealId as never })}
    >
      <CopyIcon />
      Duplicate
    </Button>
  );
}
