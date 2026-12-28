import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { CopyDebugButton } from "~/domains/recipe/ui/copy-debug-button";
import {
  buildDisplayQuantities,
  gramMapFromCosting,
} from "~/domains/recipe/ui/ingredient-quantities";
import { recipeTreeToMarkdown } from "~/domains/recipe/ui/recipe-export-markdown";
import { RecipeIngredientMatrixView } from "~/domains/recipe/ui/recipe-ingredient-matrix-view";
import { RecipePrepSheetView } from "~/domains/recipe/ui/recipe-prep-sheet-view";
import { RecipeScaleControl } from "~/domains/recipe/ui/recipe-scale-control";
import { scaleRecipe } from "~/domains/recipe/ui/recipe-scaling";
import { useRecipeDecisions } from "~/domains/recipe/ui/recipe-workflow-state";
import { useRecipeTree } from "~/domains/recipe/ui/use-recipe-tree";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { Page } from "~/entity/page/page";
import { useDetailTitle } from "~/lib/hooks/use-document-title";
import { recipeServingBoundsForRead } from "~/lib/recipe-servings";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { ContactSheetIcon } from "~/ui/icons/contact-sheet.gen";
import { PrintIcon } from "~/ui/icons/print.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";

const route = getRouteApi("/_authenticated/recipes/$shortcode_/export");

type ExportFormat = "prep" | "matrix";

const FORMAT_OPTIONS: readonly (PickerOption & { value: ExportFormat })[] = [
  {
    value: "prep",
    label: "Prep sheet",
    icon: <TaskIcon className="size-4" />,
  },
  {
    value: "matrix",
    label: "Matrix",
    icon: <ContactSheetIcon className="size-4" />,
  },
];

/** Guard split — see the note on RecipeDetailPage in recipes.$shortcode.tsx. */
export function RecipeExportPage() {
  const { shortcode } = route.useParams();
  const { data: recipe } = useSuspenseQuery(
    entityDetailFor("recipe").queryOptions(shortcode),
  );
  if (!recipe) return null;
  return <RecipeExportBody recipe={recipe} />;
}

function RecipeExportBody({ recipe }: { recipe: RecipeOut }) {
  const { shortcode } = route.useParams();
  const { format: rawFormat, scale } = route.useSearch();
  const navigate = useNavigate();

  useDetailTitle(shortcode, `${recipe.name} — export`);

  const format: ExportFormat = rawFormat ?? "prep";
  const factor = scale ?? 1;

  const scaledRecipe = useMemo(
    () => scaleRecipe(recipe, factor),
    [recipe, factor],
  );
  const recipesForData = useMemo(() => [recipe], [recipe]);
  // The sheet prints what the recipe page showed, choices included.
  const { decisions } = useRecipeDecisions(recipe);
  const choices = Object.keys(decisions).length;
  const { ingMap, recipeMap } = useRecipeCostingData(recipesForData, decisions);
  const { tree, costingById } = useRecipeTree(
    scaledRecipe,
    ingMap,
    recipeMap,
    true,
    decisions,
  );
  const rootCosting = costingById?.get(recipe.id) ?? null;
  const totals = rootCosting?.totals ?? null;

  const setFormat = (next: ExportFormat) =>
    navigate({
      to: ".",
      search: (prev) => ({
        ...prev,
        format: next === "prep" ? undefined : next,
      }),
    });
  const setScale = (f: number) =>
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, scale: f === 1 ? undefined : f }),
    });

  const getMarkdown = () =>
    tree
      ? recipeTreeToMarkdown(tree, {
          flavor: format,
          quantityText: (node, row) => {
            const gramById = gramMapFromCosting(node.costing);
            return buildDisplayQuantities(row.row, gramById)
              .map((q) => q.text)
              .join(" / ");
          },
        })
      : "";

  return (
    <Page variant="bare">
      <div className="mx-auto max-w-3xl">
        <Row align="center" gap="sm" wrap className="mb-4 print:hidden">
          <Picker
            mode="segmented"
            label="Export format"
            options={FORMAT_OPTIONS}
            value={format}
            onValueChange={(value) => {
              const choice = FORMAT_OPTIONS.find(
                (option) => option.value === value,
              );
              if (choice) void setFormat(choice.value);
            }}
          />
          <RecipeScaleControl
            recipe={recipe}
            totals={totals}
            missingWeightLinks={[]}
            servings={recipeServingBoundsForRead(recipe)}
            factor={factor}
            onFactorChange={setScale}
          />
          <Row align="center" gap="sm" className="ml-auto">
            <CopyDebugButton
              getText={getMarkdown}
              label="Copy Markdown"
              toastLabel="Copied markdown"
              title="Copy this sheet as Markdown"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => window.print()}
            >
              <PrintIcon className="mr-2 size-4" />
              Print
            </Button>
          </Row>
        </Row>

        {choices > 0 ? (
          <Description className="mb-4">
            Includes {countLabel(choices, "choice")} you made on the recipe
            page.
          </Description>
        ) : null}

        {tree ? (
          format === "prep" ? (
            <RecipePrepSheetView tree={tree} titled />
          ) : (
            <RecipeIngredientMatrixView tree={tree} />
          )
        ) : (
          <div className="h-[300px]">
            <LoadingLine align="center" />
          </div>
        )}
      </div>
    </Page>
  );
}

type RecipeOut = DetailRecordOf<"recipe">;
