import type { DiarySavePreparationInput } from "@cubby/schemas/diary";
import type { MealRecipeId, MealShortcode } from "@cubby/schemas/identifiers";
import type {
  MealRecipePreparationChange,
  MealRecipePreparationOut,
} from "@cubby/schemas/meal";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCount } from "~/lib/number-format";
import { compactEstimateText } from "~/lib/nutrition-format";
import { draftNumber, numberDraft, NumberInput } from "~/ui/forms/number-input";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { Well } from "~/ui/surfaces/sunroom";

import {
  computeBudgetImpact,
  deltaFromTotals,
  estimateValue,
  suggestBalancedPortionGrams,
  type DiaryPersonBudget,
} from "./diary-model";
import { useInvalidateMeals } from "./use-meal-mutations";

function effectiveBatchGrams(prep: MealRecipePreparationOut): number | null {
  if (prep.actualYieldGrams != null) return prep.actualYieldGrams;
  if (prep.estimatedYieldGrams != null) return prep.estimatedYieldGrams;
  if (prep.yieldBasis.kind !== "missing") return prep.yieldBasis.lowerGrams;
  return null;
}

function subtractExistingFromBudget(
  budget: DiaryPersonBudget,
  existingPortion: MealRecipePreparationOut["portions"][number] | undefined,
): DiaryPersonBudget {
  if (!existingPortion) return budget;
  const exKcal = estimateValue(existingPortion.totals.nutrition.kcal) ?? 0;
  const exProtein =
    estimateValue(existingPortion.totals.nutrition.protein) ?? 0;
  const exCarbs = estimateValue(existingPortion.totals.nutrition.carbs) ?? 0;
  const exFat = estimateValue(existingPortion.totals.nutrition.fat) ?? 0;

  const adjustRow = (row: DiaryPersonBudget["macros"]["kcal"], sub: number) => {
    const nextActual =
      row.actualValue != null ? Math.max(0, row.actualValue - sub) : null;
    const nextProjected =
      row.projectedValue != null ? Math.max(0, row.projectedValue - sub) : null;
    return {
      ...row,
      actualValue: nextActual,
      projectedValue: nextProjected,
      remaining:
        row.target != null && nextActual != null
          ? row.target - nextActual
          : null,
      projectedRemaining:
        row.target != null && nextProjected != null
          ? row.target - nextProjected
          : null,
    };
  };

  return {
    ...budget,
    macros: {
      ...budget.macros,
      kcal: adjustRow(budget.macros.kcal, exKcal),
      protein: adjustRow(budget.macros.protein, exProtein),
      carbs: adjustRow(budget.macros.carbs, exCarbs),
      fat: adjustRow(budget.macros.fat, exFat),
    },
  };
}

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

  const batchGrams = preparation ? effectiveBatchGrams(preparation) : null;
  const usesGrams = batchGrams != null;
  const defaultUnit = usesGrams ? "g" : "serving";

  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [sharedGramsText, setSharedGramsText] = useState("");
  const [initialized, setInitialized] = useState(false);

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
          nextDrafts[budget.eater.id] = String(Math.round(existing.grams));
        } else {
          nextDrafts[budget.eater.id] = String(existing.amount.value);
        }
      } else {
        nextDrafts[budget.eater.id] = "";
      }
    }
    setDraftValues(nextDrafts);
    setSharedGramsText(
      preparation.sharedGrams > 0 ? String(preparation.sharedGrams) : "",
    );
    setInitialized(true);
  }, [preparation, initialized, budgets, targetMealId, usesGrams]);

  const baseBudgets = useMemo(() => {
    if (!preparation) return budgets;
    return budgets.map((budget) => {
      const existing = preparation.portions.find(
        (portion) =>
          portion.targetMeal.id === targetMealId &&
          portion.eater.id === budget.eater.id,
      );
      return subtractExistingFromBudget(budget, existing);
    });
  }, [budgets, preparation, targetMealId]);

  const previews = useMemo(() => {
    if (!preparation) return [];
    return baseBudgets.map((baseBudget) => {
      const raw = (draftValues[baseBudget.eater.id] ?? "").trim();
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
              scale: preparation.scale,
            },
          )
        : null;
      const impact = computeBudgetImpact(
        baseBudget,
        deltaFromTotals(calc?.totals ?? null),
      );
      return {
        eater: baseBudget.eater,
        raw,
        value: valid ? parsed : 0,
        calc,
        impact,
      };
    });
  }, [preparation, baseBudgets, draftValues, defaultUnit]);

  const currentAssignedHere = previews.reduce((acc, row) => acc + row.value, 0);

  const otherMealAssignedGrams = useMemo(() => {
    if (!preparation) return 0;
    return preparation.portions
      .filter((portion) => portion.targetMeal.id !== targetMealId)
      .reduce((acc, portion) => acc + (portion.grams ?? 0), 0);
  }, [preparation, targetMealId]);

  const availableBatchGrams =
    batchGrams != null
      ? Math.max(
          0,
          Math.round(
            batchGrams -
              otherMealAssignedGrams -
              (Number(sharedGramsText) > 0 ? Number(sharedGramsText) : 0),
          ),
        )
      : null;

  const remainingAfterHere =
    availableBatchGrams != null
      ? availableBatchGrams - Math.round(currentAssignedHere)
      : null;

  const saveOptions = {
    onSuccess: () => {
      invalidate();
      toast.success("Shared portions updated");
      onClose();
    },
    onError: (error: unknown) => {
      toast.error(getErrorMessage(error) || "Failed to save portions");
    },
  };
  const save = useMutation(meal.savePreparation.mutationOptions(saveOptions));
  const saveToSlot = useMutation(
    diary.savePreparation.mutationOptions(saveOptions),
  );
  const isSaving = save.isPending || saveToSlot.isPending;

  const handleAutoBalance = () => {
    if (!usesGrams) return;
    const pool =
      currentAssignedHere > 0
        ? currentAssignedHere
        : availableBatchGrams != null && availableBatchGrams > 0
          ? availableBatchGrams
          : 500;
    const split = suggestBalancedPortionGrams(pool, baseBudgets);
    setDraftValues((prev) => {
      const next = { ...prev };
      for (const [partyId, grams] of split) {
        next[partyId] = String(grams);
      }
      return next;
    });
  };

  const handleEvenSplit = () => {
    if (budgets.length === 0) return;
    if (usesGrams) {
      const pool =
        currentAssignedHere > 0
          ? currentAssignedHere
          : availableBatchGrams != null && availableBatchGrams > 0
            ? availableBatchGrams
            : 400;
      const each = Math.round(pool / budgets.length);
      setDraftValues(
        Object.fromEntries(budgets.map((b) => [b.eater.id, String(each)])),
      );
    } else {
      const servings =
        preparation?.recipeServings != null
          ? (preparation.recipeServings * preparation.scale) / budgets.length
          : 1;
      const rounded = Math.round(servings * 10) / 10;
      setDraftValues(
        Object.fromEntries(budgets.map((b) => [b.eater.id, String(rounded)])),
      );
    }
  };

  const handleSubmit = () => {
    if (!preparation) return;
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
      title={
        preparation
          ? `Balance portions · ${preparation.recipe.name}`
          : "Balance shared portions"
      }
      description="Adjust each member’s portion and watch both daily budgets update before saving."
      onCancel={onClose}
      primary={{
        label: "Save portions",
        pending: isSaving,
        disabled: !preparation,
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
        <p role="alert" className="text-sm text-destructive">
          {getErrorMessage(prepQuery.error)}
        </p>
      ) : !preparation ? (
        <Description>
          This recipe preparation could not be found on the meal.
        </Description>
      ) : (
        <Stack gap="md">
          <Well className="flex flex-wrap items-center justify-between gap-2 border border-hairline-soft p-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="font-medium text-foreground-strong">
                Batch ({formatCount(preparation.scale, 2)}×)
              </span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {compactEstimateText(preparation.totals.nutrition.kcal, "kcal")}{" "}
                kcal · P{" "}
                {compactEstimateText(
                  preparation.totals.nutrition.protein,
                  "macro",
                )}
                g
              </span>
              {batchGrams != null ? (
                <Badge variant="secondary" size="xs">
                  {formatCount(Math.round(batchGrams), 0)} g yield
                </Badge>
              ) : (
                <Badge variant="outline" size="xs">
                  No gram yield · using servings
                </Badge>
              )}
              {remainingAfterHere != null ? (
                <Badge
                  variant={remainingAfterHere < 0 ? "warning" : "secondary"}
                  size="xs"
                >
                  {remainingAfterHere >= 0
                    ? `${formatCount(remainingAfterHere, 0)} g left for leftovers`
                    : `${formatCount(Math.abs(remainingAfterHere), 0)} g over batch`}
                </Badge>
              ) : null}
            </div>
            <Row gap="xs" wrap>
              {usesGrams && budgets.length > 1 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={handleAutoBalance}
                >
                  <AdjustIcon className="size-3" />
                  Balance to kcal left
                </Button>
              ) : null}
              {budgets.length > 1 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleEvenSplit}
                >
                  Split evenly
                </Button>
              ) : null}
            </Row>
          </Well>

          <div className="grid gap-3 md:grid-cols-2">
            {previews.map((row) => {
              const afterKcal = row.impact.afterRemainingKcal;
              const afterProtein = row.impact.afterRemainingProtein;
              const overKcal = afterKcal != null && afterKcal < 0;
              return (
                <Panel key={row.eater.id} tone="default" className="p-3">
                  <Stack gap="sm">
                    <Row align="center" justify="between" gap="xs">
                      <span className="text-sm font-semibold text-foreground-strong">
                        {row.eater.name}
                      </span>
                      {row.calc ? (
                        <span className="font-mono text-xs text-muted-foreground tabular-nums">
                          {compactEstimateText(
                            row.calc.totals.nutrition.kcal,
                            "kcal",
                          )}{" "}
                          kcal · P{" "}
                          {compactEstimateText(
                            row.calc.totals.nutrition.protein,
                            "macro",
                          )}
                          g
                        </span>
                      ) : (
                        <span className="text-2xs text-muted-foreground">
                          Not eating
                        </span>
                      )}
                    </Row>

                    <Row align="center" gap="xs">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Decrease ${row.eater.name} portion`}
                        onClick={() => {
                          const next = Math.max(0, row.value - stepAmount);
                          setDraftValues((prev) => ({
                            ...prev,
                            [row.eater.id]: next === 0 ? "" : String(next),
                          }));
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
                          setDraftValues((prev) => ({
                            ...prev,
                            [row.eater.id]: numberDraft(next),
                          }))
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
                          setDraftValues((prev) => ({
                            ...prev,
                            [row.eater.id]: String(next),
                          }));
                        }}
                      >
                        +{stepAmount}
                      </Button>
                    </Row>

                    <Well className="grid grid-cols-2 gap-2 p-2 text-2xs">
                      <div>
                        <div className="text-muted-foreground">
                          After · Calories
                        </div>
                        <div
                          className={cn(
                            "font-mono font-medium tabular-nums",
                            overKcal
                              ? "text-warning-ink"
                              : "text-foreground-strong",
                          )}
                        >
                          {afterKcal != null
                            ? overKcal
                              ? `${formatCount(Math.abs(Math.round(afterKcal)), 0)} over`
                              : `${formatCount(Math.round(afterKcal), 0)} left`
                            : row.impact.afterProjectedKcal != null
                              ? `${formatCount(Math.round(row.impact.afterProjectedKcal), 0)} kcal`
                              : "—"}
                        </div>
                      </div>
                      <div>
                        <div className="text-muted-foreground">
                          After · Protein
                        </div>
                        <div className="font-mono font-medium text-foreground-strong tabular-nums">
                          {afterProtein != null
                            ? afterProtein < 0
                              ? `${formatCount(Math.abs(Math.round(afterProtein)), 0)}g over`
                              : `${formatCount(Math.round(afterProtein), 0)}g left`
                            : row.impact.afterProjectedProtein != null
                              ? `${formatCount(Math.round(row.impact.afterProjectedProtein), 0)} g`
                              : "—"}
                        </div>
                      </div>
                    </Well>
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
