import type { RecipeAvailability } from "@cubby/schemas/availability";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { recipeTimeEntries } from "~/entity/presentation/recipe-utils";
import { MarkdownText } from "~/entity/prose/markdown";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { useDebug } from "~/lib/hooks/use-debug";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useWakeLock, type WakeLockState } from "~/lib/hooks/use-wake-lock";
import { PerfProfiler } from "~/lib/perf/perf-profiler";
import { useUnitSystemPreference } from "~/lib/quantity-presentation";
import { recipeServingBoundsForRead } from "~/lib/recipe-servings";
import { recipeTimeSaysMore } from "~/lib/recipe-time";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { DrinkIcon } from "~/ui/icons/drink.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { IngredientComponentGrid } from "./ingredient-component-grid";
import { RecipeCookSpread } from "./recipe-cook-spread";
import { RecipeTotalsCoverageButton } from "./recipe-costing-coverage";
import { RecipeCostingDebugCard } from "./recipe-costing-debug-card";
import { RecipeFormulaView } from "./recipe-formula-view";
import { RecipeLastTimeStrip } from "./recipe-last-time-strip";
import { RecipeLineage } from "./recipe-lineage";
import { RecipePrepSheetView } from "./recipe-prep-sheet-view";
import { RecipeScaleControl } from "./recipe-scale-control";
import { RecipeStandardView } from "./recipe-standard-view";
import { RecipeTagList } from "./recipe-tag";
import { recipeViewModes, type RecipeViewMode } from "./recipe-views";
import { useRecipeWorkflowModel } from "./recipe-workflow-model";
import {
  clearLocalRecipeView,
  useRecipeWorkflow,
} from "./recipe-workflow-state";

type RecipeOut = DetailRecordOf<"recipe">;

const VIEW_LABELS = {
  standard: "Standard",
  formula: "Formula",
  cook: "Cook",
  prep: "Prep",
  matrix: "Matrix",
} satisfies Record<RecipeViewMode, string>;
const VIEW_OPTIONS: readonly (PickerOption & { value: RecipeViewMode })[] =
  recipeViewModes.map((value) => ({ value, label: VIEW_LABELS[value] }));

/**
 * Ingredients and method in five views over one scale, one set of line choices
 * and one costing pass, so no two views can disagree about a number.
 */
export const RecipeWorkflow: DetailSlotComponent<"recipe"> = ({
  record: recipe,
}) => {
  const hydrated = useHydrated();
  const workflow = useRecipeWorkflow(recipe);
  const { view, scale: factor, decisions, setDecisions } = workflow;
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();
  const { isDebugEnabled } = useDebug();
  // Held here so the screen stays awake through a change of view.
  const wakeLock = useWakeLock();
  useEffect(() => () => clearLocalRecipeView(recipe.id), [recipe.id]);
  // Once opened, Cook stays mounted so timers and ticked steps outlive a look
  // at another view.
  const [cookedId, setCookedId] = useState<string | null>(null);
  if (view === "cook" && cookedId !== recipe.id) setCookedId(recipe.id);
  const cookOpened = view === "cook" || cookedId === recipe.id;

  const model = useRecipeWorkflowModel({
    recipe,
    factor,
    decisions,
    onDecisionsChange: setDecisions,
  });
  const activeDecisions = Object.keys(decisions).length;
  const availability = useQuery({
    ...recipeAvailability.getRecipeAvailability.queryOptions({
      recipeId: recipe.id,
      decisions,
      scale: factor === 1 ? undefined : factor,
    }),
    enabled: hydrated && (activeDecisions > 0 || view === "formula"),
  });

  return (
    <PerfProfiler id="RecipeWorkflow">
      <Stack gap="lg" className="min-w-0">
        <Stack gap="sm" className="print:hidden">
          <Row align="center" justify="between" wrap gap="sm">
            <Picker
              mode="segmented"
              label="Recipe view"
              options={VIEW_OPTIONS}
              value={view}
              onValueChange={(next) => {
                const choice = VIEW_OPTIONS.find(({ value }) => value === next);
                if (choice) workflow.setView(choice.value);
              }}
            />
            <Row align="center" wrap gap="sm">
              <RecipeTotalsCoverageButton
                gaps={model.totalsGaps}
                currentRecipeShortcode={recipe.id}
                open={workflow.costingGap}
                onOpenChange={workflow.setCostingGapOpen}
                resolved={model.costing !== null}
              />
              <KeepAwakeButton wakeLock={wakeLock} />
            </Row>
          </Row>
          <Row align="center" wrap gap="sm">
            <RecipeScaleControl
              recipe={recipe}
              totals={model.totals}
              missingWeightLinks={model.missingWeightLinks}
              servings={recipeServingBoundsForRead(recipe)}
              factor={factor}
              onFactorChange={workflow.setScale}
            />
            {view === "prep" || view === "matrix" ? null : (
              <UnitSystemSwitch
                value={unitPreference}
                onValueChange={setUnitPreference}
              />
            )}
          </Row>
        </Stack>
        <ActiveDecisionsBar
          activeCount={activeDecisions}
          availability={availability.data}
          pending={availability.isPending}
          error={availability.error}
          onRetry={() => void availability.refetch()}
          onReset={() => setDecisions({})}
        />
        <RecipeHeadnote recipe={recipe} />
        <RecipeLastTimeStrip
          recipeId={recipe.id}
          recipeYield={recipe.yield}
          factor={factor}
          onFactorChange={workflow.setScale}
          enabled={hydrated}
        />
        {cookOpened ? (
          <RecipeCookSpread
            recipe={recipe}
            model={model}
            factor={factor}
            unitPreference={unitPreference}
            decisions={decisions}
            onDecisionsChange={setDecisions}
            wakeLock={wakeLock}
            key={recipe.id}
            hidden={view !== "cook"}
          />
        ) : null}
        {view === "standard" ? (
          <RecipeStandardView
            recipe={recipe}
            model={model}
            factor={factor}
            nutritionBasis={workflow.nutritionBasis}
            unitPreference={unitPreference}
            decisions={decisions}
            onDecisionsChange={setDecisions}
          />
        ) : view === "formula" ? (
          <RecipeFormulaView
            recipe={recipe}
            model={model}
            unitPreference={unitPreference}
            decisions={decisions}
            onDecisionsChange={setDecisions}
            availability={availability.data}
          />
        ) : view === "cook" ? null : !model.tree ? (
          <LoadingLine align="center" />
        ) : view === "prep" ? (
          <RecipePrepSheetView
            tree={model.tree}
            recipeMap={model.recipeMap}
            decisions={decisions}
            onDecisionsChange={setDecisions}
            onPromoteOption={model.onPromoteOption}
            onSetSubRecipeDefault={model.onSetSubRecipeDefault}
            isMutating={model.isMutating}
          />
        ) : (
          <IngredientComponentGrid tree={model.tree} showCost phoneRows />
        )}
        {isDebugEnabled ? (
          <RecipeCostingDebugCard recipeId={recipe.id} />
        ) : null}
      </Stack>
    </PerfProfiler>
  );
};

/** What the source printed about the dish, once for every view. */
function RecipeHeadnote({ recipe }: { recipe: RecipeOut }) {
  const tags = fieldValueOf(recipe.fields.tags);
  const times = recipe.meta?.times;
  const equipment = recipe.meta?.equipment ?? [];
  // Total and active minutes are figures of the page, so those two are drawn
  // here only when the source printed more than the count.
  const facts = [
    ...recipeTimeEntries(times)
      .filter(
        ({ label }) =>
          !(
            label === "Total" &&
            times?.totalMinutes != null &&
            !recipeTimeSaysMore(times.total, times.totalMinutes)
          ) &&
          !(
            label === "Active" &&
            times?.activeMinutes != null &&
            !recipeTimeSaysMore(times.active, times.activeMinutes)
          ),
      )
      .map(({ label, value }) => `${label} ${value}`),
    ...(equipment.length > 0 ? [equipment.join(", ")] : []),
    ...(recipe.meta?.page ? [`p. ${recipe.meta.page}`] : []),
  ];
  return (
    <Stack gap="md" className="empty:hidden">
      {recipe.notes ? (
        <MarkdownText className="max-w-prose text-muted-foreground">
          {recipe.notes}
        </MarkdownText>
      ) : null}
      {facts.length > 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{facts.join(" · ")}</p>
      ) : null}
      {tags?.length ? <RecipeTagList tags={tags} filterable /> : null}
      <RecipeLineage recipe={recipe} />
    </Stack>
  );
}

function KeepAwakeButton({ wakeLock }: { wakeLock: WakeLockState }) {
  if (!wakeLock.supported) return null;
  return (
    <Button
      type="button"
      variant={wakeLock.enabled ? "default" : "outline"}
      size="sm"
      onClick={wakeLock.toggle}
      aria-pressed={wakeLock.enabled}
      title="Keep the screen on while you cook"
    >
      <DrinkIcon />
      Keep awake
    </Button>
  );
}

function ActiveDecisionsBar({
  activeCount,
  availability,
  pending,
  error,
  onRetry,
  onReset,
}: {
  activeCount: number;
  availability: RecipeAvailability | undefined;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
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
      className="rounded-sheet border border-primary/30 bg-primary/5 px-3 py-2 text-xs print:hidden"
    >
      <Row align="center" wrap gap="sm" className="min-w-0">
        <Badge variant="secondary">
          {countLabel(activeCount, "active choice")}
        </Badge>
        {pending ? (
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
              <span className="min-w-0 break-words">
                · Missing: {missingPreview.join(", ")}
                {remainingMissing > 0 ? ` +${remainingMissing}` : ""}
              </span>
            ) : null}
          </Row>
        ) : error ? (
          <InlineLoadFailure
            title="what is on hand"
            error={error}
            onRetry={onRetry}
          />
        ) : null}
      </Row>
      <Button type="button" variant="outline" size="xs" onClick={onReset}>
        <ResetIcon className="size-3.5" />
        Reset choices
      </Button>
    </Row>
  );
}
