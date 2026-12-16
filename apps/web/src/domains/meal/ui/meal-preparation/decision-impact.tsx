import type { MealFoodAmount } from "@cubby/schemas/meal";
import {
  type MeasureEstimate,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isEqual } from "es-toolkit";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { scaleTotals } from "~/lib/nutrition-estimates";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

import { SpokenMeasure } from "../meal-contributions";
import { formatAmount } from "../meal-format";
import { mealEstimateText } from "../meal-measurement";
import type { MealPreparation } from "./types";
import type { PreparationDecisionReview } from "./use-meal-preparation-controller";

const INTAKE_LABELS = {
  logged: "Logged",
  assumed_eaten: "Assumed eaten",
  planned: "Planned",
  skipped: "Skipped",
};

function portionCalories(
  batch: MealPreparation,
  totals: NutritionTotals,
  amount: MealFoodAmount,
) {
  return calculateFoodAmount(amount, {
    kind: "recipe",
    batch: totals,
    yieldBasis: batch.yieldBasis,
    recipeYield: batch.recipeYield,
    servings: batch.recipeServings,
    servingsUpper: batch.recipeServingsUpper,
    scale: batch.scale,
  }).totals.nutrition.kcal;
}

function CalorieImpact({
  before,
  after,
}: {
  before: MeasureEstimate;
  after: MeasureEstimate;
}) {
  return (
    <span className="text-muted-foreground tabular-nums">
      <SpokenMeasure {...mealEstimateText(before, "kcal", "kcal")} />
      <span aria-hidden="true"> → </span>
      <span className="sr-only"> to </span>
      <SpokenMeasure {...mealEstimateText(after, "kcal", "kcal")} />
    </span>
  );
}

function ImpactRows({
  batch,
  next,
}: {
  batch: MealPreparation;
  next: NutritionTotals;
}) {
  const remaining = batch.sourceSummary?.physicalRemainingGrams;
  const remainingAmount =
    remaining != null && remaining > 0
      ? { value: remaining, unit: "g" as const }
      : null;
  return (
    <dl className="grid gap-2 text-xs">
      <div className="border-b pb-2">
        <dt className="font-medium">Whole batch</dt>
        <dd>
          <CalorieImpact
            before={batch.totals.nutrition.kcal}
            after={next.nutrition.kcal}
          />
        </dd>
      </div>
      {batch.portions.map((portion) => {
        const { targetMeal, eater, intakeState, amount } = portion;
        const leftover = targetMeal.id !== batch.sourceMeal.id;
        return (
          <div key={`${targetMeal.id}/${eater.id}`}>
            <dt className="font-medium">
              {eater.name} ·{" "}
              {targetMeal.name ??
                formatCalendarDay(targetMeal.date, "monthDay")}
              {leftover && " · Leftovers"}
            </dt>
            <dd>
              {INTAKE_LABELS[intakeState]} ·{" "}
              {formatAmount(amount.value, amount.unit)}
            </dd>
            <dd>
              <CalorieImpact
                before={portion.totals.nutrition.kcal}
                after={portionCalories(batch, next, amount)}
              />
            </dd>
          </div>
        );
      })}
      {batch.closedAt == null && (remaining == null || remaining > 0) && (
        <div>
          <dt className="font-medium">Leftovers on hand</dt>
          <dd>
            {remainingAmount ? (
              <>
                {formatAmount(remainingAmount.value, "g")} ·{" "}
                <CalorieImpact
                  before={portionCalories(batch, batch.totals, remainingAmount)}
                  after={portionCalories(batch, next, remainingAmount)}
                />
              </>
            ) : (
              "Remaining amount unknown"
            )}
          </dd>
        </div>
      )}
    </dl>
  );
}

type DecisionImpactProps = {
  request: PreparationDecisionReview;
  onDismiss: () => void;
  onSave: (request: PreparationDecisionReview) => Promise<void>;
};

export function PreparationDecisionImpact(props: DecisionImpactProps) {
  const { request, onDismiss } = props;
  const queryClient = useQueryClient();
  const options = meal.getPreparations.queryOptions({
    mealId: request.mealId,
  });
  const preparation = useQuery({
    ...options,
    refetchOnMount: "always",
    select: (result) =>
      result.preparations.find(
        (entry) => entry.mealRecipeId === request.mealRecipeId,
      ),
  });
  const batch = preparation.data;

  return batch ? (
    <CostingImpact
      {...props}
      batch={batch}
      isRefreshing={preparation.isFetching}
      loadFailed={preparation.isError}
      refresh={async () => {
        const current = await meal.getPreparations.call(
          { mealId: request.mealId },
          { consistency: "strong" },
        );
        queryClient.setQueryData(options.queryKey, current);
        return current.preparations.find(
          (entry) => entry.mealRecipeId === request.mealRecipeId,
        );
      }}
    />
  ) : (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title="Review batch changes"
      placement="panel"
    >
      {preparation.isFetching ? (
        <LoadingLine label="Loading batch portions…" />
      ) : (
        <p>Could not load this batch.</p>
      )}
    </Overlay>
  );
}

function CostingImpact({
  batch,
  isRefreshing,
  loadFailed,
  refresh,
  request,
  onDismiss,
  onSave,
}: DecisionImpactProps & {
  batch: MealPreparation;
  isRefreshing: boolean;
  loadFailed: boolean;
  refresh: () => Promise<MealPreparation | undefined>;
}) {
  const costing = useQuery({
    ...recipe.explainCosting.queryOptions({
      id: batch.recipe.id,
      decisions: request.decisions,
    }),
    refetchOnMount: "always",
  });
  const changed = !isEqual(batch.decisions ?? {}, request.previous ?? {});
  const next = costing.data
    ? scaleTotals(withMacros(costing.data.computed.totals), batch.scale)
    : null;
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title="Review batch changes"
      description={`${batch.recipe.name} · ${formatCalendarDay(batch.sourceMeal.date, "monthDay")}`}
      placement="panel"
      primary={{
        label: "Save to this batch",
        disabled:
          changed ||
          isRefreshing ||
          loadFailed ||
          costing.isFetching ||
          costing.isError ||
          next == null,
        onClick: async () => {
          const latest = await refresh();
          if (!isEqual(batch, latest)) {
            throw new Error(
              "The batch changed. Review the updated portions before saving.",
            );
          }
          await onSave(request);
        },
      }}
    >
      {changed ? (
        <output>
          The batch’s choices changed. Close this review and choose again.
        </output>
      ) : costing.isError || loadFailed ? (
        <output>Could not load the nutrition preview.</output>
      ) : next ? (
        <ImpactRows batch={batch} next={next} />
      ) : (
        <LoadingLine label="Calculating batch impact…" />
      )}
    </Overlay>
  );
}
