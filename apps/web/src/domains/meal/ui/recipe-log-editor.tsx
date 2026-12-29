import type { DiaryRecentPreparation } from "@cubby/schemas/diary";
import type {
  LedgerPartyShortcode,
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealRecipePreparationOut,
  MealFoodAmount,
} from "@cubby/schemas/meal";
import type { MealType } from "@cubby/schemas/meal-classification";
import { hasKnownEstimate, withMacros } from "@cubby/schemas/nutrition";
import { recipeServingsForRead } from "@cubby/schemas/recipe-shared";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "~/lib/meal-food-nutrition";
import {
  recipeYieldGramRange,
  recipeYieldGrams,
} from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { recipeServingBoundsForRead } from "~/lib/recipe-servings";
import { servingYieldWarnings } from "~/lib/serving-yield-warnings";
import { NumberInput } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { FoodAmountEditor, formatFoodAmount } from "./food-amount-editor";
import { amountRange } from "./meal-measurement";
import { ServingYieldWarnings } from "./meal-nutrition";
import { PreparationDecisionImpact } from "./meal-preparation/decision-impact";
import { MealRecipeProductChoices } from "./meal-preparation/product-choices";
import type { PreparationDecisionReview } from "./meal-preparation/use-meal-preparation-controller";
import { useInvalidateMeals } from "./use-meal-mutations";

export function recentPreparationText(batch: DiaryRecentPreparation) {
  const remaining = [
    batch.remainingGramsUpper != null
      ? amountRange(batch.remainingGrams ?? 0, batch.remainingGramsUpper, 2)
          .text + " g"
      : batch.remainingGrams != null &&
        formatFoodAmount({ value: batch.remainingGrams, unit: "g" }),
    batch.remainingServingsUpper != null
      ? amountRange(
          batch.remainingServings ?? 0,
          batch.remainingServingsUpper,
          2,
        ).text + " servings"
      : batch.remainingServings != null &&
        formatFoodAmount({ value: batch.remainingServings, unit: "serving" }),
  ]
    .filter(Boolean)
    .join(" / ");
  return `Cooked ${formatCalendarDay(batch.cookedOn, "monthDay")} · ${remaining ? `${remaining} left` : "Amount left unknown"}`;
}

export function recipePreparationChoices(
  preparations: readonly DiaryRecentPreparation[] | undefined,
  latest: DiaryRecentPreparation | null | undefined,
): DiaryRecentPreparation[] {
  const seen = new Set<DiaryRecentPreparation["mealRecipeId"]>();
  return (preparations ?? (latest ? [latest] : [])).filter(
    ({ mealRecipeId }) => {
      if (seen.has(mealRecipeId)) return false;
      seen.add(mealRecipeId);
      return true;
    },
  );
}

type RecipeLogEditorProps = {
  recipeId: RecipeShortcode;
  name: string;
  date: string;
  mealType: MealType | null;
  targetMealId?: MealShortcode;
  eaters: readonly { id: LedgerPartyShortcode; name: string }[];
  recentPreparation?: DiaryRecentPreparation | null;
  recentPreparations?: readonly DiaryRecentPreparation[];
  fallbackAmount?: MealFoodAmount | null;
  onSaved: (mealId: MealShortcode) => void;
  onCancel: () => void;
  onPendingChange?: (pending: boolean) => void;
};

function hasRemainingPortion(batch: MealRecipePreparationOut): boolean {
  const summary = batch.sourceSummary;
  if (!summary) return false;
  if (summary.unassignedGrams != null) return summary.unassignedGrams >= 1;
  const assigned = summary.assignedShare;
  return assigned.status !== "complete" || assigned.lower < 1;
}

export function RecipeLogEditor(props: RecipeLogEditorProps) {
  const {
    recipeId,
    date,
    mealType,
    eaters,
    recentPreparation,
    recentPreparations,
  } = props;
  const discoverLatest =
    recentPreparations === undefined && recentPreparation === undefined;
  const knownCooks = recipePreparationChoices(
    recentPreparations,
    recentPreparation,
  );
  const recipe = useQuery(entityDetailFor("recipe").queryOptions(recipeId));
  const usualInput =
    eaters.length > 0
      ? {
          subjects: [{ kind: "recipe", recipeId } as const],
          ledgerPartyIds: eaters.map(({ id }) => id),
          mealType: mealType ?? undefined,
        }
      : null;
  const usualAmounts = useQuery({
    queryKey: usualInput
      ? diary.usualAmounts.queryKey(usualInput)
      : (["operation", diary.usualAmounts.id, "empty"] as const),
    queryFn: usualInput
      ? ({ signal }) => diary.usualAmounts.call(usualInput, { signal })
      : skipToken,
  });
  // A catalog pick may have no suggested row, even when another person cooked it.
  const recentMeals = useQuery({
    ...meal.getByDateRange.queryOptions({
      from: shiftPlainDate(date, -21),
      to: date,
    }),
    enabled: discoverLatest,
  });
  const candidates = (recentMeals.data ?? [])
    .filter((entry) =>
      entry.recipes.some(
        (batch) => batch.recipeId === recipeId && batch.closedAt == null,
      ),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
  const mealIds = discoverLatest
    ? candidates.map(({ id }) => id)
    : knownCooks.map(({ mealId }) => mealId);
  const preparations = useQueries({
    queries: [...new Set(mealIds)].map((mealId) =>
      meal.getPreparations.queryOptions({ mealId }),
    ),
  });
  const matching = preparations.flatMap(({ data }) =>
    (data?.preparations ?? []).filter(
      (batch) =>
        batch.preparedHere &&
        batch.recipe.id === recipeId &&
        batch.closedAt == null &&
        hasRemainingPortion(batch),
    ),
  );
  const cooks = discoverLatest
    ? matching.map((batch) => ({
        batch,
        summary: discoveredPreparationSummary(batch),
      }))
    : knownCooks.flatMap((summary) => {
        const batch = matching.find(
          (entry) =>
            entry.mealRecipeId === summary.mealRecipeId &&
            entry.sourceMeal.id === summary.mealId,
        );
        return batch
          ? [{ summary: discoveredPreparationSummary(batch), batch }]
          : [];
      });
  const servings = recipe.data ? recipeServingsForRead(recipe.data) : null;

  if (!eaters.length) {
    return (
      <Stack gap="sm">
        <Description>
          Choose a household member before logging this recipe.
        </Description>
        <Button variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </Stack>
    );
  }
  if (
    recipe.isPending ||
    (usualInput != null && usualAmounts.isPending) ||
    (discoverLatest && recentMeals.isPending) ||
    preparations.some((query) => query.isPending)
  )
    return (
      <Stack gap="sm">
        <LoadingLine label="Finding usual portions and open batches…" />
        <Button variant="ghost" onClick={props.onCancel}>
          Cancel
        </Button>
      </Stack>
    );

  const failed = [
    recipe,
    usualAmounts,
    ...(discoverLatest ? [recentMeals] : []),
    ...preparations,
  ].filter((query) => query.isError);
  if (failed.length > 0)
    return (
      <Stack gap="sm">
        <Description role="alert">
          Couldn’t load recipe portions. {getErrorMessage(failed[0]?.error)}
        </Description>
        <Row gap="sm">
          <Button
            variant="outline"
            onClick={() => failed.forEach((query) => void query.refetch())}
          >
            Try again
          </Button>
          <Button variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
        </Row>
      </Stack>
    );
  if (!recipe.data) return null;

  return (
    <RecipePortions
      {...props}
      cooks={cooks}
      recipeRecord={recipe.data}
      servings={servings}
      initialAmounts={eaters.map(
        ({ id }) =>
          usualAmounts.data?.amounts.find((row) => row.ledgerPartyId === id)
            ?.lastConfirmedAmount ??
          (eaters.length === 1 ? props.fallbackAmount : null) ?? {
            value: 1,
            unit:
              servings || cooks[0]?.batch.recipeServings ? "serving" : "batch",
          },
      )}
    />
  );
}

function discoveredPreparationSummary(
  batch: MealRecipePreparationOut,
): DiaryRecentPreparation {
  const weightLower = batch.yieldBasis.lowerGrams;
  const weightUpper = batch.yieldBasis.upperGrams ?? weightLower;
  const servingsLower =
    batch.recipeServings == null ? null : batch.recipeServings * batch.scale;
  const servingsUpper =
    batch.recipeServingsUpper == null
      ? servingsLower
      : batch.recipeServingsUpper * batch.scale;
  let usedGrams = batch.sharedGrams;
  let usedServings = 0;
  let otherLower = 0;
  let otherUpper = 0;
  const source = {
    kind: "recipe" as const,
    batch: batch.totals,
    yieldBasis: batch.yieldBasis,
    recipeYield: batch.recipeYield,
    servings: batch.recipeServings,
    servingsUpper: batch.recipeServingsUpper,
    scale: batch.scale,
  };
  let known = true;
  for (const { amount, intakeState } of batch.portions) {
    if (intakeState === "skipped") continue;
    const grams = safeConvertAmount(amount, [], "weight");
    if (grams.isOk()) {
      usedGrams += grams.value.value;
    } else if (servingsLower && /^servings?$/i.test(amount.unit)) {
      usedServings += amount.value;
    } else {
      const { batchShare } = calculateFoodAmount(amount, source);
      if (batchShare.status !== "complete") {
        known = false;
        break;
      }
      otherLower += batchShare.lower;
      otherUpper += batchShare.upper ?? batchShare.lower;
    }
  }
  const left = (
    basis: number | null,
    own: number,
    cross: number,
    crossBasis: number | null,
    other: number,
    precision: number,
  ) => {
    if (!known || !basis || (cross > 0 && !crossBasis)) return null;
    const remaining =
      basis * (1 - other - (crossBasis ? cross / crossBasis : 0)) - own;
    return Math.max(0, Math.floor(remaining * precision + 1e-6) / precision);
  };
  const remainingGrams = left(
    weightLower,
    usedGrams,
    usedServings,
    servingsLower,
    otherUpper,
    1,
  );
  const remainingGramsUpper = left(
    weightUpper,
    usedGrams,
    usedServings,
    servingsUpper,
    otherLower,
    1,
  );
  const remainingServings = left(
    servingsLower,
    usedServings,
    usedGrams,
    weightLower,
    otherUpper,
    100,
  );
  const remainingServingsUpper = left(
    servingsUpper,
    usedServings,
    usedGrams,
    weightUpper,
    otherLower,
    100,
  );
  return {
    mealRecipeId: batch.mealRecipeId,
    mealId: batch.sourceMeal.id,
    cookedOn: batch.sourceMeal.date,
    remainingGrams: remainingGrams || null,
    remainingServings: remainingServings || null,
    ...(remainingGramsUpper != null &&
    remainingGramsUpper > (remainingGrams ?? 0)
      ? { remainingGramsUpper }
      : {}),
    ...(remainingServingsUpper != null &&
    remainingServingsUpper > (remainingServings ?? 0)
      ? { remainingServingsUpper }
      : {}),
    totalYieldGrams: weightLower,
    ...(weightUpper != null && weightLower != null && weightUpper > weightLower
      ? { totalYieldGramsUpper: weightUpper }
      : {}),
  };
}

function RecipePortions({
  recipeId,
  name,
  date,
  mealType,
  targetMealId,
  eaters,
  onSaved,
  onCancel,
  cooks,
  recipeRecord,
  servings,
  initialAmounts,
  onPendingChange,
}: RecipeLogEditorProps & {
  cooks: readonly {
    summary: DiaryRecentPreparation;
    batch: MealRecipePreparationOut;
  }[];
  recipeRecord: DetailRecordOf<"recipe">;
  servings: number | null;
  initialAmounts: MealFoodAmount[];
}) {
  const yieldId = useId();
  const [selectedCookId, setSelectedCookId] = useState(
    cooks[0]?.summary.mealRecipeId,
  );
  const [preferNewBatch, setPreferNewBatch] = useState(cooks.length === 0);
  const chosen = cooks.find(
    ({ summary }) => summary.mealRecipeId === selectedCookId,
  );
  const leftover = chosen?.summary;
  const batch = chosen?.batch;
  const newBatch = preferNewBatch;
  const leftoverBecameUnavailable =
    !preferNewBatch && selectedCookId != null && !leftover;
  const [amounts, setAmounts] =
    useState<(MealFoodAmount | null)[]>(initialAmounts);
  const [actualYieldGrams, setActualYieldGrams] = useState<number | null>(null);
  const saving = useRef(false);
  const invalidate = useInvalidateMeals();
  const save = useMutation({
    ...diary.logRecipe.mutationOptions(),
    onSuccess: ({ mealId }) => {
      invalidate();
      toast.success(`${name} logged`);
      onSaved(mealId);
    },
    onSettled: () => {
      saving.current = false;
      onPendingChange?.(false);
    },
  });
  const costing = useQuery({
    ...recipeOperations.explainCosting.queryOptions({ id: recipeId }),
    enabled: newBatch,
  });
  const totals = costing.data?.computed.totals;
  const expectedYield = recipeYieldGrams(recipeRecord.yield ?? null);
  const yieldRange = recipeYieldGramRange(recipeRecord.yield ?? null);
  const yieldGrams = actualYieldGrams ?? yieldRange?.lower ?? null;
  const weighedPortions = amounts.some(
    (amount) =>
      amount != null && safeConvertAmount(amount, [], "weight").isOk(),
  );
  const warnings = newBatch
    ? servingYieldWarnings({
        servings,
        yieldGrams,
        actualYieldGrams,
        expectedYieldGrams: expectedYield,
        portionedByWeight: weighedPortions,
      })
    : batch?.warnings;
  const source: FoodAmountSource | null =
    newBatch && totals
      ? {
          kind: "recipe",
          batch: withMacros(totals),
          yieldBasis:
            yieldGrams != null
              ? {
                  kind: actualYieldGrams != null ? "actual" : "recipe",
                  lowerGrams: yieldGrams,
                  upperGrams:
                    actualYieldGrams == null
                      ? (yieldRange?.upper ?? null)
                      : null,
                }
              : { kind: "missing", lowerGrams: null, upperGrams: null },
          recipeYield: recipeRecord.yield ?? null,
          servings,
          servingsUpper: recipeServingBoundsForRead(recipeRecord)?.upper,
          scale: 1,
        }
      : !newBatch && batch
        ? {
            kind: "recipe",
            batch: batch.totals,
            yieldBasis: batch.yieldBasis,
            recipeYield: batch.recipeYield,
            servings: batch.recipeServings,
            servingsUpper: batch.recipeServingsUpper,
            scale: batch.scale,
          }
        : null;

  return (
    <Stack gap="sm">
      <h3 className="text-sm font-semibold">{name}</h3>
      <fieldset disabled={save.isPending} className="space-y-3">
        {(cooks.length > 0 || leftoverBecameUnavailable) && (
          <Stack gap="xs">
            <Row gap="xs" wrap>
              <Button
                disabled={cooks.length === 0}
                variant={newBatch ? "outline" : "default"}
                aria-pressed={!newBatch}
                onClick={() => setPreferNewBatch(false)}
              >
                Leftovers
              </Button>
              <Button
                variant={newBatch ? "default" : "outline"}
                aria-pressed={newBatch}
                onClick={() => setPreferNewBatch(true)}
              >
                New batch
              </Button>
            </Row>
            {!newBatch && cooks.length === 1 && leftover && (
              <Description size="xs">
                {recentPreparationText(leftover)}
              </Description>
            )}
            {!newBatch &&
              cooks.length > 0 &&
              (cooks.length > 1 || !leftover) && (
                <fieldset className="grid gap-1.5">
                  <legend className="mb-1 text-xs font-medium text-muted-foreground">
                    Cooked batches
                  </legend>
                  {cooks.map(({ summary }, index) => {
                    const selected = summary.mealRecipeId === selectedCookId;
                    const sameDay = cooks.filter(
                      (cook) => cook.summary.cookedOn === summary.cookedOn,
                    );
                    return (
                      <Button
                        key={summary.mealRecipeId}
                        type="button"
                        variant={selected ? "secondary" : "outline"}
                        aria-pressed={selected}
                        className="h-auto min-h-8 justify-start py-1.5 text-left whitespace-normal"
                        onClick={() => setSelectedCookId(summary.mealRecipeId)}
                      >
                        {sameDay.length > 1 && `Batch ${index + 1} · `}
                        {recentPreparationText(summary)}
                      </Button>
                    );
                  })}
                </fieldset>
              )}
          </Stack>
        )}
        {leftoverBecameUnavailable && (
          <Description size="xs" aria-live="polite">
            That leftover batch is no longer available. Choose another batch or
            start a new one.
          </Description>
        )}
        {newBatch && (
          <Stack gap="xs">
            <Label htmlFor={yieldId}>Actual cooked yield (g, optional)</Label>
            <NumberInput
              id={yieldId}
              value={actualYieldGrams}
              min={1}
              step={1}
              onValueChange={(value) =>
                setActualYieldGrams(value != null && value > 0 ? value : null)
              }
            />
          </Stack>
        )}
        {!newBatch && batch && (
          <LeftoverBatchChoices key={batch.mealRecipeId} batch={batch} />
        )}
        <ServingYieldWarnings warnings={warnings} />
        {eaters.map((eater, index) => {
          const amount = amounts[index] ?? null;
          const estimate = source ? calculateFoodAmount(amount, source) : null;
          return (
            <FoodAmountEditor
              key={eater.id}
              sourceKind="recipe"
              label={`${eater.name}’s portion`}
              amount={amount}
              onChange={(next) =>
                setAmounts((current) =>
                  current.map((entry, i) => (i === index ? next : entry)),
                )
              }
              estimate={estimate}
              nutritionProvenance={{
                source: "recipe",
                detail: null,
                usda: null,
              }}
              nutritionUnavailable={
                (!newBatch || !costing.isPending) &&
                (!estimate || !hasKnownEstimate(estimate.totals.nutrition.kcal))
              }
              nutritionFix={
                !newBatch && leftover?.totalYieldGrams == null && leftover
                  ? { kind: "batch", mealId: leftover.mealId }
                  : { kind: "recipe", recipeId }
              }
            />
          );
        })}
        {save.error && (
          <Description role="alert">{getErrorMessage(save.error)}</Description>
        )}
        <Row gap="sm">
          <Button
            type="button"
            disabled={
              save.isPending ||
              (!newBatch && !leftover) ||
              !eaters.length ||
              amounts.some((amount) => !amount)
            }
            onClick={() => {
              if (saving.current || (!newBatch && !leftover)) return;
              const portions = eaters.flatMap(({ id }, i) => {
                const amount = amounts[i];
                return amount ? [{ ledgerPartyId: id, amount }] : [];
              });
              if (!portions.length || portions.length !== eaters.length) return;
              saving.current = true;
              onPendingChange?.(true);
              const common = { date, mealType, targetMealId, portions };
              save.mutate(
                !newBatch && leftover
                  ? {
                      ...common,
                      mode: "existingPreparation",
                      mealRecipeId: leftover.mealRecipeId,
                    }
                  : { ...common, mode: "newBatch", recipeId, actualYieldGrams },
              );
            }}
          >
            {save.isPending
              ? "Logging…"
              : eaters.length === 2
                ? "Log for both"
                : "Log serving"}
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </Row>
      </fieldset>
    </Stack>
  );
}

function LeftoverBatchChoices({ batch }: { batch: MealRecipePreparationOut }) {
  const [review, setReview] = useState<PreparationDecisionReview | null>(null);
  const invalidate = useInvalidateMeals();
  const update = useMutation(
    meal.updateRecipe.mutationOptions({
      onSuccess: () => {
        setReview(null);
        invalidate();
      },
    }),
  );
  return (
    <>
      <Disclosure summary="Ingredient products for this batch">
        <MealRecipeProductChoices
          source={batch}
          decisions={review?.decisions ?? batch.decisions}
          disabled={update.isPending}
          onUpdate={(decisions) =>
            setReview({
              mealId: batch.sourceMeal.id,
              mealRecipeId: batch.mealRecipeId,
              previous: review ? review.previous : batch.decisions,
              decisions,
            })
          }
        />
      </Disclosure>
      {review && (
        <PreparationDecisionImpact
          request={review}
          onDismiss={() => setReview(null)}
          onSave={async ({ mealRecipeId, decisions, previous }, scale) => {
            await update.mutateAsync({
              id: mealRecipeId,
              decisions,
              expectedBatch: { scale, decisions: previous ?? {} },
            });
          }}
        />
      )}
    </>
  );
}
