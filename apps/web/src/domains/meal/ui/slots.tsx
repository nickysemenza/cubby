import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealRecipeId, RecipeShortcode } from "@cubby/schemas/identifiers";
import {
  contributesToShoppingList,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type {
  DetailHeaderAction,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCount } from "~/lib/number-format";
import {
  computeDualCost,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { toggleInSet } from "~/lib/toggle-in-set";
import { useHouseholdToday } from "~/lib/use-household-today";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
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
import { buildMealDetailTree } from "./meal-tree-model";
import { ShoppingCard } from "./shopping-card";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  mealShoppingItems,
  partitionShoppingRows,
  shoppingCostInputs,
} from "./shopping-model";
import { ShoppingOmissionNote } from "./shopping-omission-note";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = EntityDetailByEntity["meal"];

const VIEWS = [
  { value: "dishes", label: "Batches" },
  { value: "ingredients", label: "Ingredients" },
  { value: "shopping", label: "Shopping" },
] as const;
type CompositionView = (typeof VIEWS)[number]["value"];
const WITHOUT_SHOPPING = [
  VIEWS[0],
  { value: "ingredients", label: "Recipes" },
] as const;

const SCALE_STEP = 0.5;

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
      queryClient.setQueryData(mealKey, updated);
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
      queryClient.setQueryData(mealKey, updated);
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

/** What this meal alone still needs, with rows ticked "have" left out. */
function useMealShopping(meal: MealDetail, enabled: boolean) {
  const [have, setHave] = useState<ReadonlySet<string>>(new Set());
  const query = useQuery({
    ...mealOperations.getShoppingList.queryOptions({
      from: mealAllocationStart(meal.date),
      to: meal.date,
      excludedMealIds: [],
    }),
    enabled,
  });
  const { data } = query;
  // Other meals in the range hold stock this one can't use; they aren't listed.
  const others = useMemo(
    () =>
      new Set<string>(
        (data?.meals ?? []).flatMap(({ id }) => (id === meal.id ? [] : [id])),
      ),
    [data?.meals, meal.id],
  );
  const matrix = useMemo(() => {
    if (!data) return null;
    const items = mealShoppingItems(data.items, meal.id);
    const { buyRows, coveredRows, onHandRows } = partitionShoppingRows(
      buildShoppingRows(items, have),
    );
    const { columns, groups } = buildShoppingColumns(
      { meals: data.meals, items },
      others,
    );
    if (items.length === 0 || columns.length === 0) return null;
    const toBuy = buyRows.filter((row) => !row.isChecked);
    return {
      rows: [...buyRows, ...coveredRows, ...onHandRows],
      columns,
      groups,
      unexpanded: data.unexpanded.filter(({ mealId }) => mealId === meal.id),
      toBuy: toBuy.length,
      onHand: buyRows.length - toBuy.length,
      staples: onHandRows.length,
      cost: computeDualCost(shoppingCostInputs(toBuy)),
    };
  }, [data, meal.id, others, have]);
  const unexpanded =
    data?.unexpanded.filter(({ mealId }) => mealId === meal.id) ?? [];
  return { query, others, matrix, unexpanded, have, setHave };
}

function RecipeScales({
  meal,
  edits,
}: {
  meal: MealDetail;
  edits: ReturnType<typeof useMealRecipeEdits>;
}) {
  return (
    <ul
      aria-label="Recipes and scale"
      className="m-0 flex list-none flex-col divide-y divide-border p-0"
    >
      {meal.recipes.map(({ id, recipe, scale }) => (
        <li
          key={id}
          className="flex min-w-0 items-center justify-between gap-3 py-1.5"
        >
          <EntityRefLink
            entity="recipe"
            id={recipe.id}
            name={recipe.name}
            className="min-w-0"
          />
          <Row align="center" gap="xs">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`Scale ${recipe.name} down`}
              disabled={edits.pending || scale <= SCALE_STEP}
              onClick={() =>
                edits.setScale(id, Math.max(SCALE_STEP, scale - SCALE_STEP))
              }
            >
              <DecrementIcon />
            </Button>
            <span className="min-w-12 text-center font-mono text-sm tabular-nums">
              ×{formatCount(scale, 2)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`Scale ${recipe.name} up`}
              disabled={edits.pending}
              onClick={() => edits.setScale(id, scale + SCALE_STEP)}
            >
              <AddIcon />
            </Button>
          </Row>
        </li>
      ))}
    </ul>
  );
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
 * what is left to buy. A meal still to cook opens on Shopping. A meal that
 * buys nothing, such as leftovers, has no Shopping, but its recipes can still
 * be scaled, changed and removed.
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
  const canShop = hasRecipes && contributesToShoppingList(kind ?? "cooked");
  const views = canShop ? VIEWS : WITHOUT_SHOPPING;
  const toCook =
    today != null &&
    meal.date >= today &&
    !hasMealPhotos(fieldValueOf(meal.fields.displayImages));
  const wanted = chosen ?? (toCook ? "shopping" : "dishes");
  const view =
    hasRecipes && views.some(({ value }) => value === wanted)
      ? wanted
      : "dishes";

  const edits = useMealRecipeEdits(meal);
  const { query, others, matrix, unexpanded, have, setHave } = useMealShopping(
    meal,
    canShop && view !== "dishes",
  );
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
        shopping: query.data,
      }),
    [meal.id, meal.recipes, query.data],
  );
  const units = (
    <UnitSystemSwitch value={preference} onValueChange={setPreference} />
  );
  const failed = query.error ? (
    <InlineLoadFailure
      title="what this meal needs"
      error={query.error}
      onRetry={() => void query.refetch()}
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
          isShoppingLoading={canShop && query.isPending}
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
    shopping: () => (
      <>
        <RecipeScales meal={meal} edits={edits} />
        <ShoppingOmissionNote unexpanded={unexpanded} omittedMeals={[]} />
        {matrix ? (
          <>
            <Row align="center" justify="between" gap="sm" wrap>
              <Row align="baseline" gap="sm" wrap className="text-xs">
                <span className="font-medium tabular-nums">
                  {formatCount(matrix.toBuy)} to buy ·{" "}
                  {formatCount(matrix.onHand)} have
                  {matrix.staples > 0
                    ? ` · ${formatCount(matrix.staples)} usually on hand`
                    : null}
                </span>
                {matrix.cost.pricedCount > 0 ? (
                  <DualCostSummaryInline summary={matrix.cost} />
                ) : null}
              </Row>
              <Row align="center" gap="sm">
                {have.size > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setHave(new Set())}
                  >
                    Reset have
                  </Button>
                ) : null}
                {units}
              </Row>
            </Row>
            <Stack gap="sm" className="sm:hidden print:hidden">
              {matrix.rows.map((row) => (
                <ShoppingCard
                  key={row.key}
                  row={row}
                  excluded={others}
                  preference={preference}
                  onToggleCheck={() =>
                    setHave((previous) => toggleInSet(previous, row.key))
                  }
                />
              ))}
            </Stack>
            <ShoppingMatrix
              rows={matrix.rows}
              columns={matrix.columns}
              groups={matrix.groups}
              unexpanded={matrix.unexpanded}
              excluded={others}
              preference={preference}
              onToggleCheck={(key) =>
                setHave((previous) => toggleInSet(previous, key))
              }
            />
            <Description size="xs">
              Tick what you already have to leave it out of the total. Ticks
              last until you leave this page.
            </Description>
          </>
        ) : query.isPending ? (
          <LoadingLine label="Loading shopping…" />
        ) : (
          (failed ??
          (unexpanded.length === 0 && (
            <EmptyState size="inline">Nothing to buy for this meal.</EmptyState>
          )))
        )}
      </>
    ),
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
