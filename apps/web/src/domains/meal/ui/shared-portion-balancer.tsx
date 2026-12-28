import type { WPortionPlan } from "@cubby/recipebridge";
import type { DiarySavePreparationInput } from "@cubby/schemas/diary";
import type { MealRecipeId, MealShortcode } from "@cubby/schemas/identifiers";
import type {
  MealRecipePreparationChange,
  MealRecipePreparationOut,
} from "@cubby/schemas/meal";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCount } from "~/lib/number-format";
import { draftNumber, numberDraft, NumberInput } from "~/ui/forms/number-input";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  computeBudgetImpact,
  deltaFromTotals,
  computeDiaryPersonBudget,
  type DiaryPersonBudget,
} from "./diary-model";
import { BudgetImpactValue, SpokenMeasure } from "./meal-contributions";
import { amountRange, mealEstimateText } from "./meal-measurement";
import {
  planPortions,
  portionDrafts,
  portionLeftover,
  portionRequest,
  portionSupply,
  type PortionRequest,
} from "./portion-plan";
import { useInvalidateMeals } from "./use-meal-mutations";

export type DiaryPreparationTarget = {
  sourceMealId: MealShortcode;
  mealRecipeId: MealRecipeId;
} & (
  | { targetMealId: MealShortcode; targetSlot?: never }
  | {
      targetMealId?: never;
      targetSlot: Pick<DiarySavePreparationInput, "date" | "mealType">;
    }
);

type BalancerProps = DiaryPreparationTarget & {
  budgets: readonly DiaryPersonBudget[];
  onClose: () => void;
  onOpenFullSheet?: () => void;
};

export function SharedPortionBalancer({
  open,
  ...props
}: BalancerProps & { open: boolean }) {
  if (!open) return null;
  const { targetMealId, targetSlot, mealRecipeId } = props;
  return (
    <SharedPortionBalancerContent
      key={`${targetMealId ?? `${targetSlot?.date}:${targetSlot?.mealType}`}:${mealRecipeId}`}
      {...props}
    />
  );
}

const leftoverText = (value: number, unit: "g" | "serving") =>
  unit === "g"
    ? `${formatCount(value, 0)} g`
    : `${formatCount(value, 2)} ${value === 1 ? "serving" : "servings"}`;

function invalidPortions(
  previews: readonly { raw: string; value: number }[],
  sharedGramsText: string,
) {
  return (
    previews.some(
      ({ raw, value }) => raw !== "" && value === 0 && Number(raw) !== 0,
    ) ||
    !Number.isInteger(Number(sharedGramsText)) ||
    Number(sharedGramsText) < 0
  );
}

function needsPortionReview(
  preparation: MealRecipePreparationOut | undefined,
  targetMealId: MealShortcode | undefined,
  usesGrams: boolean,
) {
  return preparation?.portions.some(
    (portion) =>
      portion.targetMeal.id === targetMealId &&
      (portion.intakeState === "skipped" ||
        (usesGrams
          ? portion.grams == null
          : portion.amount.unit !== "serving")),
  );
}

/** Says which side of the batch each end of the range is on. */
function leftoverLabel(
  lower: number,
  upper: number | undefined,
  unit: "g" | "serving",
) {
  if (lower >= 0)
    return `${upper == null ? "" : "At least "}${leftoverText(lower, unit)} left over`;
  const over = `${leftoverText(-lower, unit)} over batch`;
  if (upper == null) return over;
  if (upper < 0) return `At least ${leftoverText(-upper, unit)} over batch`;
  return upper === 0
    ? `Up to ${over}`
    : `Up to ${leftoverText(upper, unit)} left or ${over}`;
}

function LeftoverBadge({
  request,
  assigned,
}: {
  request: PortionRequest;
  assigned: number;
}) {
  const leftover = portionLeftover(request, assigned);
  if (!leftover)
    return (
      <Badge variant="outline" size="xs">
        Leftovers unknown
      </Badge>
    );
  const { lower, upper } = leftover;
  return (
    <Badge variant={lower < 0 ? "warning" : "secondary"} size="xs">
      {leftoverLabel(lower, upper, request.unit)}
    </Badge>
  );
}

function PortionPlanActions({
  request,
  fit,
  assigned,
  suggested,
  onApply,
  onClear,
}: {
  request: PortionRequest;
  fit: WPortionPlan;
  assigned: number;
  suggested: boolean;
  onApply: (plan: WPortionPlan) => void;
  onClear: () => void;
}) {
  const divideAll = planPortions(request, "divide_by_budget");
  // Splits what is on the plates, or the whole batch when they are empty.
  const even = planPortions(request, "divide_by_share", assigned);
  const notes = new Set(
    [fit, divideAll].flatMap((plan) =>
      plan.status === "unsupported" ? [plan.message] : [],
    ),
  );
  // Entering an amount only helps when the amount is what is missing.
  if (even.status === "unsupported")
    notes.add(
      even.reason === "amount_unknown" || even.reason === "amount_ranged"
        ? "Enter an amount to split evenly."
        : even.message,
    );
  return (
    <>
      <Row gap="xs" wrap className="max-md:[&>button]:min-h-11">
        <Button
          type="button"
          size="xs"
          disabled={fit.status !== "planned"}
          onClick={() => onApply(fit)}
        >
          <AdjustIcon className="size-3" />
          Fit remaining budgets
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={divideAll.status !== "planned"}
          onClick={() => onApply(divideAll)}
        >
          Divide all
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={even.status !== "planned"}
          onClick={() => onApply(even)}
        >
          Split evenly
        </Button>
      </Row>
      {suggested ? (
        <Row align="center" gap="xs" wrap>
          <Description size="xs">
            Suggestions fit each person’s remaining calories.
          </Description>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="max-md:min-h-11"
            onClick={onClear}
          >
            Clear
          </Button>
        </Row>
      ) : null}
      {[...notes].map((note) => (
        <Description key={note} size="xs">
          {note}
        </Description>
      ))}
    </>
  );
}

function SharedPortionBalancerContent({
  targetMealId,
  targetSlot,
  sourceMealId,
  mealRecipeId,
  budgets,
  onClose,
  onOpenFullSheet,
}: BalancerProps) {
  const invalidate = useInvalidateMeals();
  const prepQuery = useQuery(
    meal.getPreparations.queryOptions({ mealId: sourceMealId }),
  );
  const preparation = prepQuery.data?.preparations.find(
    (entry) => entry.mealRecipeId === mealRecipeId,
  );

  const batchGrams = preparation?.yieldBasis.lowerGrams ?? null;
  const usesGrams = batchGrams != null;
  const defaultUnit = usesGrams ? "g" : "serving";

  const needsReview = needsPortionReview(preparation, targetMealId, usesGrams);
  const [initialValues, setInitialValues] = useState<Record<string, string>>(
    {},
  );
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [sharedGramsText, setSharedGramsText] = useState("");
  const [initialized, setInitialized] = useState(false);
  // Until someone edits, the fields follow the suggested fit.
  const [suggesting, setSuggesting] = useState(false);

  useEffect(() => {
    if (!preparation || initialized) return;
    const nextDrafts: Record<string, string> = {};
    for (const budget of budgets) {
      const existing = preparation.portions.find(
        (portion) =>
          portion.targetMeal.id === targetMealId &&
          portion.eater.id === budget.eater.id,
      );
      if (existing) {
        if (usesGrams && existing.grams != null) {
          nextDrafts[budget.eater.id] = String(existing.grams);
        } else {
          nextDrafts[budget.eater.id] = String(existing.amount.value);
        }
      } else {
        nextDrafts[budget.eater.id] = "";
      }
    }
    setInitialValues(nextDrafts);
    setDraftValues(nextDrafts);
    // Never offer to replace portions that were already chosen.
    setSuggesting(
      budgets.length > 1 &&
        preparation.closedAt == null &&
        Object.values(nextDrafts).every((value) => value === ""),
    );
    setSharedGramsText(
      preparation.sharedGrams > 0 ? String(preparation.sharedGrams) : "",
    );
    setInitialized(true);
  }, [preparation, initialized, budgets, targetMealId, usesGrams]);

  // React Compiler cannot prove the query's `preparation` stays unmutated after
  // these memos; nothing writes to it, so the manual memoization stays.
  /* oxlint-disable react/preserve-manual-memoization */
  const baseBudgets = useMemo(() => {
    if (!preparation) return budgets;
    return budgets.map((budget) =>
      computeDiaryPersonBudget(
        { foods: budget.projectedFoods },
        budget.eater,
        budget.targets,
        (food) =>
          food.sourceKind === "recipe" &&
          food.mealRecipeId === preparation.mealRecipeId &&
          food.meal.id === targetMealId,
      ),
    );
  }, [budgets, preparation, targetMealId]);

  const eaterIds = useMemo(
    () => new Set(budgets.map(({ eater }) => eater.id)),
    [budgets],
  );
  const request = useMemo(
    () =>
      preparation
        ? portionRequest(
            preparation,
            portionSupply(preparation, {
              targetMealId,
              eaterIds,
              sharedGrams: Number(sharedGramsText),
            }),
            baseBudgets,
          )
        : null,
    [preparation, targetMealId, eaterIds, sharedGramsText, baseBudgets],
  );
  const fit = useMemo(
    () => (request ? planPortions(request, "fit_budgets") : null),
    [request],
  );
  const suggested = suggesting && fit?.status === "planned" ? fit : null;
  const portionValues = useMemo(
    () => (suggested ? portionDrafts(suggested, baseBudgets) : draftValues),
    [suggested, baseBudgets, draftValues],
  );

  const previews = useMemo(() => {
    if (!preparation) return [];
    return baseBudgets.map((baseBudget) => {
      const raw = (portionValues[baseBudget.eater.id] ?? "").trim();
      const parsed = Number(raw);
      const valid = raw !== "" && Number.isFinite(parsed) && parsed > 0;
      const calc = valid
        ? calculateFoodAmount(
            { value: parsed, unit: defaultUnit },
            {
              kind: "recipe",
              batch: preparation.totals,
              yieldBasis: preparation.yieldBasis,
              recipeYield: preparation.recipeYield,
              servings: preparation.recipeServings,
              servingsUpper: preparation.recipeServingsUpper,
              scale: preparation.scale,
            },
          )
        : null;
      const impact = computeBudgetImpact(
        baseBudget,
        calc ? deltaFromTotals(calc.totals) : null,
      );
      return {
        eater: baseBudget.eater,
        raw,
        value: valid ? parsed : 0,
        calc,
        impact,
      };
    });
  }, [preparation, baseBudgets, portionValues, defaultUnit]);

  const currentAssignedHere = previews.reduce((acc, row) => acc + row.value, 0);

  /* oxlint-enable react/preserve-manual-memoization */

  const saveOptions = {
    onSuccess: () => {
      invalidate();
      toast.success("Shared portions updated");
      onClose();
    },
    onError: (error: unknown) => {
      showErrorToast(error);
    },
  };
  const save = useMutation(meal.savePreparation.mutationOptions(saveOptions));
  const saveToSlot = useMutation(
    diary.savePreparation.mutationOptions(saveOptions),
  );
  const isSaving = save.isPending || saveToSlot.isPending;

  const editPortions = (next: Record<string, string>) => {
    setSuggesting(false);
    setDraftValues(next);
  };
  const editPortion = (eaterId: string, text: string) =>
    editPortions({ ...portionValues, [eaterId]: text });
  const applyPlan = (plan: WPortionPlan) => {
    if (plan.status === "planned")
      editPortions(portionDrafts(plan, baseBudgets));
  };
  const invalidDraft = invalidPortions(previews, sharedGramsText);
  const canSave = initialized && !needsReview && !invalidDraft;
  const handleSubmit = () => {
    if (!preparation || !canSave) return;
    const parsedShared =
      sharedGramsText.trim() === ""
        ? 0
        : Math.max(0, Math.round(Number(sharedGramsText)));
    const input = {
      mealRecipeId: preparation.mealRecipeId,
      ...(preparation.preparedHere && Number.isFinite(parsedShared)
        ? { sharedGrams: parsedShared }
        : {}),
    };
    if (targetSlot) {
      saveToSlot.mutate({
        ...input,
        ...targetSlot,
        portions: previews
          .filter((row) => row.value > 0)
          .map((row) => ({
            ledgerPartyId: row.eater.id,
            amount: { value: row.value, unit: defaultUnit },
            intakeIntent: "planned",
          })),
      });
      return;
    }
    const changes: MealRecipePreparationChange[] = [];
    for (const row of previews) {
      // Leave untouched entries in the unit originally logged, including servings.
      if (row.raw === (initialValues[row.eater.id] ?? "")) continue;
      const hadExisting = preparation.portions.some(
        (portion) =>
          portion.targetMeal.id === targetMealId &&
          portion.eater.id === row.eater.id,
      );
      if (row.value > 0) {
        changes.push({
          action: "set",
          mealId: targetMealId,
          ledgerPartyId: row.eater.id,
          amount: { value: row.value, unit: defaultUnit },
          ...(hadExisting ? {} : { intakeIntent: "planned" as const }),
        });
      } else if (hadExisting) {
        changes.push({
          action: "remove",
          mealId: targetMealId,
          ledgerPartyId: row.eater.id,
        });
      }
    }
    save.mutate({ ...input, changes });
  };

  const stepAmount = usesGrams ? 25 : 0.25;

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !isSaving) onClose();
      }}
      size="lg"
      title="Balance portions"
      description={preparation?.recipe.name}
      onCancel={onClose}
      primary={{
        label: "Save portions",
        pending: isSaving,
        disabled: !canSave,
        onClick: handleSubmit,
      }}
      footer={
        onOpenFullSheet ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              onClose();
              onOpenFullSheet();
            }}
          >
            Yield & containers
          </Button>
        ) : undefined
      }
    >
      {prepQuery.isLoading ? (
        <LoadingLine label="Loading recipe preparation…" />
      ) : prepQuery.error ? (
        <InlineLoadFailure
          title="Couldn't load the recipe preparation"
          error={prepQuery.error}
          onRetry={() => void prepQuery.refetch()}
        />
      ) : !preparation ? (
        <Description>
          This recipe preparation could not be found on the meal.
        </Description>
      ) : needsReview ? (
        <Description>
          Review skipped portions or amounts without a conversion in the{" "}
          <EntityRefLink entity="meal" id={sourceMealId} name="original meal" />{" "}
          before balancing.
        </Description>
      ) : (
        <Stack gap="md">
          {invalidDraft && (
            <p role="alert">
              Use nonnegative amounts and whole grams for shared food.
            </p>
          )}
          <Panel
            tone="muted"
            flush
            className="flex flex-wrap items-center justify-between gap-2 border border-hairline-soft p-3"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="font-medium text-foreground-strong">
                Batch ({formatCount(preparation.scale, 2)}×)
              </span>
              <span className="font-mono text-muted-foreground tabular-nums">
                <SpokenMeasure
                  {...mealEstimateText(
                    preparation.totals.nutrition.kcal,
                    "kcal",
                    "kcal",
                  )}
                />
                {" · Protein "}
                <SpokenMeasure
                  {...mealEstimateText(
                    preparation.totals.nutrition.protein,
                    "macro",
                    "g",
                  )}
                />
              </span>
              {batchGrams != null ? (
                <Badge variant="secondary" size="xs">
                  <SpokenMeasure
                    {...amountRange(
                      batchGrams,
                      preparation.actualYieldGrams ??
                        preparation.yieldBasis.upperGrams ??
                        batchGrams,
                      0,
                    )}
                  />{" "}
                  g yield
                </Badge>
              ) : (
                <Badge variant="outline" size="xs">
                  No gram yield · using servings
                </Badge>
              )}
              {request ? (
                <LeftoverBadge
                  request={request}
                  assigned={currentAssignedHere}
                />
              ) : null}
            </div>
            {request && fit && budgets.length > 1 ? (
              <PortionPlanActions
                request={request}
                fit={fit}
                assigned={currentAssignedHere}
                suggested={suggested != null}
                onApply={applyPlan}
                onClear={() => editPortions({})}
              />
            ) : null}
          </Panel>

          <div className="grid gap-3 md:grid-cols-2">
            {previews.map((row) => {
              return (
                <Panel key={row.eater.id} tone="default" className="p-3">
                  <Stack gap="sm">
                    <Row align="center" justify="between" gap="xs">
                      <span className="text-sm font-semibold text-foreground-strong">
                        {row.eater.name}
                      </span>
                      {row.calc ? (
                        <span className="font-mono text-xs text-muted-foreground tabular-nums">
                          <SpokenMeasure
                            {...mealEstimateText(
                              row.calc.totals.nutrition.kcal,
                              "kcal",
                              "kcal",
                            )}
                          />
                          {" · Protein "}
                          <SpokenMeasure
                            {...mealEstimateText(
                              row.calc.totals.nutrition.protein,
                              "macro",
                              "g",
                            )}
                          />
                        </span>
                      ) : (
                        <span className="text-2xs text-muted-foreground">
                          Not eating
                        </span>
                      )}
                    </Row>

                    <Row
                      align="center"
                      gap="xs"
                      className="max-md:[&>button]:min-h-11 max-md:[&>button]:min-w-11"
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Decrease ${row.eater.name} portion`}
                        onClick={() => {
                          const next = Math.max(0, row.value - stepAmount);
                          editPortion(
                            row.eater.id,
                            next === 0 ? "" : String(next),
                          );
                        }}
                      >
                        −{stepAmount}
                      </Button>
                      <NumberInput
                        min={0}
                        step="any"
                        align="right"
                        aria-label={`${row.eater.name} amount in ${defaultUnit}`}
                        className="flex-1"
                        endAdornment={defaultUnit}
                        placeholder="0"
                        value={draftNumber(row.raw)}
                        onValueChange={(next) =>
                          editPortion(row.eater.id, numberDraft(next))
                        }
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Increase ${row.eater.name} portion`}
                        onClick={() => {
                          const next =
                            Math.round((row.value + stepAmount) * 100) / 100;
                          editPortion(row.eater.id, String(next));
                        }}
                      >
                        +{stepAmount}
                      </Button>
                    </Row>

                    <Panel
                      tone="muted"
                      flush
                      className="grid grid-cols-2 gap-2 p-2 text-2xs"
                    >
                      <div>
                        <div className="text-muted-foreground">
                          After · Calories
                        </div>
                        <div className="font-mono font-medium tabular-nums">
                          <BudgetImpactValue
                            value={row.impact.kcal}
                            nutrient="kcal"
                          />
                        </div>
                      </div>
                      <div>
                        <div className="text-muted-foreground">
                          After · Protein
                        </div>
                        <div className="font-mono font-medium tabular-nums">
                          <BudgetImpactValue
                            value={row.impact.protein}
                            nutrient="protein"
                          />
                        </div>
                      </div>
                    </Panel>
                  </Stack>
                </Panel>
              );
            })}
          </div>

          {preparation.preparedHere && usesGrams ? (
            <Row align="center" justify="between" gap="sm" wrap>
              <Label
                htmlFor="balancer-shared-grams"
                className="text-xs text-muted-foreground"
              >
                Shared with guests (g, excluded from personal intake)
              </Label>
              <NumberInput
                id="balancer-shared-grams"
                min={0}
                step={1}
                align="right"
                inputMode="numeric"
                className="w-28"
                endAdornment="g"
                placeholder="0"
                value={draftNumber(sharedGramsText)}
                onValueChange={(next) => setSharedGramsText(numberDraft(next))}
              />
            </Row>
          ) : null}
        </Stack>
      )}
    </Overlay>
  );
}
