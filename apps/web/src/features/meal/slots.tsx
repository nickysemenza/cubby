import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealRecipeOut,
  ShoppingListDecisionNode,
} from "@cubby/schemas/meal";
import {
  contributesToShoppingList,
  MEAL_KIND_LABELS,
} from "@cubby/schemas/meal-classification";
import {
  recipeDecisions,
  type RecipeDecisions,
} from "@cubby/schemas/recipe-shared";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import type { QueryKey } from "@tanstack/react-query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { formatCostEstimate } from "./meal-nutrition";
import { MealNutritionSummary } from "./meal-nutrition-summary";
import { MealPortionsSection } from "./meal-preparation/meal-portions-section";
import { PortionSheet } from "./meal-preparation/portion-sheet";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";
import { useMealPreparationController } from "./meal-preparation/use-meal-preparation-controller";
import { RecipeDecisionNodesList } from "./recipe-decision-nodes";
import {
  formatDecisionBadgeText,
  summarizeRecipeDecisions,
} from "./recipe-decision-summary";
import { useInvalidateMeals } from "./use-meal-mutations";

type MealDetail = EntityDetailByEntity["meal"];

function recipeOrdinal(
  recipes: MealRecipeOut[],
  recipeId: string,
  index: number,
): number | null {
  const matches = recipes.filter((recipe) => recipe.recipeId === recipeId);
  if (matches.length < 2) return null;
  return (
    recipes.slice(0, index).filter((recipe) => recipe.recipeId === recipeId)
      .length + 1
  );
}

/**
 * The meal's recipes with per-row scale/remove, the "Add food" capture and
 * the preparation (portions) workflow those rows open.
 */
export const MealComposition: DetailSlotComponent<"meal"> = ({
  record: meal,
}) => {
  const effectiveMealMealKind = fieldValueOf(meal.fields.mealKind);

  const mealId = meal.id;
  const invalidate = useInvalidateMeals();
  const mealKey = entityDetailFor("meal").queryKey(mealId);
  const preparation = useMealPreparationController({
    mealId,
    mealDate: meal.date,
    invalidate,
  });
  const preparationView = preparation.view;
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
  const decisionNodesByMealRecipeId = useMemo(() => {
    const map = new Map<string, ShoppingListDecisionNode[]>();
    for (const node of shoppingQuery.data?.decisionNodes ?? []) {
      if (node.mealId !== mealId) continue;
      const list = map.get(node.mealRecipeId) ?? [];
      list.push(node);
      map.set(node.mealRecipeId, list);
    }
    return map;
  }, [shoppingQuery.data?.decisionNodes, mealId]);
  return (
    <Stack gap="md">
      <DetailAction>
        <MealActions record={meal} />
      </DetailAction>
      <Stack gap="sm">
        {meal.recipes.length === 0 ? (
          <Description>
            {effectiveMealMealKind === "cooked"
              ? "No recipes yet. Add food when you're ready to plan or log this meal."
              : effectiveMealMealKind === "leftovers"
                ? "No new recipes. Add leftovers from another meal below."
                : `${MEAL_KIND_LABELS[effectiveMealMealKind ?? "cooked"]} — no recipe required.`}
          </Description>
        ) : (
          meal.recipes.map((mr, index) => (
            <RecipeRow
              key={mr.id}
              mr={mr}
              ordinal={recipeOrdinal(meal.recipes, mr.recipeId, index)}
              decisionNodes={decisionNodesByMealRecipeId.get(mr.id) ?? []}
              onOpenPreparation={
                preparationView
                  ? (mealRecipeId) =>
                      preparation.openCurrentPreparation(mealRecipeId)
                  : undefined
              }
              mealKey={mealKey}
              onChanged={invalidate}
            />
          ))
        )}
      </Stack>
      <MealPortionsSection
        mealId={mealId}
        onAddPreparedPortion={preparation.beginAddPreparedPortion}
        onEditPreparation={preparation.openCurrentPreparation}
      />
      <MealPreparationOverlays
        preparation={preparation}
        currentMealId={mealId}
      />
    </Stack>
  );
};

/** Nutrition by person; editing a recipe's portions opens the preparation sheet. */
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
      {preparation.selectedPreparation ? (
        <PortionSheet
          source={preparation.selectedPreparation}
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
            preparation.updateDecisions(
              preparation.selectedPreparation!.mealRecipeId,
              decisions,
            )
          }
        />
      ) : null}
    </>
  );
}

function RecipeRow({
  mr,
  ordinal,
  decisionNodes,
  onOpenPreparation,
  mealKey,
  onChanged,
}: {
  mr: MealRecipeOut;
  ordinal: number | null;
  decisionNodes: readonly ShoppingListDecisionNode[];
  onOpenPreparation?: (mealRecipeId: string) => void;
  mealKey: QueryKey;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const [scale, setScale] = useState(String(mr.scale));

  const decisionSummary = useMemo(
    () => summarizeRecipeDecisions(mr.decisions),
    [mr.decisions],
  );
  const decisionBadge = formatDecisionBadgeText(decisionSummary);

  const patchMeal = (patch: (meal: MealDetail) => MealDetail) => {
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
      const parsedDecisions =
        variables.decisions !== undefined
          ? recipeDecisions.parse(variables.decisions)
          : undefined;
      patchMeal((meal) => ({
        ...meal,
        recipes: meal.recipes.map((recipe) =>
          recipe.id === variables.id
            ? {
                ...recipe,
                scale: variables.scale ?? recipe.scale,
                ...(parsedDecisions !== undefined
                  ? { decisions: parsedDecisions }
                  : {}),
              }
            : recipe,
        ),
      }));
      return { previous };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(mealKey, updated);
      const reconciled = updated.recipes.find((recipe) => recipe.id === mr.id);
      if (reconciled) setScale(String(reconciled.scale));
    },
    onError: (error, _variables, context) => {
      if (context?.previous)
        queryClient.setQueryData(mealKey, context.previous);
      setScale(String(mr.scale));
      showErrorToast(error);
    },
    onSettled: onChanged,
  });
  const removeBase = mealOperations.removeRecipe.mutationOptions();
  const removeRecipe = useMutation({
    ...removeBase,
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: mealKey });
      const previous = queryClient.getQueryData<MealDetail | null>(mealKey);
      patchMeal((meal) => ({
        ...meal,
        recipes: meal.recipes.filter((recipe) => recipe.id !== variables.id),
      }));
      return { previous };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(mealKey, updated);
      toast.success(`Removed ${mr.recipe.name}`);
    },
    onError: (error, _variables, context) => {
      if (context?.previous)
        queryClient.setQueryData(mealKey, context.previous);
      showErrorToast(error);
    },
    onSettled: onChanged,
  });

  const commitScale = () => {
    const next = Number(scale);
    if (Number.isFinite(next) && next >= 0.01 && next !== mr.scale) {
      updateRecipe.mutate({ id: mr.id, scale: next });
    } else {
      setScale(String(mr.scale)); // reset invalid input
    }
  };

  return (
    <Panel tone="default" className="py-2">
      <Stack gap="sm">
        <Row align="center" justify="between" gap="sm">
          <Row align="center" gap="xs" wrap className="min-w-0 flex-1">
            <EntityRefLink
              entity="recipe"
              id={mr.recipe.id}
              name={mr.recipe.name}
            />
            {ordinal ? (
              <span className="text-xs text-muted-foreground">· {ordinal}</span>
            ) : null}
            {decisionBadge ? (
              <Badge
                variant={
                  decisionSummary.onHandCount === decisionSummary.total
                    ? "positive"
                    : "secondary"
                }
                size="sm"
                className="font-sans tracking-normal normal-case"
              >
                {decisionBadge}
              </Badge>
            ) : null}
          </Row>
          {onOpenPreparation ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenPreparation(mr.id)}
            >
              Edit portions
            </Button>
          ) : null}
        </Row>
        {decisionNodes.length > 0 ? (
          <RecipeDecisionNodesList
            nodes={decisionNodes}
            allNodes={decisionNodes}
            recipeName={mr.recipe.name}
            isPending={updateRecipe.isPending}
            onUpdateDecisions={(mealRecipeId, decisions) =>
              updateRecipe.mutate({ id: mealRecipeId, decisions })
            }
          />
        ) : null}
        <Disclosure
          summary="Planning details"
          meta={decisionBadge || undefined}
          className="text-xs"
        >
          <Row
            align="center"
            justify="between"
            gap="sm"
            wrap
            className="border-t pt-2"
          >
            <Row align="center" gap="xs">
              <span className="text-muted-foreground">Recipe scale</span>
              <NumberInput
                step={0.25}
                min={0.01}
                value={draftNumber(scale)}
                className="h-9 w-20 text-right tabular-nums"
                onValueChange={(value) => setScale(numberDraft(value))}
                onBlur={commitScale}
                aria-label="Recipe scale"
              />
              <span className="text-muted-foreground">×</span>
            </Row>
            <Row align="center" gap="sm">
              <span className="text-muted-foreground tabular-nums">
                {formatCostEstimate(mr.scaledTotals)}
              </span>
              {decisionSummary.total > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={updateRecipe.isPending}
                  onClick={() =>
                    updateRecipe.mutate({ id: mr.id, decisions: {} })
                  }
                >
                  <ArrowCounterClockwiseIcon className="size-4" />
                  Reset choices
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove ${mr.recipe.name}`}
                disabled={removeRecipe.isPending}
                onClick={() => removeRecipe.mutate({ id: mr.id })}
              >
                <TrashIcon className="size-4" />
                Remove
              </Button>
            </Row>
          </Row>
        </Disclosure>
      </Stack>
    </Panel>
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
            <PlusIcon className="size-4" />
            Add food
          </Button>
        </Row>
      </DetailAction>
      <AddFoodDialog
        mealId={mealId}
        date={meal.date}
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
