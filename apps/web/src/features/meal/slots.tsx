import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  MealRecipeId,
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  contributesToShoppingList,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import {
  computeDualCost,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { HierarchyIcon } from "~/ui/icons/hierarchy.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { MealDependencyTree } from "./meal-dependency-tree";
import { MealNutritionSummary } from "./meal-nutrition-summary";
import { PreparationDecisionImpact } from "./meal-preparation/decision-impact";
import { PortionSheet } from "./meal-preparation/portion-sheet";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { buildMealDetailTree } from "./meal-tree-model";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  partitionShoppingRows,
} from "./shopping-model";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = EntityDetailByEntity["meal"];
type CompositionMode = "tree" | "matrix";

const COMPOSITION_MODE_OPTIONS: readonly (PickerOption & {
  value: CompositionMode;
})[] = [
  {
    value: "tree",
    label: "Tree",
    icon: <HierarchyIcon className="size-3.5" />,
  },
  {
    value: "matrix",
    label: "Matrix",
    icon: <ContactSheetIcon className="size-3.5" />,
  },
];

const EMPTY_CHECKED: ReadonlySet<string> = new Set();

/**
 * The meal's recipes as a recursive `Recipe -> Sub-recipe -> Ingredient` ledger
 * tree (or inline `Ingredient × Recipe` shopping matrix), with inline scale
 * steppers, sub-recipe choices, and 1-click portion editing.
 */
export const MealComposition: DetailSlotComponent<"meal"> = ({
  record: meal,
}) => {
  const effectiveMealMealKind = fieldValueOf(meal.fields.mealKind);
  const mealId = meal.id;
  const queryClient = useQueryClient();
  const invalidate = useInvalidateMeals();
  const mealKey = entityDetailFor("meal").queryKey(mealId);
  const [mode, setMode] = useState<CompositionMode>("tree");
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();

  const preparation = useMealPreparationController({
    mealId,
    mealDate: meal.date,
    invalidate,
  });

  const canPlanChoices =
    meal.recipes.length > 0 &&
    contributesToShoppingList(effectiveMealMealKind ?? "cooked");

  const shoppingQuery = useQuery({
    ...mealOperations.getShoppingList.queryOptions({
      from: meal.date,
      to: meal.date,
      excludedMealIds: [],
    }),
    enabled: canPlanChoices,
  });

  const patchMeal = (patch: (current: MealDetail) => MealDetail) => {
    queryClient.setQueryData<MealDetail | null>(mealKey, (current) =>
      current ? patch(current) : current,
    );
  };

  const updateBase = mealOperations.updateRecipe.mutationOptions();
  const updateRecipe = useMutation({
    ...updateBase,
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: mealKey });
      const previous = queryClient.getQueryData<MealDetail | null>(mealKey);
      patchMeal((current) => ({
        ...current,
        recipes: current.recipes.map((recipe) =>
          recipe.id === variables.id
            ? {
                ...recipe,
                scale: variables.scale ?? recipe.scale,
              }
            : recipe,
        ),
      }));
      return { previous };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(mealKey, updated);
    },
    onError: (error, _variables, context) => {
      if (context?.previous)
        queryClient.setQueryData(mealKey, context.previous);
      showErrorToast(error);
    },
    onSettled: invalidate,
  });

  const removeBase = mealOperations.removeRecipe.mutationOptions();
  const removeRecipe = useMutation({
    ...removeBase,
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: mealKey });
      const previous = queryClient.getQueryData<MealDetail | null>(mealKey);
      patchMeal((current) => ({
        ...current,
        recipes: current.recipes.filter((recipe) => recipe.id !== variables.id),
      }));
      return { previous };
    },
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(mealKey, updated);
      const removedName =
        meal.recipes.find((r) => r.id === variables.id)?.recipe.name ??
        "recipe";
      toast.success(`Removed ${removedName}`);
    },
    onError: (error, _variables, context) => {
      if (context?.previous)
        queryClient.setQueryData(mealKey, context.previous);
      showErrorToast(error);
    },
    onSettled: invalidate,
  });

  const treeRows = useMemo(
    () =>
      buildMealDetailTree({
        mealId,
        recipes: meal.recipes,
        shopping: shoppingQuery.data,
      }),
    [mealId, meal.recipes, shoppingQuery.data],
  );

  // Scope the inline ShoppingMatrix strictly to this meal by excluding any
  // sibling meals planned on the same date.
  const excludedSiblingMeals = useMemo(() => {
    const excluded = new Set<string>();
    for (const m of shoppingQuery.data?.meals ?? []) {
      if (m.id !== mealId) excluded.add(m.id);
    }
    return excluded;
  }, [shoppingQuery.data?.meals, mealId]);

  const matrixModel = useMemo(() => {
    if (!shoppingQuery.data) return null;
    const mealItems = shoppingQuery.data.items.filter((item) =>
      item.perMeal.some((c) => c.mealId === mealId),
    );
    if (mealItems.length === 0) return null;
    const allRows = buildShoppingRows(mealItems, EMPTY_CHECKED);
    const { buyRows, coveredRows } = partitionShoppingRows(allRows);
    const rows = [...buyRows, ...coveredRows];
    const { columns, groups } = buildShoppingColumns(
      { meals: shoppingQuery.data.meals, items: mealItems },
      excludedSiblingMeals,
    );
    const unexpanded = shoppingQuery.data.unexpanded.filter(
      (u) => u.mealId === mealId,
    );
    return { rows, buyRows, columns, groups, unexpanded };
  }, [shoppingQuery.data, mealId, excludedSiblingMeals]);

  const mealCostSummary = useMemo(() => {
    if (!matrixModel) return null;
    return computeDualCost(
      matrixModel.buyRows.map((row) => ({
        estimatedCost: row.item.estimatedCost,
        checkoutCost: row.item.checkoutCost,
        shortfall: row.shortfall,
        presentation: row.item.presentation,
      })),
    );
  }, [matrixModel]);

  const leftoverPreparations = useMemo(
    () =>
      (preparation.view?.preparations ?? []).filter(
        (prep) => prep.sourceMeal.id !== mealId,
      ),
    [preparation.view?.preparations, mealId],
  );

  const canShowMatrix = matrixModel != null && matrixModel.columns.length > 0;
  const effectiveMode: CompositionMode =
    mode === "matrix" && canShowMatrix ? "matrix" : "tree";

  const toolbarControls = (
    <Row align="center" gap="xs" wrap>
      <UnitSystemSwitch
        value={unitPreference}
        onValueChange={setUnitPreference}
      />
      {canShowMatrix ? (
        <Picker
          mode="segmented"
          label="Meal composition view"
          options={COMPOSITION_MODE_OPTIONS}
          value={effectiveMode}
          onValueChange={(next) => {
            if (next === "tree" || next === "matrix") setMode(next);
          }}
        />
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={preparation.beginAddPreparedPortion}
      >
        <AddIcon className="size-3.5" />
        Add leftovers
      </Button>
    </Row>
  );

  return (
    <Stack gap="sm">
      <DetailAction>
        <MealActions record={meal} />
      </DetailAction>

      <Row align="baseline" justify="between" gap="sm" wrap>
        <Row align="baseline" gap="xs" wrap>
          <h2 className="text-sm font-semibold text-foreground">Recipes</h2>
          {meal.recipes.length > 0 ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {meal.recipes.length}
            </span>
          ) : null}
          {mealCostSummary && mealCostSummary.pricedCount > 0 ? (
            <>
              <span className="text-xs text-muted-foreground">·</span>
              <DualCostSummaryInline
                summary={mealCostSummary}
                className="text-xs"
              />
            </>
          ) : null}
        </Row>
        {effectiveMode === "matrix" ? toolbarControls : null}
      </Row>

      {meal.recipes.length === 0 ? (
        <Row align="center" justify="between" gap="sm" wrap>
          <Description>
            {effectiveMealMealKind === "cooked"
              ? "No recipes yet. Add food when you're ready to plan or log this meal."
              : effectiveMealMealKind === "leftovers"
                ? "No new recipes. Add leftovers from another meal."
                : `${MEAL_KIND_LABELS[effectiveMealMealKind ?? "cooked"]} — no recipe required.`}
          </Description>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={preparation.beginAddPreparedPortion}
          >
            <AddIcon className="size-4" />
            Add leftovers
          </Button>
        </Row>
      ) : effectiveMode === "matrix" && matrixModel ? (
        <ShoppingMatrix
          rows={matrixModel.rows}
          columns={matrixModel.columns}
          groups={matrixModel.groups}
          unexpanded={matrixModel.unexpanded}
          excluded={excludedSiblingMeals}
          preference={unitPreference}
          onToggleCheck={() => {}}
        />
      ) : (
        <MealDependencyTree
          mode="meal"
          rows={treeRows}
          preference={unitPreference}
          defaultExpanded="roots"
          isShoppingLoading={canPlanChoices && shoppingQuery.isPending}
          isPending={updateRecipe.isPending || removeRecipe.isPending}
          onUpdateScale={(mealRecipeId: MealRecipeId, scale: number) =>
            updateRecipe.mutate({ id: mealRecipeId, scale })
          }
          onUpdateDecisions={(
            mealRecipeId: MealRecipeId,
            decisions: RecipeDecisions,
          ) => {
            const batch = meal.recipes.find(
              (entry) => entry.id === mealRecipeId,
            );
            if (batch)
              preparation.setDecisionReview({
                mealId,
                mealRecipeId,
                previous: batch.decisions ?? undefined,
                decisions,
              });
          }}
          onRemoveRecipe={(mealRecipeId: MealRecipeId) =>
            removeRecipe.mutate({ id: mealRecipeId })
          }
          onOpenPreparation={
            preparation.view
              ? (mealRecipeId) =>
                  preparation.openCurrentPreparation(mealRecipeId)
              : undefined
          }
          toolbarEnd={toolbarControls}
        />
      )}

      {leftoverPreparations.length > 0 ? (
        <Panel tone="muted" className="px-3 py-2">
          <Row align="center" justify="between" gap="sm" wrap>
            <Row align="center" gap="xs" wrap className="min-w-0 text-xs">
              <span className="font-medium text-muted-foreground">
                Leftovers served here:
              </span>
              {leftoverPreparations.map((prep) => (
                <Row
                  key={prep.mealRecipeId}
                  align="center"
                  gap="xs"
                  className="inline-flex"
                >
                  <EntityRefLink
                    entity="recipe"
                    id={prep.recipe.id}
                    name={prep.recipe.name}
                    bare
                    className="font-medium"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      preparation.openCurrentPreparation(prep.mealRecipeId)
                    }
                  >
                    Edit portions
                  </Button>
                </Row>
              ))}
            </Row>
          </Row>
        </Panel>
      ) : null}

      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={mealId}
      />
    </Stack>
  );
};

/** Nutrition & portions by person; editing a recipe opens the preparation sheet. */
export const MealNutrition: DetailSlotComponent<"meal"> = ({
  record: meal,
}) => {
  const invalidate = useInvalidateMeals();
  const preparation = useMealPreparationController({
    mealId: meal.id,
    mealDate: meal.date,
    invalidate,
  });
  const decisionsByMealRecipeId = useMemo(() => {
    const map = new Map<string, RecipeDecisions>();
    for (const mr of meal.recipes) {
      if (mr.decisions) map.set(mr.id, mr.decisions);
    }
    for (const prep of preparation.view?.preparations ?? []) {
      if (prep.decisions) map.set(prep.mealRecipeId, prep.decisions);
    }
    return map;
  }, [meal.recipes, preparation.view?.preparations]);
  return (
    <>
      <MealNutritionSummary
        mealId={meal.id}
        decisionsByMealRecipeId={decisionsByMealRecipeId}
        onEditRecipe={(mealRecipeId) =>
          preparation.openCurrentPreparation(mealRecipeId)
        }
      />
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={meal.id}
      />
    </>
  );
};

function MealPreparationOverlays({
  preparation,
  currentMealId,
}: {
  preparation: ReturnType<typeof useMealPreparationController>;
  currentMealId: MealShortcode;
}) {
  const selected = preparation.selectedPreparation;
  return (
    <>
      <Overlay
        open={preparation.sourcePickerOpen}
        onOpenChange={preparation.setSourcePickerOpen}
        title="Add leftovers"
        description="Choose a recipe prepared in another recent meal, including another meal from the same day."
        onCancel={() => {
          preparation.setSourcePickerOpen(false);
          preparation.setSourceSelectionId(null);
        }}
        primary={{
          label: "Continue",
          disabled: preparation.selectedSourceChoice == null,
          onClick: preparation.chooseSource,
        }}
      >
        {preparation.isLoadingSourceChoices ? (
          <LoadingLine align="center" label="Loading prepared recipes…" />
        ) : preparation.sourceChoices.length ? (
          <Picker
            mode="choose"
            options={preparation.sourceChoices.map(({ value, label }) => ({
              value,
              label,
            }))}
            value={preparation.selectedSourceChoice?.value ?? null}
            onValueChange={preparation.setSourceSelectionId}
            label="Prepared recipe"
            placeholder="Choose a prepared recipe"
          />
        ) : (
          <Description>
            No prepared recipes are available from another recent meal.
          </Description>
        )}
      </Overlay>
      {selected ? (
        <PortionSheet
          source={selected}
          currentMealId={currentMealId}
          targetMeals={preparation.targetMeals}
          eaters={preparation.eaters}
          open
          onOpenChange={(open) => {
            if (!open) preparation.closePreparation();
          }}
          isSaving={preparation.isSaving}
          onSave={preparation.save}
          isUpdatingDecisions={preparation.isUpdatingDecisions}
          onUpdateDecisions={(decisions) =>
            preparation.setDecisionReview({
              mealId: selected.sourceMeal.id,
              mealRecipeId: selected.mealRecipeId,
              previous: selected.decisions,
              decisions,
            })
          }
        />
      ) : null}
      {preparation.decisionReview && (
        <PreparationDecisionImpact
          request={preparation.decisionReview}
          onDismiss={() => preparation.setDecisionReview(null)}
          onSave={preparation.saveDecisions}
        />
      )}
    </>
  );
}

export const MealActions: DetailSlotComponent<"meal"> = ({ record: meal }) => {
  const mealId = meal.id;
  const [addFoodOpen, setAddFoodOpen] = useState(false);
  const [recipeFoodId, setRecipeFoodId] = useState<RecipeShortcode | null>(
    null,
  );
  return (
    <>
      <DetailAction>
        <Row justify="end">
          <Button type="button" size="sm" onClick={() => setAddFoodOpen(true)}>
            <AddIcon className="size-4" />
            Add food
          </Button>
        </Row>
      </DetailAction>
      <AddFoodDialog
        mealId={mealId}
        date={meal.date}
        mealKind={fieldValueOf(meal.fields.mealKind) ?? undefined}
        open={addFoodOpen}
        onOpenChange={setAddFoodOpen}
        onRecipe={(recipeId) => {
          setAddFoodOpen(false);
          setRecipeFoodId(recipeId);
        }}
      />
      <RecipeFoodDialog
        mealId={mealId}
        date={meal.date}
        recipeId={recipeFoodId}
        onClose={() => setRecipeFoodId(null)}
      />
    </>
  );
};
