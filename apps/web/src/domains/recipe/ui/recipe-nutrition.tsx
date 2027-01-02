import { useMemo } from "react";

import { FoodEditUndoBanner } from "~/domains/nutrition/ui/food-edit-undo-banner";
import { FoodHistory } from "~/domains/nutrition/ui/food-history";
import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { getRecipeNutritionBasis } from "~/entity/presentation/recipe-utils";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import { formatEstimate } from "~/lib/nutrition-format";
import { computeRecipeCosting } from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { EmptyState } from "~/ui/primitives/empty-state";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import { scaleRecipe } from "./recipe-scaling";
import { useRecipeWorkflow } from "./recipe-workflow-state";

const BASIS_OPTIONS: readonly (PickerOption & {
  value: "whole" | "serving";
})[] = [
  { value: "whole", label: "Whole recipe" },
  { value: "serving", label: "Per serving" },
];

/**
 * The label for the batch as the workflow shows it: its scale, its line
 * choices, and the basis the ingredient table's nutrients use too.
 */
export const RecipeNutrition: DetailSlotComponent<"recipe"> = ({
  record: recipe,
}) => {
  const isMobile = useIsMobile();
  const { scale, decisions, nutritionBasis, setNutritionBasis } =
    useRecipeWorkflow(recipe);
  const recipesForData = useMemo(() => [recipe], [recipe]);
  const { ingMap, recipeMap } = useRecipeCostingData(recipesForData, decisions);
  const totals = useMemo(
    () =>
      ingMap
        ? computeRecipeCosting(
            [scaleRecipe(recipe, scale)],
            ingMap,
            getRecipeIngredientName,
            recipeMap,
            { decisions },
          ).get(recipe.id)?.totals
        : undefined,
    [recipe, scale, ingMap, recipeMap, decisions],
  );
  if (!recipe.sections.some((section) => section.ingredients.length > 0))
    return (
      <EmptyState size="inline">
        Add ingredients to calculate nutrition.
      </EmptyState>
    );
  if (!totals) return <LoadingLine />;
  const basis = getRecipeNutritionBasis(recipe, nutritionBasis, scale);
  const estimates = scaleNutrition(
    totals.estimates.nutrition,
    basis.factor,
    basis.upperFactor,
  );
  const label = (
    <NutritionLabel estimates={estimates} servingLabel={basis.label} />
  );
  return (
    <Stack gap="sm">
      {basis.hasServing ? (
        <Picker
          mode="segmented"
          label="Nutrition basis"
          options={BASIS_OPTIONS}
          value={basis.basis}
          onValueChange={(value) => {
            const choice = BASIS_OPTIONS.find(
              (option) => option.value === value,
            );
            if (choice) setNutritionBasis(choice.value);
          }}
        />
      ) : null}
      {/* On a phone this sits above the ingredients, so the label opens on tap. */}
      {isMobile ? (
        <Disclosure
          summary={
            estimates.kcal.status === "unavailable" &&
            estimates.protein.status === "unavailable"
              ? "Calories and protein not known"
              : [
                  formatEstimate(estimates.kcal, "kcal", "kcal"),
                  `${formatEstimate(estimates.protein, "macro", "g")} protein`,
                ].join(" · ")
          }
          keepFolded
        >
          {label}
        </Disclosure>
      ) : (
        label
      )}
    </Stack>
  );
};

export const RecipeFoodHistory: DetailSlotComponent<"recipe"> = ({
  record: recipe,
}) => (
  <Stack gap="sm">
    <FoodHistory subject={{ kind: "recipe", recipeId: recipe.id }} />
    <FoodEditUndoBanner subject={{ kind: "recipe", recipeId: recipe.id }} />
  </Stack>
);
