import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { lastWeekRange, useRepeatMeals } from "./copy-meals";
import { sortMealsChronologically } from "./diary-model";
import { SpokenMeasure } from "./meal-contributions";
import { hasMissingAlternatives, mealEstimateText } from "./meal-measurement";
import { mealTypeIcon } from "./meal-options";

export function RepeatDiaryDialog({
  open,
  targetDate,
  weekStart,
  onOpenChange,
}: {
  open: boolean;
  targetDate: string;
  /** First day of the week shown around `targetDate`. */
  weekStart: string;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) return null;
  return (
    <RepeatDiaryContent
      key={targetDate}
      targetDate={targetDate}
      weekStart={weekStart}
      onOpenChange={onOpenChange}
    />
  );
}

function RepeatDiaryContent({
  targetDate,
  weekStart,
  onOpenChange,
}: {
  targetDate: string;
  /** First day of the week shown around `targetDate`. */
  weekStart: string;
  onOpenChange: (open: boolean) => void;
}) {
  const [sourceDate, setSourceDate] = useState(() =>
    shiftPlainDate(targetDate, -1),
  );

  const sourceNutrition = useQuery(
    meal.getNutrition.queryOptions({ date: sourceDate }),
  );

  const repeat = useRepeatMeals((kind) => {
    // One meal leaves the dialog open to pick another.
    if (kind === "range") onOpenChange(false);
  });
  const lastWeek = lastWeekRange(weekStart);

  const quickPresets = [
    { label: "Yesterday", date: shiftPlainDate(targetDate, -1) },
    { label: "2 days ago", date: shiftPlainDate(targetDate, -2) },
    { label: "Same day last week", date: shiftPlainDate(targetDate, -7) },
  ];

  const sourceMeals = sortMealsChronologically(
    sourceNutrition.data?.meals ?? [],
  );

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !repeat.pending) onOpenChange(false);
      }}
      size="md"
      title="Repeat a meal, day or week"
      description={`Copy meals onto ${formatCalendarDay(targetDate, "weekdayMonthDay")}. Copies arrive as plans and append to any meals already there.`}
      onCancel={() => onOpenChange(false)}
      primary={{
        label:
          sourceMeals.length > 0
            ? `Repeat day (${countLabel(sourceMeals.length, "meal")})`
            : "Repeat day",
        pending: repeat.pending && repeat.repeatingMealId == null,
        disabled:
          sourceNutrition.isLoading ||
          sourceNutrition.isError ||
          sourceMeals.length === 0 ||
          sourceDate === targetDate ||
          repeat.pending,
        onClick: () => repeat.repeatDay(sourceDate, targetDate),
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
            Pick a different day to repeat it whole, or repeat an individual
            meal below.
          </Description>
        ) : null}

        {sourceNutrition.isLoading ? (
          <LoadingLine label="Loading source meals…" />
        ) : sourceNutrition.error ? (
          <InlineLoadFailure
            title="Couldn't load the source meals"
            error={sourceNutrition.error}
            onRetry={() => void sourceNutrition.refetch()}
          />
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
                    disabled={repeat.pending}
                    onClick={() => repeat.repeatMeal(m.id, targetDate)}
                  >
                    <CopyIcon className="size-3" />
                    {repeat.repeatingMealId === m.id
                      ? "Copying…"
                      : "Repeat meal"}
                  </Button>
                </Panel>
              );
            })}
          </Stack>
        )}

        <Row align="center" justify="between" gap="sm" wrap>
          <Description size="xs">
            Or copy {formatCalendarDay(lastWeek.from, "monthDay")} to{" "}
            {formatCalendarDay(lastWeek.to, "monthDay")} onto the week of{" "}
            {formatCalendarDay(weekStart, "monthDay")}.
          </Description>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={repeat.pending}
            onClick={() => repeat.repeatLastWeek(weekStart)}
          >
            <CopyIcon className="size-3" />
            Repeat last week
          </Button>
        </Row>
      </Stack>
    </Overlay>
  );
}
