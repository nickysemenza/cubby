import type { NutritionBasis } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";

import { AddToMeal } from "~/domains/meal/ui/add-to-meal";
import { FoodHistory } from "~/domains/nutrition/ui/food-history";
import { CopyRecipeParseButton } from "~/domains/recipe/ui/copy-corpus-button";
import RecipeDetail, {
  type RecipeViewMode,
} from "~/domains/recipe/ui/recipe-detail";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { PrintIcon } from "~/ui/icons/print.gen";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const EMPTY_DECISIONS: RecipeDecisions = {};

interface WorkflowSearch {
  costingGap?: boolean;
  view?: RecipeViewMode;
  scale?: number;
  nutritionBasis?: NutritionBasis;
}

/** The workflow keys of the recipe route's search; undefined off that route. */
function useRecipeRouteSearch(): WorkflowSearch | undefined {
  return useMatch({
    from: "/_authenticated/recipes/$shortcode",
    shouldThrow: false,
    select: ({ search }) => ({
      costingGap: search.costingGap,
      view: search.view,
      scale: search.scale,
      nutritionBasis: search.nutritionBasis,
    }),
    structuralSharing: true,
  });
}

/**
 * The cooking workflow: view switcher, scaling, nutrition basis and costing
 * coverage, all URL state on the recipe route (which keeps `route.detail: null`
 * for exactly those keys). Beside a list the inspector draws the same workflow
 * on local state: the list route owns its search. Availability and the
 * record-level actions use the persistent detail header.
 */
export const RecipeWorkflow: DetailSlotComponent<"recipe"> = ({
  record: recipe,
}) => {
  const routed = useRecipeRouteSearch();
  const [local, setLocal] = useState<WorkflowSearch>({});
  const [decisionsState, setDecisionsState] = useState<{
    recipeId: string;
    decisions: RecipeDecisions;
  }>(() => ({ recipeId: recipe.id, decisions: EMPTY_DECISIONS }));
  const decisions =
    decisionsState.recipeId === recipe.id
      ? decisionsState.decisions
      : EMPTY_DECISIONS;
  const setDecisions = (next: RecipeDecisions) =>
    setDecisionsState({ recipeId: recipe.id, decisions: next });
  const navigate = useNavigate({ from: "/recipes/$shortcode" });
  const update = (patch: WorkflowSearch, replace?: boolean) => {
    if (routed === undefined) {
      setLocal((previous) => ({ ...previous, ...patch }));
      return;
    }
    void navigate({
      to: ".",
      search: (previous) => ({ ...previous, ...patch }),
      replace,
    });
  };
  const {
    costingGap: openCostingGap,
    view,
    scale,
    nutritionBasis = "whole",
  } = routed ?? local;
  const recipeView = view ?? "standard";
  // Defaults stay out of the URL so links stay clean.
  const setRecipeView = (next: RecipeViewMode) =>
    update({ view: next === "standard" ? undefined : next });
  const setScale = (factor: number) =>
    update({ scale: factor === 1 ? undefined : factor });
  const setNutritionBasis = (basis: NutritionBasis) =>
    update({ nutritionBasis: basis === "whole" ? undefined : basis });
  const setCostingGapOpen = (open: boolean) =>
    update({ costingGap: open ? true : undefined }, !open);
  return (
    <Stack gap="md">
      <DetailAction>
        <RecipeActions record={recipe} scale={scale} decisions={decisions} />
      </DetailAction>
      <FoodHistory subject={{ kind: "recipe", recipeId: recipe.id }} />
      <RecipeDetail
        recipe={recipe}
        openCostingGap={openCostingGap}
        onCostingGapOpenChange={setCostingGapOpen}
        view={recipeView}
        onViewChange={setRecipeView}
        nutritionBasis={nutritionBasis}
        onNutritionBasisChange={setNutritionBasis}
        scale={scale}
        onScaleChange={setScale}
        decisions={decisions}
        onDecisionsChange={setDecisions}
      />
      {/* Cooking reads first; the glance already answers "can I make this?". */}
      <EntityReportSlot slot="recipe.availability" id={recipe.id} />
    </Stack>
  );
};

export const RecipeActions: FC<{
  record: DetailRecordOf<"recipe">;
  scale?: number;
  decisions?: RecipeDecisions;
}> = ({ record: recipe, scale: providedScale, decisions }) => {
  const { scale: routeScale, nutritionBasis } = useRecipeRouteSearch() ?? {};
  const scale = providedScale ?? routeScale;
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
              scale,
              nutritionBasis,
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
