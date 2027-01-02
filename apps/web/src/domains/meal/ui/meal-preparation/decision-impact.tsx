import type { MealFoodAmount } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isEqual } from "es-toolkit";
import { useEffect, useRef, useState } from "react";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { scaleTotals } from "~/lib/nutrition-estimates";
import { formatDisplayQuantity } from "~/lib/quantity-presentation";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { SpokenMeasure } from "../meal-contributions";
import { mealEstimateText } from "../meal-measurement";
import type { MealPreparation } from "./types";
import type { PreparationDecisionReview } from "./use-meal-preparation-controller";

const INTAKE_LABELS = {
  logged: "Logged",
  assumed_eaten: "Assumed eaten",
  planned: "Planned",
  skipped: "Skipped",
};

function portionNutrition(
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
  }).totals.nutrition;
}

function EstimateImpact({
  before,
  after,
  kind = "kcal",
}: {
  before: MeasureEstimate;
  after: MeasureEstimate;
  kind?: "kcal" | "macro";
}) {
  const unit = kind === "kcal" ? "kcal" : "g";
  return (
    <span className="text-muted-foreground tabular-nums">
      <SpokenMeasure {...mealEstimateText(before, kind, unit)} />
      <span aria-hidden="true"> → </span>
      <span className="sr-only"> to </span>
      <SpokenMeasure {...mealEstimateText(after, kind, unit)} />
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
          <EstimateImpact
            before={batch.totals.nutrition.kcal}
            after={next.nutrition.kcal}
          />
        </dd>
      </div>
      {batch.portions
        .filter(({ intakeState }) => intakeState !== "skipped")
        .map((portion) => {
          const { targetMeal, eater, intakeState, amount } = portion;
          const leftover = targetMeal.id !== batch.sourceMeal.id;
          return (
            <div key={`${targetMeal.id}/${eater.id}`}>
              <dt className="font-medium">
                {eater.name} · {targetMeal.displayName} ·{" "}
                {formatCalendarDay(targetMeal.date, "monthDay")}
                {leftover && " · Leftovers"}
              </dt>
              <dd>
                {INTAKE_LABELS[intakeState]} ·{" "}
                {formatDisplayQuantity(amount.value, amount.unit)}
              </dd>
              <dd>
                <EstimateImpact
                  before={portion.totals.nutrition.kcal}
                  after={portionNutrition(batch, next, amount).kcal}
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
                {formatDisplayQuantity(remainingAmount.value, "g")} ·{" "}
                <EstimateImpact
                  before={
                    portionNutrition(batch, batch.totals, remainingAmount).kcal
                  }
                  after={portionNutrition(batch, next, remainingAmount).kcal}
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
  onSave: (request: PreparationDecisionReview, scale: number) => Promise<void>;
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
      loadError={preparation.error}
      onRetryLoad={() => void preparation.refetch()}
      refresh={async () => {
        const current = await meal.getPreparations.call({
          mealId: request.mealId,
        });
        queryClient.setQueryData(options.queryKey, current);
        return current.preparations.find(
          (entry) => entry.mealRecipeId === request.mealRecipeId,
        );
      }}
    />
  ) : (
    <section aria-label="Review batch changes">
      {preparation.isFetching ? (
        <LoadingLine label="Loading batch portions…" />
      ) : (
        <InlineLoadFailure
          title="this batch"
          error={preparation.error}
          isRetrying={preparation.isFetching}
          onRetry={() => void preparation.refetch()}
        />
      )}
      <Button type="button" variant="ghost" onClick={onDismiss}>
        Cancel
      </Button>
    </section>
  );
}

function CostingImpact({
  batch,
  isRefreshing,
  loadFailed,
  loadError,
  onRetryLoad,
  refresh,
  request,
  onDismiss,
  onSave,
}: DecisionImpactProps & {
  batch: MealPreparation;
  isRefreshing: boolean;
  loadFailed: boolean;
  loadError: unknown;
  onRetryLoad: () => void;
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
  const [basis, setBasis] = useState<"serving" | "density">("serving");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const activeRequest = useRef<PreparationDecisionReview | null>(null);
  useEffect(() => {
    activeRequest.current = request;
    return () => {
      activeRequest.current = null;
    };
  }, [request]);
  const comparison = (amount: MealFoodAmount) =>
    next
      ? {
          before: portionNutrition(batch, batch.totals, amount),
          after: portionNutrition(batch, next, amount),
        }
      : null;
  const serving = comparison({ value: 1, unit: "serving" });
  const density = comparison({ value: 100, unit: "g" });
  const metrics = [
    ["kcal", "Calories"],
    ["protein", "Protein"],
    ["carbs", "Carbs"],
    ["fat", "Fat"],
  ] as const;
  const supported = (pair: typeof serving) =>
    pair != null &&
    metrics.some(
      ([key]) =>
        hasKnownEstimate(pair.before[key]) || hasKnownEstimate(pair.after[key]),
    );
  const showDensity = supported(density);
  const showServing = supported(serving);
  const displayDensity = showDensity && (basis === "density" || !showServing);
  const display = displayDensity ? density : showServing ? serving : null;

  const save = async () => {
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const latest = await refresh();
      if (activeRequest.current !== request) return;
      if (!isEqual(batch, latest)) {
        setSaveError(
          "The batch changed. Review the updated preview before saving.",
        );
        return;
      }
      await onSave(request, batch.scale);
    } catch (error) {
      setSaveError(getErrorMessage(error));
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <section aria-label="Review batch changes" className="border-t pt-3">
      <Stack gap="sm">
        <h3 className="text-sm font-medium">Saved batch → Preview</h3>
        {changed ? (
          <output>
            The batch’s choices changed. Cancel this preview and choose again.
          </output>
        ) : costing.isError || loadFailed ? (
          <InlineLoadFailure
            title="the nutrition preview"
            error={costing.error ?? loadError}
            isRetrying={costing.isFetching || isRefreshing}
            onRetry={() => {
              if (costing.isError) void costing.refetch();
              if (loadFailed) onRetryLoad();
            }}
          />
        ) : next ? (
          <>
            {showServing && showDensity && (
              <Row gap="xs">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-pressed={!displayDensity}
                  onClick={() => setBasis("serving")}
                >
                  Per serving
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-pressed={displayDensity}
                  onClick={() => setBasis("density")}
                >
                  Per 100 g
                </Button>
              </Row>
            )}
            {display && (
              <dl
                className="grid gap-1 text-xs"
                aria-label={displayDensity ? "Per 100 g cooked" : "Per serving"}
              >
                {metrics.map(([key, label]) =>
                  hasKnownEstimate(display.before[key]) ||
                  hasKnownEstimate(display.after[key]) ? (
                    <div
                      className="flex flex-wrap justify-between gap-x-3"
                      key={key}
                    >
                      <dt>{label}</dt>
                      <dd>
                        <EstimateImpact
                          before={display.before[key]}
                          after={display.after[key]}
                          kind={key === "kcal" ? "kcal" : "macro"}
                        />
                      </dd>
                    </div>
                  ) : null,
                )}
              </dl>
            )}
            <Disclosure summary="Batch and portion details">
              <ImpactRows batch={batch} next={next} />
            </Disclosure>
          </>
        ) : (
          <LoadingLine label="Calculating batch impact…" />
        )}
        {saveError && (
          <p role="alert" className="text-xs">
            {saveError}
          </p>
        )}
        <Row gap="xs">
          <Button
            type="button"
            size="sm"
            disabled={
              changed ||
              saving ||
              isRefreshing ||
              loadFailed ||
              costing.isFetching ||
              costing.isError ||
              next == null
            }
            onClick={() => void save()}
          >
            Save to this batch
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={onDismiss}
          >
            Cancel
          </Button>
        </Row>
      </Stack>
    </section>
  );
}
