import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealRecipeId, RecipeShortcode } from "@cubby/schemas/identifiers";
import {
  contributesToShoppingList,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import {
  computeDualCost,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { toggleInSet } from "~/lib/toggle-in-set";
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
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { MealDependencyTree } from "./meal-dependency-tree";
import { MealNutritionSummary } from "./meal-nutrition-summary";
import { MealPreparationOverlays } from "./meal-preparation/preparation-overlays";
import { PreparedDishes } from "./meal-preparation/prepared-dishes";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { mealAllocationStart } from "./meal-search";
import { buildMealDetailTree } from "./meal-tree-model";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  mealShoppingItems,
  partitionShoppingRows,
  shoppingCostInputs,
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
  const [have, setHave] = useState<ReadonlySet<string>>(new Set());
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
      from: mealAllocationStart(meal.date),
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
    const mealItems = mealShoppingItems(shoppingQuery.data.items, mealId);
    if (mealItems.length === 0) return null;
    const allRows = buildShoppingRows(mealItems, have);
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
  }, [shoppingQuery.data, mealId, excludedSiblingMeals, have]);

  const mealCostSummary = useMemo(() => {
    if (!matrixModel) return null;
    return computeDualCost(
      shoppingCostInputs(matrixModel.buyRows.filter((row) => !row.isChecked)),
    );
  }, [matrixModel]);

  const leftoverPreparations = useMemo(
    () =>
      (preparation.view?.preparations ?? []).filter(
        (prep) => prep.sourceMeal.id !== mealId,
      ),
    [preparation.view?.preparations, mealId],
  );

  const onlyLeftovers =
    meal.recipes.length === 0 && leftoverPreparations.length > 0;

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

      {onlyLeftovers ? null : meal.recipes.length === 0 ? (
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
          onToggleCheck={(key) =>
            setHave((previous) => toggleInSet(previous, key))
          }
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
        <section aria-label="Leftovers served here" className="min-w-0">
          <Row align="baseline" justify="between" gap="sm" wrap>
            <h3 className="text-sm font-medium text-foreground">
              Leftovers served here
            </h3>
            {onlyLeftovers ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={preparation.beginAddPreparedPortion}
              >
                <AddIcon className="size-3.5" />
                Add leftovers
              </Button>
            ) : null}
          </Row>
          <PreparedDishes
            preparations={leftoverPreparations}
            onOpenPortions={preparation.openCurrentPreparation}
          />
        </section>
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
