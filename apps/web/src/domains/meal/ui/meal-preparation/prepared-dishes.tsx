import type { MealRecipeId } from "@cubby/schemas/identifiers";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { Button } from "~/ui/primitives/button";

import { preparationYieldText } from "../meal-measurement";
import { ServingYieldWarnings } from "../meal-nutrition";
import type { MealPreparation } from "./types";

function remainingText(preparation: MealPreparation): string | null {
  const summary = preparation.sourceSummary;
  if (!summary) return null;
  if (summary.unassignedGrams != null && summary.unassignedGrams < 0)
    return `${formatCount(-summary.unassignedGrams, 0)} g more assigned than made`;
  const left = summary.physicalRemainingGrams;
  return left != null && left > 0 ? `${formatCount(left, 0)} g left` : null;
}

/** Each batch behind a meal: where it was cooked, what it made, and its portions. */
export function PreparedDishes({
  preparations,
  onOpenPortions,
}: {
  preparations: readonly MealPreparation[];
  onOpenPortions: (id: MealRecipeId) => void;
}) {
  return (
    <ul className="m-0 list-none divide-y divide-border p-0">
      {preparations.map((preparation) => {
        const { recipe, sourceMeal, scale } = preparation;
        const facts = [
          preparationYieldText(preparation.yieldBasis),
          remainingText(preparation),
          scale === 1 ? null : `×${formatCount(scale, 2)} recipe`,
        ].filter(Boolean);
        return (
          <li
            key={preparation.mealRecipeId}
            className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2"
          >
            <div className="min-w-0 flex-1 basis-40">
              <p className="m-0 text-sm font-medium break-words text-foreground-strong">
                <EntityRefLink
                  entity="recipe"
                  id={recipe.id}
                  name={recipe.name}
                  bare
                />
              </p>
              <p className="m-0 text-xs text-muted-foreground tabular-nums">
                {facts.join(" · ")}
              </p>
              {preparation.preparedHere ? null : (
                <p className="m-0 text-xs text-muted-foreground">
                  Cooked for{" "}
                  <EntityRefLink
                    entity="meal"
                    id={sourceMeal.id}
                    name={
                      sourceMeal.name ??
                      formatCalendarDay(sourceMeal.date, "weekdayMonthDay")
                    }
                    bare
                  />
                  {sourceMeal.name
                    ? `, ${formatCalendarDay(sourceMeal.date, "monthDay")}`
                    : ""}
                </p>
              )}
              <ServingYieldWarnings warnings={preparation.warnings} />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 sm:min-h-0"
              aria-label={`Edit ${recipe.name} portions and yield`}
              onClick={() => onOpenPortions(preparation.mealRecipeId)}
            >
              <AdjustIcon className="size-3.5" />
              Portions
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
