import type {
  MealShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";

import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";

import { useInvalidateMeals } from "../use-meal-mutations";
import { PortionSheet } from "./portion-sheet";
import { useMealPreparationController } from "./use-meal-preparation-controller";

/**
 * Completes the Recipe branch of Add food: create one meal occurrence, then
 * immediately collect its portions. Keeping this state here lets the
 * meal detail and day view share the same complete interaction.
 */
export function RecipeFoodDialog({
  mealId,
  date,
  recipeId,
  onClose,
}: {
  mealId: MealShortcode;
  date: string;
  recipeId: RecipeShortcode | null;
  onClose: () => void;
}) {
  const invalidate = useInvalidateMeals();
  const attemptedRecipe = useRef<RecipeShortcode | null>(null);
  const controller = useMealPreparationController({
    mealId,
    mealDate: date,
    invalidate,
    onSaved: onClose,
  });
  const addRecipe = useMutation({
    ...mealOperations.addRecipe.mutationOptions(),
    onSuccess: async (updated, variables) => {
      const existingIds = new Set(
        controller.view?.preparations.map(
          (preparation) => preparation.mealRecipeId,
        ) ?? [],
      );
      const added = updated.recipes.filter(
        (recipe) =>
          recipe.recipeId === variables.recipeId && !existingIds.has(recipe.id),
      );
      if (added.length !== 1 || !added[0]) {
        toast.error(
          "The recipe was added, but its portion editor could not open.",
        );
        invalidate();
        onClose();
        return;
      }
      await controller.refetchPreparations();
      controller.openCurrentPreparation(added[0].id);
      invalidate();
    },
    onError: (error) => {
      showErrorToast(error);
      onClose();
    },
  });
  const preparationsReady = controller.view != null && !controller.loadError;
  const beginRecipe = useEffectEvent((selectedRecipeId: RecipeShortcode) => {
    if (!preparationsReady || attemptedRecipe.current === selectedRecipeId)
      return;
    attemptedRecipe.current = selectedRecipeId;
    addRecipe.mutate({ mealId, recipeId: selectedRecipeId, scale: 1 });
  });
  const resetRecipe = useEffectEvent(() => {
    attemptedRecipe.current = null;
    controller.closePreparation();
  });

  useEffect(() => {
    if (recipeId == null) {
      resetRecipe();
      return;
    }
    beginRecipe(recipeId);
  }, [mealId, preparationsReady, recipeId]);

  const close = () => {
    controller.closePreparation();
    onClose();
  };

  return (
    <>
      <Overlay
        open={recipeId != null && controller.selectedPreparation == null}
        onOpenChange={(open) => {
          if (!open && !addRecipe.isPending) close();
        }}
        title="Add recipe portions"
        description="Adding the recipe to this meal before recording who had how much."
      >
        {controller.loadError ||
        (!addRecipe.isPending && controller.openMealRecipeId != null) ? (
          <>
            <Description role="alert">
              Could not open the portion editor.
            </Description>
            <Button onClick={() => void controller.refetchPreparations()}>
              Retry
            </Button>
          </>
        ) : (
          <LoadingLine align="center" label="Preparing portion editor…" />
        )}
      </Overlay>
      {controller.selectedPreparation ? (
        <PortionSheet
          source={controller.selectedPreparation}
          currentMealId={mealId}
          targetMeals={controller.targetMeals}
          eaters={controller.eaters}
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
          isSaving={controller.isSaving}
          onSave={controller.save}
        />
      ) : null}
    </>
  );
}
