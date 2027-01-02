import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealRecipeId, RecipeShortcode } from "@cubby/schemas/identifiers";
import {
  contributesToShoppingList,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type {
  DetailHeaderAction,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { useUnitSystemPreference } from "~/lib/quantity-presentation";
import { useHouseholdToday } from "~/lib/use-household-today";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { mealAllocationStart } from "../meal-search";
import { AddFoodDialog } from "./add-food-dialog";
import { MealDependencyTree } from "./meal-dependency-tree";
import { MealPortions } from "./meal-nutrition-summary";
import { hasMealPhotos } from "./meal-photos";
import { MealPreparationOverlays } from "./meal-preparation/preparation-overlays";
import { PreparedDishes } from "./meal-preparation/prepared-dishes";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { MealStockPanel } from "./meal-stock-panel";
import { buildMealDetailTree } from "./meal-tree-model";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = EntityDetailByEntity["meal"];

const VIEWS = [
  { value: "dishes", label: "Batches" },
  { value: "ingredients", label: "Ingredients" },
  { value: "stock", label: SHARED_COPY.mealStock.tab },
] as const;
type CompositionView = (typeof VIEWS)[number]["value"];
const WITHOUT_STOCK = [
  VIEWS[0],
  { value: "ingredients", label: "Recipes" },
] as const;

/** Scale and remove a meal's recipes, shown at once and rolled back on failure. */
function useMealRecipeEdits(meal: MealDetail) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateMeals();
  const mealKey = entityDetailFor("meal").queryKey(meal.id);
  const patchRecipes = async (
    patch: (recipes: MealDetail["recipes"]) => MealDetail["recipes"],
  ) => {
    await queryClient.cancelQueries({ queryKey: mealKey });
    const previous = queryClient.getQueryData<MealDetail | null>(mealKey);
    queryClient.setQueryData<MealDetail | null>(mealKey, (current) =>
      current ? { ...current, recipes: patch(current.recipes) } : current,
    );
    return { previous };
  };
  const rollBack = (
    error: unknown,
    context: { previous: MealDetail | null | undefined } | undefined,
  ) => {
    if (context?.previous) queryClient.setQueryData(mealKey, context.previous);
    showErrorToast(error);
  };

  const update = useMutation({
    ...mealOperations.updateRecipe.mutationOptions(),
    onMutate: (variables) =>
      patchRecipes((recipes) =>
        recipes.map((recipe) =>
          recipe.id === variables.id
            ? { ...recipe, scale: variables.scale ?? recipe.scale }
            : recipe,
        ),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData<MealDetail | null>(mealKey, (current) =>
        current ? { ...current, ...updated } : current,
      );
    },
    onError: (error, _variables, context) => rollBack(error, context),
    onSettled: invalidate,
  });
  const remove = useMutation({
    ...mealOperations.removeRecipe.mutationOptions(),
    onMutate: (variables) =>
      patchRecipes((recipes) =>
        recipes.filter((recipe) => recipe.id !== variables.id),
      ),
    onSuccess: (updated, variables) => {
      queryClient.setQueryData<MealDetail | null>(mealKey, (current) =>
        current ? { ...current, ...updated } : current,
      );
      const name =
        meal.recipes.find((entry) => entry.id === variables.id)?.recipe.name ??
        "recipe";
      toast.success(`Removed ${name}`);
    },
    onError: (error, _variables, context) => rollBack(error, context),
    onSettled: invalidate,
  });
  return {
    pending: update.isPending || remove.isPending,
    setScale: (id: MealRecipeId, scale: number) => update.mutate({ id, scale }),
    remove: (id: MealRecipeId) => remove.mutate({ id }),
  };
}

const noDishesText = (kind: string | null) =>
  kind === null || kind === "cooked"
    ? "No recipes yet. Add food when you’re ready to plan or log this meal."
    : kind === "leftovers"
      ? "No new recipes. Add leftovers from another meal."
      : `${MEAL_KIND_LABELS[kind as keyof typeof MEAL_KIND_LABELS]}: no recipe needed.`;

/**
 * The meal's dishes, three ways, one at a time: each batch with its yield and
 * portions; each recipe down to its ingredients, with scale and choices; and
 * what is left to buy. A meal still to cook opens on Stock. Leftovers can
 * still be scaled, changed and removed through their recipes.
 */
export const MealComposition: DetailSlotComponent<"meal"> = ({
  record: meal,
}) => {
  const kind = fieldValueOf(meal.fields.mealKind) ?? null;
  const today = useHouseholdToday();
  const invalidate = useInvalidateMeals();
  const [preference, setPreference] = useUnitSystemPreference();
  const [chosen, setChosen] = useState<CompositionView | null>(null);
  const hasRecipes = meal.recipes.length > 0;
  const hasStock = hasRecipes && contributesToShoppingList(kind ?? "cooked");
  const views = hasStock ? VIEWS : WITHOUT_STOCK;
  const toCook =
    today != null &&
    meal.date >= today &&
    !hasMealPhotos(fieldValueOf(meal.fields.displayImages));
  const wanted = chosen ?? (toCook ? "stock" : "dishes");
  const view =
    hasRecipes && views.some(({ value }) => value === wanted)
      ? wanted
      : "dishes";

  const edits = useMealRecipeEdits(meal);
  const ingredientPlan = useQuery({
    ...mealOperations.getShoppingList.queryOptions({
      from: mealAllocationStart(meal.date),
      to: meal.date,
      excludedMealIds: [],
    }),
    enabled: hasStock && view === "ingredients",
  });
  const preparation = useMealPreparationController({
    mealId: meal.id,
    mealDate: meal.date,
    invalidate,
  });
  const treeRows = useMemo(
    () =>
      buildMealDetailTree({
        mealId: meal.id,
        recipes: meal.recipes,
        shopping: ingredientPlan.data,
      }),
    [meal.id, meal.recipes, ingredientPlan.data],
  );
  const units = (
    <UnitSystemSwitch value={preference} onValueChange={setPreference} />
  );
  const failed = ingredientPlan.error ? (
    <InlineLoadFailure
      title="what this meal needs"
      error={ingredientPlan.error}
      onRetry={() => void ingredientPlan.refetch()}
    />
  ) : null;

  const bodies: Record<CompositionView, () => ReactNode> = {
    dishes: () => {
      if (preparation.view)
        return preparation.view.preparations.length > 0 ? (
          <PreparedDishes
            preparations={preparation.view.preparations}
            onOpenPortions={preparation.openCurrentPreparation}
          />
        ) : (
          <EmptyState size="inline">{noDishesText(kind)}</EmptyState>
        );
      if (!preparation.loadError)
        return <LoadingLine label="Loading dishes…" />;
      return (
        <InlineLoadFailure
          title="batches and yields"
          error={preparation.loadError}
          onRetry={() => void preparation.refetchPreparations()}
        />
      );
    },
    ingredients: () => (
      <>
        {failed}
        <MealDependencyTree
          mode="meal"
          rows={treeRows}
          preference={preference}
          defaultExpanded="roots"
          isShoppingLoading={hasStock && ingredientPlan.isPending}
          isPending={edits.pending}
          onUpdateScale={edits.setScale}
          onUpdateDecisions={(mealRecipeId, decisions) => {
            const batch = meal.recipes.find(({ id }) => id === mealRecipeId);
            if (batch)
              preparation.setDecisionReview({
                mealId: meal.id,
                mealRecipeId,
                previous: batch.decisions ?? undefined,
                decisions,
              });
          }}
          onRemoveRecipe={edits.remove}
          onOpenPreparation={
            preparation.view ? preparation.openCurrentPreparation : undefined
          }
          toolbarEnd={units}
        />
      </>
    ),
    stock: () => <MealStockPanel mealId={meal.id} />,
  };

  return (
    <Stack gap="sm" className="min-w-0">
      {hasRecipes ? (
        <Picker
          mode="segmented"
          label="Dishes view"
          options={views}
          value={view}
          onValueChange={(next) => {
            const picked = VIEWS.find(({ value }) => value === next);
            if (picked) setChosen(picked.value);
          }}
        />
      ) : null}
      {bodies[view]()}
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={meal.id}
      />
    </Stack>
  );
};

/** Serves a batch from another meal at this one. */
export const AddLeftovers: DetailSlotComponent<"meal"> = ({ record: meal }) => {
  const invalidate = useInvalidateMeals();
  const preparation = useMealPreparationController({
    mealId: meal.id,
    mealDate: meal.date,
    invalidate,
  });
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="text-xs text-link"
        onClick={preparation.beginAddPreparedPortion}
      >
        <AddIcon aria-hidden />
        Add leftovers
      </Button>
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={meal.id}
      />
    </>
  );
};

/** Who ate what, by person; editing a recipe's portion opens its preparation. */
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
    for (const { id, decisions } of meal.recipes)
      if (decisions) map.set(id, decisions);
    for (const { mealRecipeId, decisions } of preparation.view?.preparations ??
      [])
      if (decisions) map.set(mealRecipeId, decisions);
    return map;
  }, [meal.recipes, preparation.view?.preparations]);
  return (
    <>
      <MealPortions
        mealId={meal.id}
        decisionsByMealRecipeId={decisionsByMealRecipeId}
        onEditRecipe={preparation.openCurrentPreparation}
      />
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={meal.id}
      />
    </>
  );
};

export const MealActions: DetailHeaderAction<"meal"> = ({ record: meal }) => {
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
