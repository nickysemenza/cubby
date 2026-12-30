import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { fieldEmptyLabel } from "@cubby/schemas/field-envelope-presentation";
import type {
  LedgerPartyShortcode,
  MealRecipeId,
  MealShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { LEFTOVER_WINDOW_DAYS } from "@cubby/schemas/values/client-constants";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityFilterOptions } from "~/integrations/tanstack-query/generated/domains/entityFilterOptions.gen";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { formatYieldContainersLabel } from "~/lib/preparation-yield";

import { recipeOrdinal } from "../meal-format";
import type {
  PreparationEaterOption,
  PreparationSaveRequest,
  PreparationTargetOption,
} from "./types";

export type PreparationSourceChoice = {
  value: string;
  mealId: MealShortcode;
  mealRecipeId: string;
  label: string;
};

export type PreparationDecisionReview = {
  mealId: MealShortcode;
  mealRecipeId: MealRecipeId;
  previous: RecipeDecisions | undefined;
  decisions: RecipeDecisions;
};

function sourceChoicesFor(
  meals: MealOut[] | undefined,
  beforeDate: string,
  currentMealId: MealShortcode,
): PreparationSourceChoice[] {
  return (
    meals
      ?.filter(
        (target) => target.date <= beforeDate && target.id !== currentMealId,
      )
      .flatMap((target) =>
        target.recipes
          .filter((recipe) => recipe.closedAt == null)
          .map((recipe, index, openRecipes) => {
            const ordinal = recipeOrdinal(openRecipes, recipe.recipeId, index);
            const containers = formatYieldContainersLabel(recipe.yieldDetails);
            const madeGrams =
              recipe.actualYieldGrams ?? recipe.estimatedYieldGrams;
            const meta = [
              madeGrams != null ? `${formatCount(madeGrams, 0)} g` : null,
              containers,
            ]
              .filter(Boolean)
              .join(" · ");
            return {
              value: `${target.id}:${recipe.id}`,
              mealId: target.id,
              mealRecipeId: recipe.id,
              label: `${recipe.recipe.name}${ordinal ? ` · ${ordinal}` : ""} · ${target.name ?? target.date}${meta ? ` (${meta})` : ""}`,
            };
          }),
      ) ?? []
  );
}

export function useMealPreparationController({
  mealId,
  mealDate,
  invalidate,
  onSaved,
}: {
  mealId: MealShortcode;
  mealDate: string | undefined;
  invalidate: () => void;
  onSaved?: () => void;
}) {
  const [openMealRecipeId, setOpenMealRecipeId] = useState<string | null>(null);
  const [sourceOpenError, setSourceOpenError] = useState<string | null>(null);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [sourceSelectionId, setSourceSelectionId] = useState<string | null>(
    null,
  );
  const [decisionReview, setDecisionReview] =
    useState<PreparationDecisionReview | null>(null);
  const preparationQuery = useQuery(
    mealOperations.getPreparations.queryOptions({ mealId }),
  );
  const rangeAnchor = mealDate ?? "1970-01-01";
  const rangeStart = shiftPlainDate(rangeAnchor, -30);
  const rangeEnd = shiftPlainDate(rangeAnchor, 30);
  const targetMealsQuery = useQuery({
    ...mealOperations.getByDateRange.queryOptions({
      from: rangeStart,
      to: rangeEnd,
    }),
    enabled: mealDate != null && openMealRecipeId != null,
  });
  const sourceMealsQuery = useQuery({
    ...mealOperations.getByDateRange.queryOptions({
      from: shiftPlainDate(rangeAnchor, -LEFTOVER_WINDOW_DAYS),
      to: rangeAnchor,
    }),
    enabled: mealDate != null && sourcePickerOpen,
  });
  const eatersQuery = useQuery({
    ...entityFilterOptions.filterOptions.queryOptions({
      source: "entity",
      entity: "ledgerParty",
      search: "",
      selectedIds: [],
      include: ["kind"],
      limit: 1000,
    }),
    enabled: openMealRecipeId != null,
  });
  const targetMeals: PreparationTargetOption[] =
    targetMealsQuery.data
      ?.map((target): PreparationTargetOption => ({
        id: target.id,
        date: target.date,
        displayName: target.displayName,
        mealKind: fieldValueOf(target.fields.mealKind),
        mealKindEmptyLabel: fieldEmptyLabel(target.fields.mealKind),
      }))
      .sort((left, right) =>
        left.id === mealId ? -1 : right.id === mealId ? 1 : 0,
      ) ?? [];
  const eaters: PreparationEaterOption[] =
    eatersQuery.data?.items.flatMap((party) =>
      party.kind === "member" || party.kind === "guest"
        ? [
            {
              // SAFETY: `entity: "ledgerParty"` filter options always publish
              // the entity's own branded shortcode as `id`.
              id: party.id as LedgerPartyShortcode,
              name: party.label,
              kind: party.kind,
            },
          ]
        : [],
    ) ?? [];
  const sourceChoices = sourceChoicesFor(
    sourceMealsQuery?.data,
    mealDate ?? "",
    mealId,
  );
  const selectedSourceChoice = sourceChoices.find(
    (choice) => choice.value === sourceSelectionId,
  );
  const sourcePreparationQuery = useQuery({
    ...mealOperations.getPreparations.queryOptions({
      mealId: selectedSourceChoice?.mealId ?? mealId,
    }),
    enabled: selectedSourceChoice != null,
  });
  const selectedPreparationView = selectedSourceChoice
    ? sourcePreparationQuery.data
    : preparationQuery.data;
  const selectedPreparation = selectedPreparationView?.preparations.find(
    (preparation) => preparation.mealRecipeId === openMealRecipeId,
  );
  const savePreparationMutation = useMutation(
    mealOperations.savePreparation.mutationOptions({
      onSuccess: () => {
        setOpenMealRecipeId(null);
        setSourceSelectionId(null);
        setDecisionReview(null);
        void preparationQuery.refetch();
        if (selectedSourceChoice) void sourcePreparationQuery.refetch();
        invalidate();
        toast.success("Portions saved");
        onSaved?.();
      },
    }),
  );
  const updateDecisionsMutation = useMutation(
    mealOperations.updateRecipe.mutationOptions({
      onSuccess: () => {
        setDecisionReview(null);
        void preparationQuery.refetch();
        if (selectedSourceChoice) void sourcePreparationQuery.refetch();
        invalidate();
      },
    }),
  );

  return {
    view: preparationQuery.data,
    loadError: preparationQuery.error,
    targetMeals,
    eaters,
    sourceChoices,
    selectedSourceChoice,
    selectedPreparation,
    openMealRecipeId,
    sourcePickerOpen,
    isLoadingSourceChoices: sourceMealsQuery.isLoading,
    sourceChoicesError: sourceMealsQuery.error,
    refetchSourceChoices: () => sourceMealsQuery.refetch(),
    sourceOpenError,
    isLoadingSourcePreparation: sourcePreparationQuery.isFetching,
    isSaving: savePreparationMutation.isPending,
    isUpdatingDecisions: updateDecisionsMutation.isPending,
    decisionReview:
      decisionReview?.mealRecipeId === selectedPreparation?.mealRecipeId
        ? decisionReview
        : null,
    setDecisionReview,
    setSourcePickerOpen,
    setSourceSelectionId: (value: string | null) => {
      setSourceOpenError(null);
      setSourceSelectionId(value);
    },
    openCurrentPreparation: (id: string) => {
      setSourceSelectionId(null);
      setOpenMealRecipeId(id);
    },
    beginAddPreparedPortion: () => {
      setSourceOpenError(null);
      setSourcePickerOpen(true);
    },
    chooseSource: async () => {
      if (!selectedSourceChoice) return;
      setSourceOpenError(null);
      const latest =
        sourcePreparationQuery.isError || !sourcePreparationQuery.data
          ? await sourcePreparationQuery.refetch()
          : sourcePreparationQuery;
      if (latest.isError) {
        setSourceOpenError("Could not load this batch. Try Continue again.");
        return;
      }
      if (
        !latest.data?.preparations.some(
          (batch) => batch.mealRecipeId === selectedSourceChoice.mealRecipeId,
        )
      ) {
        setSourceOpenError(
          "This batch is unavailable. Choose another prepared recipe.",
        );
        return;
      }
      setDecisionReview(null);
      setSourcePickerOpen(false);
      setOpenMealRecipeId(selectedSourceChoice.mealRecipeId);
    },
    closePreparation: () => {
      setDecisionReview(null);
      setOpenMealRecipeId(null);
      setSourceSelectionId(null);
    },
    save: async (request: PreparationSaveRequest) => {
      await savePreparationMutation.mutateAsync(request);
    },
    saveDecisions: async (
      request: PreparationDecisionReview,
      scale: number,
    ) => {
      await updateDecisionsMutation.mutateAsync({
        id: request.mealRecipeId,
        decisions: request.decisions,
        expectedBatch: { scale, decisions: request.previous ?? {} },
      });
    },
    refetchPreparations: () => preparationQuery.refetch(),
  };
}

type MealOut = ListRowOf<"meal">;
