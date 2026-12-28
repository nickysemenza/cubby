import { Link } from "@tanstack/react-router";

import { AddToMeal } from "~/domains/meal/ui/add-to-meal";
import { CopyRecipeParseButton } from "~/domains/recipe/ui/copy-corpus-button";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { PrintIcon } from "~/ui/icons/print.gen";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

import { useRecipeWorkflow } from "./recipe-workflow-state";

export { RecipeFoodHistory, RecipeNutrition } from "./recipe-nutrition";
export { RecipeWorkflow } from "./recipe-workflow";

/** Plans and prints the recipe as the workflow shows it: same scale, same choices. */
export const RecipeActions: DetailSlotComponent<"recipe"> = ({
  record: recipe,
}) => {
  const { scale, nutritionBasis, decisions } = useRecipeWorkflow(recipe);
  return (
    <Row gap="sm" wrap>
      <AddToMeal
        recipeId={recipe.id}
        recipeName={recipe.name}
        scale={scale}
        decisions={decisions}
      />
      <CopyRecipeParseButton recipe={recipe} />
      <Button
        variant="outline"
        nativeButton={false}
        render={
          <Link
            to="/recipes/$shortcode/export"
            params={{ shortcode: recipe.id }}
            search={{
              scale: scale === 1 ? undefined : scale,
              nutritionBasis:
                nutritionBasis === "whole" ? undefined : nutritionBasis,
            }}
          />
        }
      >
        <PrintIcon />
        Print / export
      </Button>
    </Row>
  );
};
