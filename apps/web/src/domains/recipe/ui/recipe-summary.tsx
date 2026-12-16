import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { AddToMeal } from "~/domains/meal/ui/add-to-meal";
import { FoodHistory } from "~/domains/nutrition/ui/food-history";
import type { EntitySummaryComponent } from "~/entity/entity-detail/summary-contract";
import { recipeAvailability } from "~/integrations/tanstack-query/generated/domains/recipeAvailability.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useUnitSystemPreference } from "~/lib/quantity-presentation";
import { FullRecordBridgeFooter } from "~/ui/domain/summary-blocks";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { CookbookIcon } from "~/ui/icons/cookbook.gen";
import { PrintIcon } from "~/ui/icons/print.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { IngredientComponentGrid } from "./ingredient-component-grid";
import { RecipeCookSpread } from "./recipe-cook-spread";
import { RecipeFormulaView } from "./recipe-formula-view";
import { RecipeLastTimeStrip } from "./recipe-last-time-strip";
import { RecipeLineage } from "./recipe-lineage";
import { RecipePrepSheetView } from "./recipe-prep-sheet-view";
import { useRecipeSummaryModel } from "./recipe-summary-model";

type RecipeSummaryMode = "formula" | "cook" | "prep" | "matrix";

const MODE_STORAGE_KEY = "cubby:recipe-summary-mode";
const WIDE_QUERY = "(min-width: 768px)";

const MODE_OPTIONS: readonly (PickerOption & { value: RecipeSummaryMode })[] = [
  {
    value: "formula",
    label: "Formula",
    icon: <CookbookIcon className="size-4" />,
  },
  {
    value: "cook",
    label: "Cook",
    icon: <CookIcon className="size-4" />,
  },
  {
    value: "prep",
    label: "Prep",
    icon: <TaskIcon className="size-4" />,
  },
  {
    value: "matrix",
    label: "Matrix",
    icon: <ContactSheetIcon className="size-4" />,
  },
];

const isMode = (value: unknown): value is RecipeSummaryMode =>
  value === "formula" ||
  value === "cook" ||
  value === "prep" ||
  value === "matrix";

/** The remembered sub-mode, else Formula on desktop and Cook on a phone. */
function readInitialMode(): RecipeSummaryMode {
  try {
    const stored = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (isMode(stored)) return stored;
  } catch {
    // SILENT: storage can be blocked (private mode); the width default applies.
  }
  return typeof window.matchMedia === "function" &&
    !window.matchMedia(WIDE_QUERY).matches
    ? "cook"
    : "formula";
}

function useRecipeSummaryMode() {
  const [mode, setModeState] = useState<RecipeSummaryMode | null>(null);
  // Resolved after mount: neither storage nor the viewport exists during SSR.
  useEffect(() => {
    setModeState(readInitialMode());
  }, []);
  const setMode = (next: RecipeSummaryMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // SILENT: storage can be blocked (private mode); the choice still applies.
    }
  };
  return [mode ?? "formula", setMode] as const;
}

const EMPTY_DECISIONS: RecipeDecisions = {};

/**
 * The recipe's curated Summary lens: one shared scale, unit preference and set
 * of Make / Already made decisions behind four sub-modes — Formula (technical
 * monograph), Cook (editorial spread + kitchen mode), Prep (the prep sheet) and
 * Matrix (ingredient × component).
 */
export const RecipeSummary: EntitySummaryComponent<"recipe"> = ({
  record: recipe,
  onOpenFullRecord,
  fullRecordLinks,
}) => {
  const hydrated = useHydrated();
  const [mode, setMode] = useRecipeSummaryMode();
  const [factor, setFactor] = useState(1);
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();
  const [decisionsState, setDecisionsState] = useState<{
    recipeId: string;
    decisions: RecipeDecisions;
  }>(() => ({ recipeId: recipe.id, decisions: EMPTY_DECISIONS }));
  // Decisions belong to one recipe; navigating to another starts clean.
  const decisions =
    decisionsState.recipeId === recipe.id
      ? decisionsState.decisions
      : EMPTY_DECISIONS;
  const setDecisions = (next: RecipeDecisions) =>
    setDecisionsState({ recipeId: recipe.id, decisions: next });

  const model = useRecipeSummaryModel({
    recipe,
    factor,
    decisions,
    onDecisionsChange: setDecisions,
  });
  const availabilityQuery = useQuery({
    ...recipeAvailability.getRecipeAvailability.queryOptions({
      recipeId: recipe.id,
      decisions,
    }),
    enabled: hydrated,
  });

  const shared = {
    recipe,
    model,
    factor,
    onFactorChange: setFactor,
    unitPreference,
    onUnitPreferenceChange: setUnitPreference,
    decisions,
    onDecisionsChange: setDecisions,
  };

  let body;
  if (mode === "formula") {
    body = (
      <RecipeFormulaView {...shared} availability={availabilityQuery.data} />
    );
  } else if (mode === "cook") {
    body = <RecipeCookSpread {...shared} />;
  } else if (!model.tree) {
    body = <LoadingLine align="center" />;
  } else if (mode === "prep") {
    body = (
      <RecipePrepSheetView
        tree={model.tree}
        hideGrid
        recipeMap={model.recipeMap}
        decisions={decisions}
        onDecisionsChange={setDecisions}
        onPromoteOption={model.onPromoteOption}
        onSetSubRecipeDefault={model.onSetSubRecipeDefault}
        isMutating={model.isMutating}
      />
    );
  } else {
    body = <IngredientComponentGrid tree={model.tree} showCost />;
  }

  return (
    <Stack gap="lg" className="min-w-0">
      <Row
        align="center"
        justify="between"
        wrap
        gap="sm"
        className="print:hidden"
      >
        <Picker
          mode="segmented"
          label="Recipe summary view"
          iconOnlyOnPhone
          options={MODE_OPTIONS}
          value={mode}
          onValueChange={(next) => {
            if (isMode(next)) setMode(next);
          }}
        />
        <Row align="center" gap="sm" wrap>
          <FoodHistory subject={{ kind: "recipe", recipeId: recipe.id }} />
          <AddToMeal
            recipeId={recipe.id}
            recipeName={recipe.name}
            scale={factor === 1 ? undefined : factor}
            decisions={decisions}
          />
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={
              <Link
                to="/recipes/$shortcode/export"
                params={{ shortcode: recipe.id }}
                search={{ scale: factor === 1 ? undefined : factor }}
              />
            }
          >
            <PrintIcon />
            Print / export
          </Button>
        </Row>
      </Row>
      <RecipeLineage recipe={recipe} />
      <RecipeLastTimeStrip
        recipeId={recipe.id}
        recipeYield={recipe.yield}
        factor={factor}
        onFactorChange={setFactor}
        enabled={hydrated}
      />
      {body}
      <FullRecordBridgeFooter
        items={fullRecordLinks}
        onOpenFullRecord={onOpenFullRecord}
      />
    </Stack>
  );
};
