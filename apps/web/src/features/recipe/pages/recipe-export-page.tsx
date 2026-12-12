import { GridNineIcon } from "@phosphor-icons/react/dist/csr/GridNine";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { PrinterIcon } from "@phosphor-icons/react/dist/csr/Printer";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { Page } from "~/entity/page/page";
import { CopyDebugButton } from "~/features/recipe/copy-debug-button";
import {
  buildDisplayQuantities,
  gramMapFromCosting,
} from "~/features/recipe/ingredient-quantities";
import { recipeTreeToMarkdown } from "~/features/recipe/recipe-export-markdown";
import { RecipeIngredientMatrixView } from "~/features/recipe/recipe-ingredient-matrix-view";
import { RecipePrepSheetView } from "~/features/recipe/recipe-prep-sheet-view";
import { RecipeScaleControl } from "~/features/recipe/recipe-scale-control";
import { scaleRecipe } from "~/features/recipe/recipe-scaling";
import { useRecipeTree } from "~/features/recipe/use-recipe-tree";
import { useDetailTitle } from "~/lib/hooks/use-document-title";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";

const route = getRouteApi("/_authenticated/recipes/$shortcode_/export");

type ExportFormat = "prep" | "matrix";

const FORMAT_OPTIONS: readonly (PickerOption & { value: ExportFormat })[] = [
  {
    value: "prep",
    label: "Prep sheet",
    icon: <ListChecksIcon className="size-4" />,
  },
  {
    value: "matrix",
    label: "Matrix",
    icon: <GridNineIcon className="size-4" />,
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
  const { ingMap, recipeMap } = useRecipeCostingData(recipesForData);
  const { tree, costingById } = useRecipeTree(
    scaledRecipe,
    ingMap,
    recipeMap,
    true,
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
              <PrinterIcon className="mr-2 size-4" />
              Print
            </Button>
          </Row>
        </Row>

        {tree ? (
          format === "prep" ? (
            <RecipePrepSheetView tree={tree} hideGrid />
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
