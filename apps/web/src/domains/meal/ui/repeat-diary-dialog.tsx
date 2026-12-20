import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealShortcode } from "@cubby/schemas/identifiers";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { sortMealsChronologically } from "./diary-model";
import { SpokenMeasure } from "./meal-contributions";
import { hasMissingAlternatives, mealEstimateText } from "./meal-measurement";
import { mealTypeIcon } from "./meal-options";
import { useInvalidateMeals } from "./use-meal-mutations";

export function RepeatDiaryDialog({
  open,
  targetDate,
  onOpenChange,
}: {
  open: boolean;
  targetDate: string;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) return null;
  return (
    <RepeatDiaryContent
      key={targetDate}
      targetDate={targetDate}
      onOpenChange={onOpenChange}
    />
  );
}

function RepeatDiaryContent({
  targetDate,
  onOpenChange,
}: {
  targetDate: string;
  onOpenChange: (open: boolean) => void;
}) {
  const invalidate = useInvalidateMeals();
  const [sourceDate, setSourceDate] = useState(() =>
    shiftPlainDate(targetDate, -1),
  );
  const [copyingMealId, setCopyingMealId] = useState<MealShortcode | null>(
    null,
  );

  const sourceNutrition = useQuery(
    meal.getNutrition.queryOptions({ date: sourceDate }),
  );

  const copyDay = useMutation(
    meal.copyRange.mutationOptions({
      onSuccess: (result) => {
        invalidate();
        if (result.copied === 0) {
          toast.info("No meals found on that day to copy.");
          return;
        }
        toast.success(
          `Copied ${countLabel(result.copied, "meal")} to ${formatCalendarDay(targetDate, "monthDay")}`,
        );
        onOpenChange(false);
      },
      onError: (error) => {
        toast.error(getErrorMessage(error) || "Failed to copy day");
      },
    }),
  );

  const copyOneMeal = useMutation(
    meal.duplicate.mutationOptions({
      onSuccess: () => {
        invalidate();
        toast.success(
          `Meal repeated on ${formatCalendarDay(targetDate, "monthDay")}`,
        );
        setCopyingMealId(null);
      },
      onError: (error) => {
        toast.error(getErrorMessage(error) || "Failed to repeat meal");
        setCopyingMealId(null);
      },
    }),
  );

  const quickPresets = [
    { label: "Yesterday", date: shiftPlainDate(targetDate, -1) },
    { label: "2 days ago", date: shiftPlainDate(targetDate, -2) },
    { label: "Same day last week", date: shiftPlainDate(targetDate, -7) },
  ];

  const sourceMeals = sortMealsChronologically(
    sourceNutrition.data?.meals ?? [],
  );
  const busy = copyDay.isPending || copyOneMeal.isPending;

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !busy) onOpenChange(false);
      }}
      size="md"
      title="Repeat a meal or day"
      description={`Copy meals onto ${formatCalendarDay(targetDate, "weekdayMonthDay")}. Copies arrive as plans and append to any meals already there.`}
      onCancel={() => onOpenChange(false)}
      primary={{
        label:
          sourceMeals.length > 0
            ? `Copy entire day (${countLabel(sourceMeals.length, "meal")})`
            : "Copy entire day",
        pending: copyDay.isPending,
        disabled:
          sourceNutrition.isLoading ||
          sourceMeals.length === 0 ||
          sourceDate === targetDate ||
          copyOneMeal.isPending,
        onClick: () =>
          copyDay.mutate({
            from: sourceDate,
            to: sourceDate,
            targetFrom: targetDate,
          }),
      }}
    >
      <Stack gap="md">
        <Row gap="xs" wrap align="center">
          {quickPresets.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              size="xs"
              variant={sourceDate === preset.date ? "default" : "outline"}
              onClick={() => setSourceDate(preset.date)}
            >
              {preset.label}
            </Button>
          ))}
          <DatePickerInput
            value={sourceDate}
            onChange={(next) => {
              if (next) setSourceDate(next);
            }}
            aria-label="Source date to copy from"
            className="w-40"
          />
        </Row>

        {sourceDate === targetDate ? (
          <Description size="xs">
            Pick a different day to copy the entire day, or repeat an individual
            meal below.
          </Description>
        ) : null}

        {sourceNutrition.isLoading ? (
          <LoadingLine label="Loading source meals…" />
        ) : sourceNutrition.error ? (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(sourceNutrition.error)}
          </p>
        ) : sourceMeals.length === 0 ? (
          <Panel tone="muted" flush className="p-3">
            <Description size="xs">
              No meals recorded on{" "}
              {formatCalendarDay(sourceDate, "weekdayMonthDay")}.
            </Description>
          </Panel>
        ) : (
          <Stack gap="xs">
            {sourceMeals.map((m) => {
              const mealType = fieldValueOf(m.fields.mealType);
              const SlotIcon = mealTypeIcon(mealType);
              const perPerson = (sourceNutrition.data?.people ?? [])
                .map((person) => {
                  const summary = person.meals.find(
                    (entry) => entry.meal.id === m.id,
                  );
                  if (!summary) return null;
                  const foods = person.foods.filter(
                    (food) => food.meal.id === m.id,
                  );
                  const eaten = foods.filter(
                    (food) =>
                      food.intakeState === "logged" ||
                      food.intakeState === "assumed_eaten",
                  );
                  return {
                    eater: person.eater,
                    kcal: mealEstimateText(
                      summary.totals.nutrition.kcal,
                      "kcal",
                      "kcal",
                      {
                        rough: summary.hasEstimates,
                        incompleteAlternatives: eaten.some((food) =>
                          hasMissingAlternatives(food.totals.nutrition.kcal),
                        ),
                      },
                    ),
                    protein: mealEstimateText(
                      summary.totals.nutrition.protein,
                      "macro",
                      "g",
                      {
                        incompleteAlternatives: eaten.some((food) =>
                          hasMissingAlternatives(food.totals.nutrition.protein),
                        ),
                      },
                    ),
                    foodCount: foods.length,
                  };
                })
                .filter(
                  (item): item is NonNullable<typeof item> => item != null,
                );

              return (
                <Panel
                  tone="muted"
                  flush
                  key={m.id}
                  className="flex items-start justify-between gap-3 border border-hairline-soft p-3"
                >
                  <div className="min-w-0 flex-1">
                    <Row align="center" gap="xs" wrap>
                      <SlotIcon className="size-3.5 text-muted-foreground" />
                      <span className="font-medium text-foreground-strong">
                        {m.displayName}
                      </span>
                      {mealType &&
                      m.displayName !== MEAL_TYPE_LABELS[mealType] ? (
                        <Badge variant="secondary" size="xs">
                          {MEAL_TYPE_LABELS[mealType]}
                        </Badge>
                      ) : null}
                    </Row>
                    {perPerson.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                        {perPerson.map((row) => (
                          <span key={row.eater.id}>
                            {row.eater.name} · <SpokenMeasure {...row.kcal} /> ·
                            Protein <SpokenMeasure {...row.protein} />(
                            {countLabel(row.foodCount, "item")})
                          </span>
                        ))}
                      </div>
                    ) : (
                      <Description size="xs" className="mt-1">
                        No portions logged on this meal yet.
                      </Description>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setCopyingMealId(m.id);
                      copyOneMeal.mutate({ mealId: m.id, date: targetDate });
                    }}
                  >
                    <CopyIcon className="size-3" />
                    {copyingMealId === m.id ? "Copying…" : "Repeat meal"}
                  </Button>
                </Panel>
              );
            })}
          </Stack>
        )}
      </Stack>
    </Overlay>
  );
}
