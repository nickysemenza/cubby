import type { RecipeAvailability } from "@cubby/schemas/availability";
import type { ReportSlot } from "@cubby/schemas/entity-report";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type React from "react";
import { lazy, Suspense, useMemo, useState } from "react";
import { toast } from "sonner";

import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import EntityImageList from "~/entity/components/entity-image-list";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import {
  getIngredientName,
  getRecipeNutritionBasis,
} from "~/entity/presentation/recipe-utils";
import { MarkdownText } from "~/entity/prose/markdown";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { useDebug } from "~/lib/hooks/use-debug";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useWakeLock } from "~/lib/hooks/use-wake-lock";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import { formatEstimate } from "~/lib/nutrition-format";
import { PerfProfiler } from "~/lib/perf/perf-profiler";
import {
  type CalculateTotalsResult,
  type CostingRow,
  type RecipeCosting,
  computeRecipeCosting,
  flattenSections,
} from "~/lib/recipe-costing";
import {
  collectSubRecipeLinePaths,
  pruneDefaultDecisions,
} from "~/lib/recipe-decisions";
import { deriveRecipeTotalsGaps } from "~/lib/recipe-totals-gaps";
import NutritionBars from "~/ui/data-ink/nutrition-bars";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { CookbookIcon } from "~/ui/icons/cookbook.gen";
import { DrinkIcon } from "~/ui/icons/drink.gen";
import { PrintIcon } from "~/ui/icons/print.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { RecipeTotalsCoverageButton } from "./recipe-costing-coverage";
import { RecipeCostingDebugCard } from "./recipe-costing-debug-card";
import { RecipeHero } from "./recipe-hero";
import { RecipeInstructions } from "./recipe-instructions";
import { RecipeLineage } from "./recipe-lineage";
import { RecipePrepSheetView } from "./recipe-prep-sheet-view";
import {
  type MissingWeightLink,
  RecipeScaleControl,
} from "./recipe-scale-control";
import { scaleRecipe } from "./recipe-scaling";
import { RecipeTagList } from "./recipe-tag";
import type { RecipeTreeNode } from "./recipe-tree";
import { RecipeIngredientList } from "./recipeingredientlist";
import { useRecipeTree } from "./use-recipe-tree";

const RecipeCostTreemap = lazy(() => import("./recipe-cost-treemap"));

export type RecipeViewMode = "standard" | "prep";

const RECIPE_VIEW_OPTIONS: readonly (PickerOption & {
  value: RecipeViewMode;
})[] = [
  {
    value: "standard",
    label: "Standard",
    icon: <CookbookIcon className="size-4" />,
  },
  {
    value: "prep",
    label: "Prep",
    icon: <TaskIcon className="size-4" />,
  },
];
const NUTRITION_BASIS_OPTIONS: readonly (PickerOption & {
  value: "whole" | "serving";
})[] = [
  { value: "whole", label: "Whole scaled recipe" },
  { value: "serving", label: "Per serving" },
];

function ActiveDecisionsBar({
  activeCount,
  availability,
  availabilityPending,
  onReset,
}: {
  activeCount: number;
  availability: RecipeAvailability | undefined;
  availabilityPending: boolean;
  onReset: () => void;
}) {
  if (activeCount === 0) return null;
  const missingPreview = availability?.missing.slice(0, 3) ?? [];
  const remainingMissing =
    (availability?.missing.length ?? 0) - missingPreview.length;
  const isReady =
    availability != null &&
    availability.missing.length === 0 &&
    availability.unexpandedSubRecipes === 0;

  return (
    <Row
      align="center"
      justify="between"
      wrap
      gap="sm"
      className="border border-primary/30 bg-primary/5 px-3 py-2 text-xs print:hidden"
    >
      <Row align="center" wrap gap="sm" className="min-w-0">
        <Badge variant="secondary">
          {countLabel(activeCount, "active choice")}
        </Badge>
        {availabilityPending ? (
          <span className="text-muted-foreground">Checking pantry…</span>
        ) : availability ? (
          <Row align="center" wrap gap="xs" className="text-muted-foreground">
            <span className="font-mono text-foreground tabular-nums">
              {availability.availableIngredients}/
              {availability.totalIngredients} on hand (
              {Math.round(availability.coverage * 100)}%)
            </span>
            {isReady ? (
              <Badge variant="positive">Ready to make</Badge>
            ) : missingPreview.length > 0 ? (
              <span className="truncate">
                · Missing: {missingPreview.join(", ")}
                {remainingMissing > 0 ? ` +${remainingMissing}` : ""}
              </span>
            ) : null}
          </Row>
        ) : null}
      </Row>
      <Button type="button" variant="outline" size="xs" onClick={onReset}>
        <ResetIcon className="size-3.5" />
        Reset choices
      </Button>
    </Row>
  );
}

function RecipeViewContent({
  viewMode,
  recipe,
  scaledRecipe,
  tree,
  totals,
  costing,
  ingredientDataItems,
  recipeImages,
  ingredients,
  ingMap,
  recipeMap,
  decisions,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating,
  totalsGaps,
  nutrition,
  nutritionBasisLabel,
  nutritionFactor,
  nutritionUpperFactor,
  useServerCost,
}: {
  viewMode: RecipeViewMode;
  recipe: RecipeOut;
  scaledRecipe: RecipeOut;
  tree: RecipeTreeNode | null;
  totals: CalculateTotalsResult | null;
  costing: RecipeCosting | null;
  ingredientDataItems: RecipeCosting["rows"];
  recipeImages: NonNullable<ReturnType<typeof recipeImagesFor>>;
  ingredients: CostingRow[];
  ingMap: Parameters<typeof RecipeIngredientList>[0]["ingMap"];
  recipeMap: Record<string, RecipeGraphOut>;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  onPromoteOption: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
  isMutating: boolean;
  totalsGaps: React.ComponentProps<typeof RecipeTotalsCoverageButton>["gaps"];
  nutrition: React.ComponentProps<typeof NutritionLabel>["estimates"] | null;
  nutritionBasisLabel: string;
  nutritionFactor: number;
  nutritionUpperFactor?: number;
  useServerCost: boolean;
}) {
  if (viewMode === "prep") {
    if (!tree) return <LoadingRecipeView />;
    return (
      <RecipePrepSheetView
        tree={tree}
        recipeMap={recipeMap}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
        isMutating={isMutating}
      />
    );
  }
  return (
    <RecipeStandardView
      scaledRecipe={scaledRecipe}
      tree={tree}
      totals={totals}
      ingredientDataItems={ingredientDataItems}
      recipeImages={recipeImages}
      ingredients={ingredients}
      ingMap={ingMap}
      recipeMap={recipeMap}
      decisions={decisions}
      onDecisionsChange={onDecisionsChange}
      onPromoteOption={onPromoteOption}
      onSetSubRecipeDefault={onSetSubRecipeDefault}
      isMutating={isMutating}
      costing={costing}
      totalsGaps={totalsGaps}
      recipeShortcode={recipe.id}
      nutrition={nutrition}
      nutritionBasisLabel={nutritionBasisLabel}
      nutritionFactor={nutritionFactor}
      nutritionUpperFactor={nutritionUpperFactor}
      useServerCost={useServerCost}
    />
  );
}

function LoadingRecipeView() {
  return (
    <div className="h-[300px]">
      <LoadingLine align="center" />
    </div>
  );
}

function RecipeStandardView({
  scaledRecipe,
  tree,
  totals,
  ingredientDataItems,
  recipeImages,
  ingredients,
  ingMap,
  recipeMap,
  decisions,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating,
  costing,
  totalsGaps,
  recipeShortcode,
  nutrition,
  nutritionBasisLabel,
  nutritionFactor,
  nutritionUpperFactor,
  useServerCost,
}: {
  scaledRecipe: RecipeOut;
  tree: RecipeTreeNode | null;
  totals: CalculateTotalsResult | null;
  ingredientDataItems: RecipeCosting["rows"];
  recipeImages: NonNullable<ReturnType<typeof recipeImagesFor>>;
  ingredients: CostingRow[];
  ingMap: Parameters<typeof RecipeIngredientList>[0]["ingMap"];
  recipeMap: Record<string, RecipeGraphOut>;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  onPromoteOption: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
  isMutating: boolean;
  costing: RecipeCosting | null;
  totalsGaps: React.ComponentProps<typeof RecipeTotalsCoverageButton>["gaps"];
  recipeShortcode: RecipeOut["id"];
  nutrition: React.ComponentProps<typeof NutritionLabel>["estimates"] | null;
  nutritionBasisLabel: string;
  nutritionFactor: number;
  nutritionUpperFactor?: number;
  useServerCost: boolean;
}) {
  return (
    <Stack gap="lg">
      <RecipeHero recipe={scaledRecipe} />
      {scaledRecipe.notes ? (
        <MarkdownText className="max-w-prose text-muted-foreground">
          {scaledRecipe.notes}
        </MarkdownText>
      ) : null}
      <RecipeIngredientList
        ingredients={ingredients}
        ingMap={ingMap ?? undefined}
        costing={costing}
        tree={tree}
        gaps={totalsGaps}
        recipeShortcode={recipeShortcode}
        nutritionFactor={nutritionFactor}
        nutritionUpperFactor={nutritionUpperFactor}
        rootRecipe={scaledRecipe}
        recipeMap={recipeMap}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
        isMutating={isMutating}
      />
      <Section headingAs="h2" title="Method">
        <RecipeInstructions recipe={scaledRecipe} />
      </Section>
      <RecipeSummary
        recipeId={recipeShortcode}
        totals={totals}
        nutrition={nutrition}
        nutritionBasisLabel={nutritionBasisLabel}
        useServerCost={useServerCost}
      />
      <RecipeDataCharts
        loading={costing === null}
        ingredients={ingredientDataItems}
        totals={totals}
        nutrition={nutrition}
        nutritionBasisLabel={nutritionBasisLabel}
        nutritionFactor={nutritionFactor}
        nutritionUpperFactor={nutritionUpperFactor}
      />
      {recipeImages.length > 1 ? (
        <Section headingAs="h2" title="More images">
          <EntityImageList images={recipeImages.slice(1)} />
        </Section>
      ) : null}
    </Stack>
  );
}

const RECIPE_COSTING_SLOTS: ReportSlot[] = [
  "recipe.availability",
  "recipe.costing-coverage",
];

function RecipeSummary({
  recipeId,
  totals,
  nutrition,
  nutritionBasisLabel,
  useServerCost,
}: {
  recipeId: RecipeShortcode;
  totals: CalculateTotalsResult | null;
  nutrition: React.ComponentProps<typeof NutritionLabel>["estimates"] | null;
  nutritionBasisLabel: string;
  useServerCost: boolean;
}) {
  const hydrated = useHydrated();
  const reportQuery = useQuery({
    ...entityReport.getMany.queryOptions({
      id: recipeId,
      slots: RECIPE_COSTING_SLOTS,
    }),
    enabled: hydrated && useServerCost,
  });
  if (!totals) return null;
  let serverCostText: string | null = null;
  if (useServerCost) {
    const report = reportQuery.data?.reports.find(
      (entry) => entry.slot === "recipe.costing-coverage",
    )?.report;
    if (report) {
      for (const block of report.blocks) {
        if (block.kind !== "stats") continue;
        const fig = block.figures.find((item) => item.id === "estimatedCost");
        if (fig?.format === "text" && fig.text && fig.text !== "—") {
          serverCostText = fig.text;
          break;
        }
      }
    }
  }
  return (
    <Section headingAs="h2" title="Recipe summary">
      <div className="flex flex-wrap items-start gap-6">
        <div className="grid gap-1 text-sm">
          <span>
            Cost:{" "}
            {serverCostText ?? formatEstimate(totals.estimates.cost, "cost")}
          </span>
          <span>Weight: {Math.round(totals.weight)} g</span>
          <span>{countLabel(totals.totalIngredients, "ingredient")}</span>
        </div>
        {nutrition ? (
          <NutritionLabel
            estimates={nutrition}
            servingLabel={nutritionBasisLabel}
          />
        ) : null}
      </div>
    </Section>
  );
}

function RecipeDataCharts({
  loading,
  ingredients,
  totals,
  nutrition,
  nutritionBasisLabel,
  nutritionFactor,
  nutritionUpperFactor,
}: {
  loading: boolean;
  ingredients: RecipeCosting["rows"];
  totals: CalculateTotalsResult | null;
  nutrition: React.ComponentProps<typeof NutritionLabel>["estimates"] | null;
  nutritionBasisLabel: string;
  nutritionFactor: number;
  nutritionUpperFactor?: number;
}) {
  const chartIngredients = useMemo(
    () =>
      nutritionUpperFactor == null
        ? ingredients
        : ingredients.map((row) => ({
            ...row,
            nutrition: scaleNutrition(
              row.nutrition,
              nutritionFactor,
              nutritionUpperFactor,
            ),
          })),
    [ingredients, nutritionFactor, nutritionUpperFactor],
  );
  if (loading) return <LoadingRecipeView />;
  // Nothing to break down; the ingredient table above already says so.
  // Regression: an ingredient-less recipe spun here forever.
  if (ingredients.length === 0) return null;
  const chart = (
    <div className="grid gap-6 lg:grid-cols-2">
      <Section headingAs="h2" title="Cost breakdown">
        <RecipeCostTreemap
          ingredients={ingredients}
          totalCost={totals?.price ?? 0}
        />
      </Section>
      <Section headingAs="h2" title="Nutrition breakdown">
        <NutritionBars
          ingredients={chartIngredients}
          nutrition={nutrition}
          basisLabel={nutritionBasisLabel}
          factor={nutritionUpperFactor == null ? nutritionFactor : 1}
        />
      </Section>
    </div>
  );
  return <Suspense fallback={<LoadingRecipeView />}>{chart}</Suspense>;
}

function RecipeWorkflowContent({
  recipe,
  scaledRecipe,
  viewMode,
  setViewMode,
  factor,
  setFactor,
  totals,
  missingWeightLinks,
  totalsGaps,
  wakeLock,
  tree,
  costing,
  ingredientDataItems,
  ingredients,
  ingMap,
  recipeMap,
  decisions,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating,
  liveAvailability,
  liveAvailabilityPending,
  nutritionNutrients,
  nutritionServingLabel,
  nutritionBasis,
  onNutritionBasisChange,
  hasServingBasis,
  recipeImages,
  isDebugEnabled,
  openCostingGap,
  onCostingGapOpenChange,
  costingCoverageResolved,
}: {
  recipe: RecipeOut;
  scaledRecipe: RecipeOut;
  viewMode: RecipeViewMode;
  setViewMode: (view: RecipeViewMode) => void;
  factor: number;
  setFactor: (factor: number) => void;
  totals: CalculateTotalsResult | null;
  missingWeightLinks: MissingWeightLink[];
  totalsGaps: React.ComponentProps<typeof RecipeTotalsCoverageButton>["gaps"];
  wakeLock: ReturnType<typeof useWakeLock>;
  tree: RecipeTreeNode | null;
  costing: RecipeCosting | null;
  ingredientDataItems: RecipeCosting["rows"];
  ingredients: CostingRow[];
  ingMap: Parameters<typeof RecipeIngredientList>[0]["ingMap"];
  recipeMap: Record<string, RecipeGraphOut>;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  onPromoteOption: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
  isMutating: boolean;
  liveAvailability: RecipeAvailability | undefined;
  liveAvailabilityPending: boolean;
  nutritionNutrients:
    | React.ComponentProps<typeof NutritionLabel>["estimates"]
    | null;
  nutritionServingLabel: string;
  nutritionBasis: "whole" | "serving";
  onNutritionBasisChange: (basis: "whole" | "serving") => void;
  hasServingBasis: boolean;
  recipeImages: NonNullable<ReturnType<typeof recipeImagesFor>>;
  isDebugEnabled: boolean;
  openCostingGap?: boolean;
  onCostingGapOpenChange?: (open: boolean) => void;
  costingCoverageResolved: boolean;
}) {
  const activeDecisionCount = Object.keys(decisions).length;
  const nutritionScale = getRecipeNutritionBasis(
    recipe,
    nutritionBasis,
    factor,
  );
  return (
    <Stack gap="lg">
      <RecipeWorkflowControls
        recipe={recipe}
        viewMode={viewMode}
        setViewMode={setViewMode}
        factor={factor}
        setFactor={setFactor}
        totals={totals}
        missingWeightLinks={missingWeightLinks}
        totalsGaps={totalsGaps}
        openCostingGap={openCostingGap}
        onCostingGapOpenChange={onCostingGapOpenChange}
        costingCoverageResolved={costingCoverageResolved}
        wakeLock={wakeLock}
        nutritionBasis={nutritionBasis}
        onNutritionBasisChange={onNutritionBasisChange}
        hasServingBasis={hasServingBasis}
      />
      <RecipeLineage recipe={recipe} />
      <ActiveDecisionsBar
        activeCount={activeDecisionCount}
        availability={liveAvailability}
        availabilityPending={liveAvailabilityPending}
        onReset={() => onDecisionsChange({})}
      />
      <RecipeViewContent
        viewMode={viewMode}
        recipe={recipe}
        scaledRecipe={scaledRecipe}
        tree={tree}
        totals={totals}
        costing={costing}
        ingredientDataItems={ingredientDataItems}
        recipeImages={recipeImages}
        ingredients={ingredients}
        ingMap={ingMap}
        recipeMap={recipeMap}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
        isMutating={isMutating}
        totalsGaps={totalsGaps}
        nutrition={nutritionNutrients}
        nutritionBasisLabel={nutritionServingLabel}
        nutritionFactor={nutritionScale.factor}
        nutritionUpperFactor={nutritionScale.upperFactor}
        useServerCost={factor === 1 && activeDecisionCount === 0}
      />
      <RecipeWorkflowSupplemental
        viewMode={viewMode}
        nutritionEstimates={nutritionNutrients}
        nutritionServingLabel={nutritionServingLabel}
        recipeId={recipe.id}
        isDebugEnabled={isDebugEnabled}
      />
    </Stack>
  );
}

function RecipeWorkflowControls({
  recipe,
  viewMode,
  setViewMode,
  factor,
  setFactor,
  totals,
  missingWeightLinks,
  totalsGaps,
  openCostingGap,
  onCostingGapOpenChange,
  costingCoverageResolved,
  wakeLock,
  nutritionBasis,
  onNutritionBasisChange,
  hasServingBasis,
}: {
  recipe: RecipeOut;
  viewMode: RecipeViewMode;
  setViewMode: (view: RecipeViewMode) => void;
  factor: number;
  setFactor: (factor: number) => void;
  totals: CalculateTotalsResult | null;
  missingWeightLinks: MissingWeightLink[];
  totalsGaps: React.ComponentProps<typeof RecipeTotalsCoverageButton>["gaps"];
  openCostingGap?: boolean;
  onCostingGapOpenChange?: (open: boolean) => void;
  costingCoverageResolved: boolean;
  wakeLock: ReturnType<typeof useWakeLock>;
  nutritionBasis: "whole" | "serving";
  onNutritionBasisChange: (basis: "whole" | "serving") => void;
  hasServingBasis: boolean;
}) {
  const effectiveRecipeTags = fieldValueOf(recipe.fields.tags);

  return (
    <Row
      align="center"
      justify="between"
      wrap
      gap="sm"
      className="print:hidden"
    >
      {effectiveRecipeTags?.length ? (
        <RecipeTagList tags={effectiveRecipeTags} filterable />
      ) : null}
      <Row align="center" wrap gap="sm" className="ml-auto">
        <WakeLockButton wakeLock={wakeLock} />
        <RecipeTotalsCoverageButton
          gaps={totalsGaps}
          currentRecipeShortcode={recipe.id}
          open={openCostingGap}
          onOpenChange={onCostingGapOpenChange}
          resolved={costingCoverageResolved}
        />
        <RecipeScaleControl
          recipe={recipe}
          totals={totals}
          missingWeightLinks={missingWeightLinks}
          factor={factor}
          onFactorChange={setFactor}
        />
        {hasServingBasis ? (
          <Picker
            mode="segmented"
            label="Nutrition basis"
            options={NUTRITION_BASIS_OPTIONS}
            value={nutritionBasis}
            onValueChange={(value) => {
              const choice = NUTRITION_BASIS_OPTIONS.find(
                (option) => option.value === value,
              );
              if (choice) onNutritionBasisChange(choice.value);
            }}
          />
        ) : null}
        <Picker
          mode="segmented"
          label="Recipe view"
          iconOnlyOnPhone
          options={RECIPE_VIEW_OPTIONS}
          value={viewMode}
          onValueChange={(value) => {
            const choice = RECIPE_VIEW_OPTIONS.find(
              (option) => option.value === value,
            );
            if (choice) setViewMode(choice.value);
          }}
        />
        <DetailAction>
          <Link
            to="/recipes/$shortcode/export"
            params={{ shortcode: recipe.id }}
            search={{
              scale: factor === 1 ? undefined : factor,
              nutritionBasis:
                nutritionBasis === "whole" ? undefined : nutritionBasis,
            }}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            title="Open the print / export sheet"
          >
            <PrintIcon className="size-3" />
            Print / export
          </Link>
        </DetailAction>
      </Row>
    </Row>
  );
}

function WakeLockButton({
  wakeLock,
}: {
  wakeLock: ReturnType<typeof useWakeLock>;
}) {
  if (!wakeLock.supported) return null;
  const label = wakeLock.enabled
    ? "Screen stays awake while cooking — tap to allow sleep"
    : "Keep screen awake while cooking";
  return (
    <button
      type="button"
      onClick={wakeLock.toggle}
      aria-pressed={wakeLock.enabled}
      title={label}
      className={cn(
        "inline-flex items-center gap-1 border px-2 py-1 text-xs",
        wakeLock.enabled
          ? "border-primary/40 bg-primary/10 text-primary"
          : "border-border text-muted-foreground hover:text-foreground",
      )}
    >
      <DrinkIcon className="size-3.5" />
      {wakeLock.enabled ? "Awake" : "Keep awake"}
    </button>
  );
}

function RecipeWorkflowSupplemental({
  viewMode,
  nutritionEstimates,
  nutritionServingLabel,
  recipeId,
  isDebugEnabled,
}: {
  viewMode: RecipeViewMode;
  nutritionEstimates:
    | React.ComponentProps<typeof NutritionLabel>["estimates"]
    | null;
  nutritionServingLabel: string;
  recipeId: RecipeOut["id"];
  isDebugEnabled: boolean;
}) {
  return (
    <>
      {viewMode === "prep" && nutritionEstimates ? (
        <Section headingAs="h2" title="Nutrition" className="print:hidden">
          <NutritionLabel
            estimates={nutritionEstimates}
            servingLabel={nutritionServingLabel}
          />
        </Section>
      ) : null}
      {isDebugEnabled ? <RecipeCostingDebugCard recipeId={recipeId} /> : null}
    </>
  );
}

const RecipeDetailInner: React.FC<{
  recipe: RecipeOut;
  /** Controlled view mode (e.g. URL-driven on the detail route). */
  view?: RecipeViewMode;
  onViewChange?: (view: RecipeViewMode) => void;
  /** Controlled scale factor (URL-driven on the detail route); 1 = unscaled. */
  scale?: number;
  onScaleChange?: (factor: number) => void;
  /** Controlled nutrition basis; the route persists this beside scale/view. */
  nutritionBasis?: "whole" | "serving";
  onNutritionBasisChange?: (basis: "whole" | "serving") => void;
  /** Opens the live totals-gap popover for a Problems drill-down. */
  openCostingGap?: boolean;
  onCostingGapOpenChange?: (open: boolean) => void;
  /** Controlled cook/plan line decisions; falls back to local state when omitted. */
  decisions?: RecipeDecisions;
  onDecisionsChange?: (decisions: RecipeDecisions) => void;
}> = ({
  recipe,
  view: controlledView,
  onViewChange,
  scale: controlledScale,
  onScaleChange,
  nutritionBasis: controlledNutritionBasis,
  onNutritionBasisChange,
  openCostingGap,
  onCostingGapOpenChange,
  decisions: controlledDecisions,
  onDecisionsChange,
}) => {
  const queryClient = useQueryClient();
  const effectiveRecipeImages = fieldValueOf(recipe.fields.images);

  // Controlled when the parent supplies view/onViewChange; otherwise self-managed
  // (e.g. the search preview panel embeds this without URL state).
  const [internalView, setInternalView] = useState<RecipeViewMode>("standard");
  const [internalScale, setInternalScale] = useState(1);
  const [internalNutritionBasis, setInternalNutritionBasis] = useState<
    "whole" | "serving"
  >("whole");
  const [internalDecisions, setInternalDecisions] = useState<RecipeDecisions>(
    {},
  );
  const { isDebugEnabled } = useDebug();
  // Kitchen mode: keep the screen awake while the recipe is propped on the
  // counter (iOS auto-locks after ~30s mid-cook). Off by default.
  const wakeLock = useWakeLock();
  const viewMode = controlledView ?? internalView;
  const setViewMode = onViewChange ?? setInternalView;
  const factor = controlledScale ?? internalScale;
  const setFactor = onScaleChange ?? setInternalScale;
  const decisions = controlledDecisions ?? internalDecisions;
  const setDecisions = onDecisionsChange ?? setInternalDecisions;

  // Derived scaled recipe: every amount (plus yield/servings) multiplied by the
  // factor. All downstream views + the costing engine consume this, so scaling
  // is a single transform upstream of the TS→WASM boundary. IDs are preserved.
  const scaledRecipe = useMemo(
    () => scaleRecipe(recipe, factor),
    [recipe, factor],
  );

  const ingredients: CostingRow[] = useMemo(
    () => flattenSections(scaledRecipe.sections),
    [scaledRecipe.sections],
  );

  const recipeImages = effectiveRecipeImages ?? [];

  // Load ingredient data plus the graph of any sub-recipes used as ingredients,
  // so cost/calories roll up correctly. `ingMap` is null until the first load
  // completes. Keyed by ids (scaling doesn't change them), so use the original
  // recipe here to avoid refetch churn on scale.
  const recipesForData = useMemo(() => [recipe], [recipe]);
  const recipesForCosting = useMemo(() => [scaledRecipe], [scaledRecipe]);
  const { ingMap, recipeMap } = useRecipeCostingData(recipesForData, decisions);

  // Expand the recursive sub-recipe tree in prep mode AND in standard mode
  // whenever this recipe actually uses sub-recipes, so sub-recipes expand
  // inline inside the main ingredient RTable.
  const hasSubRecipes = Object.keys(recipeMap).length > 0;
  const treeEnabled =
    viewMode === "prep" || (viewMode === "standard" && hasSubRecipes);
  const { tree, costingById } = useRecipeTree(
    scaledRecipe,
    ingMap,
    recipeMap,
    treeEnabled,
    decisions,
  );

  const costing = useMemo(() => {
    if (costingById) return costingById.get(recipe.id) ?? null;
    return ingMap
      ? (computeRecipeCosting(
          recipesForCosting,
          ingMap,
          getIngredientName,
          recipeMap,
          { decisions },
        ).get(recipe.id) ?? null)
      : null;
  }, [costingById, recipesForCosting, ingMap, recipeMap, recipe.id, decisions]);
  const totals = costing?.totals ?? null;
  const ingredientDataItems = costing?.rows ?? [];

  const hasActiveDecisions = Object.keys(decisions).length > 0;
  const liveAvailabilityQuery = useQuery({
    ...recipeAvailability.getRecipeAvailability.queryOptions({
      recipeId: recipe.id,
      decisions,
    }),
    enabled: hasActiveDecisions,
  });

  const patchLineMutation = useMutation(
    recipeOperations.patchLine.mutationOptions(),
  );
  const updateSubRecipeDefaultMutation = useMutation(
    entityMutation.mutate.forEntity("recipe").mutationOptions(),
  );

  const handlePromoteOption = (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => {
    patchLineMutation.mutate(
      {
        recipeId: ownerRecipeId,
        lineId,
        patch: { promoteOptionIndex: optionIndex },
      },
      {
        onSuccess: () => {
          const next: RecipeDecisions = {};
          for (const [path, entry] of Object.entries(decisions)) {
            if (path === lineId || path.endsWith(`/${lineId}`)) {
              const { optionIndex: _dropped, ...rest } = entry;
              if (Object.keys(rest).length > 0) next[path] = rest;
            } else {
              next[path] = entry;
            }
          }
          setDecisions(pruneDefaultDecisions(next));
          void invalidateOperationTags(queryClient, ripple.recipe);
          toast.success("Updated recipe default option");
        },
      },
    );
  };

  const handleSetSubRecipeDefault = (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => {
    updateSubRecipeDefaultMutation.mutate(
      {
        action: "update",
        entity: "recipe",
        id: subRecipeId,
        data: { defaultSubstituteIngredientId: ingredientId },
      },
      {
        onSuccess: () => {
          const paths = new Set(
            collectSubRecipeLinePaths(
              recipe,
              recipeMap,
              subRecipeId,
              decisions,
            ),
          );
          const next: RecipeDecisions = {};
          for (const [path, entry] of Object.entries(decisions)) {
            if (paths.has(path)) {
              const { optionIndex: _dropped, ...rest } = entry;
              if (Object.keys(rest).length > 0) next[path] = rest;
            } else {
              next[path] = entry;
            }
          }
          setDecisions(pruneDefaultDecisions(next));
          void invalidateOperationTags(queryClient, ripple.recipe);
          toast.success(
            ingredientId
              ? "Saved store-bought substitute as default"
              : "Cleared store-bought default",
          );
        },
      },
    );
  };

  const isMutating =
    patchLineMutation.isPending || updateSubRecipeDefaultMutation.isPending;

  // A serving requires a serving count; a mass/volume yield is not a serving.
  const requestedNutritionBasis =
    controlledNutritionBasis ?? internalNutritionBasis;
  const nutritionView = getRecipeNutritionBasis(
    recipe,
    requestedNutritionBasis,
    factor,
  );
  const nutritionBasis = nutritionView.basis;
  const setNutritionBasis = onNutritionBasisChange ?? setInternalNutritionBasis;
  const nutritionServingLabel = nutritionView.label;
  const nutritionNutrients = useMemo(
    () =>
      totals
        ? scaleNutrition(
            totals.estimates.nutrition,
            nutritionView.factor,
            nutritionView.upperFactor,
          )
        : null,
    [totals, nutritionView.factor, nutritionView.upperFactor],
  );

  const totalsGaps = useMemo(
    () => (costing && ingMap ? deriveRecipeTotalsGaps(costing, ingMap) : []),
    [costing, ingMap],
  );

  const missingWeightLinks = useMemo<MissingWeightLink[]>(
    () =>
      totalsGaps.flatMap((gap) =>
        gap.source === "ingredient" && gap.missing.weight
          ? [
              {
                ingredientShortcode: gap.ingredientShortcode,
                name: gap.name,
                productShortcode: gap.productShortcode,
              },
            ]
          : [],
      ),
    [totalsGaps],
  );

  return (
    <RecipeWorkflowContent
      recipe={recipe}
      scaledRecipe={scaledRecipe}
      viewMode={viewMode}
      setViewMode={setViewMode}
      factor={factor}
      setFactor={setFactor}
      totals={totals}
      missingWeightLinks={missingWeightLinks}
      totalsGaps={totalsGaps}
      openCostingGap={openCostingGap}
      onCostingGapOpenChange={onCostingGapOpenChange}
      costingCoverageResolved={costing !== null && ingMap !== null}
      wakeLock={wakeLock}
      tree={tree}
      costing={costing}
      ingredientDataItems={ingredientDataItems}
      ingredients={ingredients}
      ingMap={ingMap ?? undefined}
      recipeMap={recipeMap}
      decisions={decisions}
      onDecisionsChange={setDecisions}
      onPromoteOption={handlePromoteOption}
      onSetSubRecipeDefault={handleSetSubRecipeDefault}
      isMutating={isMutating}
      liveAvailability={liveAvailabilityQuery.data}
      liveAvailabilityPending={liveAvailabilityQuery.isPending}
      nutritionNutrients={nutritionNutrients}
      nutritionServingLabel={nutritionServingLabel}
      nutritionBasis={nutritionBasis}
      onNutritionBasisChange={setNutritionBasis}
      hasServingBasis={nutritionView.hasServing}
      recipeImages={recipeImages}
      isDebugEnabled={isDebugEnabled}
    />
  );
};

// Profiled boundary so the perf overlay can attribute the recipe-detail render
// churn (the query-streaming re-render storm) to this subtree by name.
const RecipeDetail: React.FC<React.ComponentProps<typeof RecipeDetailInner>> = (
  props,
) => (
  <PerfProfiler id="RecipeDetail">
    <RecipeDetailInner {...props} />
  </PerfProfiler>
);

export default RecipeDetail;

type RecipeOut = DetailRecordOf<"recipe">;
const recipeImagesFor = (recipe: RecipeOut) =>
  fieldValueOf(recipe.fields.images);
