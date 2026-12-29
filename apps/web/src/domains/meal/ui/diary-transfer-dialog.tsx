import type { DiaryFoodDraft } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type LedgerPartyShortcode,
  type MealShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  mealTypeValues,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  mealChoiceLabel,
  repeatFoodEvidence,
  sortMealsChronologically,
} from "./diary-model";
import { useInvalidateMeals } from "./use-meal-mutations";

export function DiaryTransferDialog({
  food,
  memberId,
  action,
  onClose,
}: {
  food: MealNutritionFood;
  memberId: LedgerPartyShortcode;
  action: "move" | "copy";
  onClose: () => void;
}) {
  const invalidate = useInvalidateMeals();
  const [date, setDate] = useState(food.meal.date);
  const [mealType, setMealType] = useState<MealType>(
    fieldValueOf(food.meal.fields.mealType) ?? "dinner",
  );
  const [targetId, setTargetId] = useState<MealShortcode>();
  const targets = useQuery(meal.getNutrition.queryOptions({ date }));
  const targetMeals = useMemo(
    () =>
      sortMealsChronologically(targets.data?.meals ?? []).filter(
        (entry) => fieldValueOf(entry.fields.mealType) === mealType,
      ),
    [mealType, targets.data?.meals],
  );
  const safeTargetId = targetMeals.some((entry) => entry.id === targetId)
    ? targetId
    : targetMeals.length === 1
      ? targetMeals[0]?.id
      : undefined;
  const move = useMutation(diary.move.mutationOptions());
  const copy = useMutation(diary.log.mutationOptions());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const sameMeal = safeTargetId === food.meal.id;
  const invalid =
    (action === "move" && sameMeal) ||
    (targetMeals.length > 1 && !safeTargetId);
  const canCopy = food.sourceKind === "manual" || food.amount != null;

  async function submit() {
    if (
      busy ||
      invalid ||
      !targets.isSuccess ||
      (action === "copy" && !canCopy)
    )
      return;
    setError(undefined);
    setBusy(true);
    try {
      if (action === "move") {
        await move.mutateAsync({
          entry:
            food.sourceKind === "recipe"
              ? {
                  entryKind: "recipePortion",
                  mealRecipeId: food.mealRecipeId,
                  mealId: food.meal.id,
                  ledgerPartyId: memberId,
                }
              : { entryKind: "food", id: food.id, mealId: food.meal.id },
          date,
          mealType,
          targetMealId: safeTargetId,
        });
      } else {
        if (food.sourceKind === "recipe") return;
        const common = {
          ledgerPartyId: memberId,
          isEstimate: food.isEstimate,
          evidence: repeatFoodEvidence(food.evidence, true),
        };
        const entry: DiaryFoodDraft | null =
          food.sourceKind === "manual"
            ? {
                ...common,
                sourceKind: "manual",
                ...(food.usda
                  ? {
                      fdcId: food.usda.food.fdcId,
                      portionDescription: food.usda.portionDescription,
                    }
                  : {}),
                amount: food.amount,
                name: food.name,
                nutrients: food.nutrients,
              }
            : food.amount == null
              ? null
              : food.sourceKind === "product"
                ? {
                    ...common,
                    sourceKind: "product",
                    productId: food.productId,
                    amount: food.amount,
                  }
                : {
                    ...common,
                    sourceKind: "ingredient",
                    ingredientId: food.ingredientId,
                    amount: food.amount,
                  };
        if (!entry) return;
        await copy.mutateAsync({
          date,
          mealType,
          targetMealId: safeTargetId,
          intakeIntent: "planned",
          entries: [entry],
        });
      }
      invalidate();
      toast.success(
        action === "move" ? "Portion moved" : "Portion copied as planned",
      );
      onClose();
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="sm"
      title={`${action === "move" ? "Move" : "Copy"} ${food.name}`}
      description={
        action === "move"
          ? "Choose a date and meal for this portion."
          : "Copy this portion as planned."
      }
      onCancel={busy ? undefined : onClose}
      primary={{
        label: action === "move" ? "Move portion" : "Copy portion",
        pending: busy,
        disabled:
          !targets.isSuccess || invalid || (action === "copy" && !canCopy),
        onClick: () => void submit(),
      }}
    >
      <div className="grid gap-3">
        <DatePickerInput
          value={date}
          aria-label="Destination date"
          disabled={busy}
          onChange={(next) => {
            if (!next) return;
            setTargetId(undefined);
            setDate(next);
          }}
        />
        <fieldset disabled={busy} className="flex flex-wrap gap-1.5">
          <legend className="mb-1 text-xs font-medium">Meal slot</legend>
          {mealTypeValues.map((slot) => (
            <Button
              key={slot}
              type="button"
              size="xs"
              aria-pressed={slot === mealType}
              variant={slot === mealType ? "secondary" : "outline"}
              onClick={() => {
                setMealType(slot);
                setTargetId(undefined);
              }}
            >
              {MEAL_TYPE_LABELS[slot]}
            </Button>
          ))}
        </fieldset>
        {targetMeals.length > 1 ? (
          <fieldset disabled={busy} className="flex flex-wrap gap-1.5">
            <legend className="mb-1 text-xs font-medium">
              Destination meal
            </legend>
            {targetMeals.map((entry) => (
              <Button
                key={entry.id}
                type="button"
                size="xs"
                aria-pressed={entry.id === safeTargetId}
                variant={entry.id === safeTargetId ? "secondary" : "outline"}
                onClick={() => setTargetId(entry.id)}
              >
                {mealChoiceLabel(entry)}
              </Button>
            ))}
          </fieldset>
        ) : null}
        {targets.isLoading ? (
          <LoadingLine label="Loading destination meals…" />
        ) : null}
        {targets.isError ? (
          <InlineLoadFailure
            title="Couldn't load destination meals"
            error={targets.error}
            onRetry={() => void targets.refetch()}
          />
        ) : null}
        {targets.isSuccess && targetMeals.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            A new meal will be created.
          </p>
        ) : null}
        {invalid ? (
          <p className="text-xs text-muted-foreground">
            {sameMeal
              ? "Choose a different meal."
              : "Choose a destination meal."}
          </p>
        ) : null}
        {action === "copy" && !canCopy ? (
          <p className="text-xs text-muted-foreground">
            Set an amount before copying.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </Overlay>
  );
}
