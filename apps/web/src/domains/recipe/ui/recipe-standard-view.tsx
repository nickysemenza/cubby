import type { NutritionBasis } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { lazy, Suspense, useMemo } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { getRecipeNutritionBasis } from "~/entity/presentation/recipe-utils";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import type { UnitSystemPreference } from "~/lib/quantity-presentation";
import NutritionBars from "~/ui/data-ink/nutrition-bars";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { RecipeInstructions } from "./recipe-instructions";
import type { RecipeWorkflowModel } from "./recipe-workflow-model";
import { RecipeIngredientList } from "./recipeingredientlist";

const RecipeCostTreemap = lazy(() => import("./recipe-cost-treemap"));

/** The ingredient table with every measure, then the method. */
export function RecipeStandardView({
  recipe,
  model,
  factor,
  nutritionBasis,
  unitPreference,
  decisions,
  onDecisionsChange,
}: {
  recipe: DetailRecordOf<"recipe">;
  model: RecipeWorkflowModel;
  factor: number;
  nutritionBasis: NutritionBasis;
  unitPreference: UnitSystemPreference;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
}) {
  const basis = getRecipeNutritionBasis(recipe, nutritionBasis, factor);
  const hasIngredients = recipe.sections.some(
    (section) => section.ingredients.length > 0,
  );
  return (
    <Stack gap="lg">
      <RecipeIngredientList
        ingMap={model.ingMap ?? undefined}
        costing={model.costing}
        tree={model.tree}
        gaps={model.totalsGaps}
        recipeShortcode={recipe.id}
        nutritionFactor={basis.factor}
        nutritionUpperFactor={basis.upperFactor}
        rootRecipe={model.scaledRecipe}
        recipeMap={model.recipeMap}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
        onPromoteOption={model.onPromoteOption}
        onSetSubRecipeDefault={model.onSetSubRecipeDefault}
        isMutating={model.isMutating}
        unitPreference={unitPreference}
      />
      <Section headingAs="h2" title="Method">
        <RecipeInstructions recipe={model.scaledRecipe} />
      </Section>
      {hasIngredients ? (
        <Disclosure
          summary="Cost and nutrition by ingredient"
          keepFolded
          className="border-t border-border pt-2"
        >
          <RecipeBreakdown model={model} basis={basis} />
        </Disclosure>
      ) : null}
    </Stack>
  );
}

function RecipeBreakdown({
  model: { costing, totals },
  basis,
}: {
  model: RecipeWorkflowModel;
  basis: ReturnType<typeof getRecipeNutritionBasis>;
}) {
  const rows = costing?.rows;
  const { factor, upperFactor, label } = basis;
  // A serving range has two factors, so the bars get rows already scaled.
  const nutritionRows = useMemo(
    () =>
      upperFactor == null
        ? rows
        : rows?.map((row) => ({
            ...row,
            nutrition: scaleNutrition(row.nutrition, factor, upperFactor),
          })),
    [rows, factor, upperFactor],
  );
  const nutrition = useMemo(
    () =>
      totals
        ? scaleNutrition(totals.estimates.nutrition, factor, upperFactor)
        : null,
    [totals, factor, upperFactor],
  );
  if (!rows || !nutritionRows) return <LoadingLine />;
  return (
    <Suspense fallback={<LoadingLine />}>
      <div className="grid gap-6 pt-2 lg:grid-cols-2">
        <Section headingAs="h4" title="Cost">
          <RecipeCostTreemap
            ingredients={rows}
            totalCost={totals?.price ?? 0}
          />
        </Section>
        <Section headingAs="h4" title="Nutrition">
          <NutritionBars
            ingredients={nutritionRows}
            nutrition={nutrition}
            basisLabel={label}
            factor={upperFactor == null ? factor : 1}
          />
        </Section>
      </div>
    </Suspense>
  );
}
