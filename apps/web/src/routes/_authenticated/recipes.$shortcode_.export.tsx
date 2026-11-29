import { BookOpenIcon } from "@phosphor-icons/react/dist/csr/BookOpen";
import { GitBranchIcon } from "@phosphor-icons/react/dist/csr/GitBranch";
import { GridNineIcon } from "@phosphor-icons/react/dist/csr/GridNine";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { PrinterIcon } from "@phosphor-icons/react/dist/csr/Printer";
import { TreeViewIcon } from "@phosphor-icons/react/dist/csr/TreeView";
import { useSuspenseQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  notFound,
  stripSearchParams,
  useNavigate,
} from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import { Page } from "~/entity/page/page";
import { getRecipeNutritionBasis } from "~/entity/presentation/recipe-utils";
import { CopyDebugButton } from "~/features/recipe/copy-debug-button";
import {
  buildDisplayQuantities,
  gramMapFromCosting,
} from "~/features/recipe/ingredient-quantities";
import { recipeTreeToMarkdown } from "~/features/recipe/recipe-export-markdown";
import { RecipeFlowView } from "~/features/recipe/recipe-flow-view";
import { RecipeIngredientMatrixView } from "~/features/recipe/recipe-ingredient-matrix-view";
import { RecipeMagazineView } from "~/features/recipe/recipe-magazine-view";
import { RecipePrepSheetView } from "~/features/recipe/recipe-prep-sheet-view";
import { RecipeScaleControl } from "~/features/recipe/recipe-scale-control";
import { scaleRecipe } from "~/features/recipe/recipe-scaling";
import { RecipeSpecView } from "~/features/recipe/recipe-spec-view";
import { useRecipeTree } from "~/features/recipe/use-recipe-tree";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import { pageTitle } from "~/lib/page-title";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import { SimpleLoading } from "~/ui/feedback/loading-skeletons";
import { RouteErrorComponent } from "~/ui/feedback/route-error";
import { useDetailTitle } from "~/ui/hooks/use-document-title";
import { Row } from "~/ui/layout/row";
import { Button } from "~/ui/primitives/button";

import { recipeExportSearchSchema } from "./-recipe-export-search";

type ExportFormat = "prep" | "read" | "nested" | "matrix" | "flow";

const FORMAT_OPTIONS: readonly (PickerOption & { value: ExportFormat })[] = [
  {
    value: "prep",
    label: "Prep sheet",
    icon: <ListChecksIcon className="size-4" />,
  },
  { value: "read", label: "Read", icon: <BookOpenIcon className="size-4" /> },
  { value: "nested", label: "Spec", icon: <TreeViewIcon className="size-4" /> },
  {
    value: "matrix",
    label: "Matrix",
    icon: <GridNineIcon className="size-4" />,
  },
  { value: "flow", label: "Flow", icon: <GitBranchIcon className="size-4" /> },
];

const searchDefaults = {
  format: undefined,
  scale: undefined,
  nutritionBasis: undefined,
} as const;

export const Route = createFileRoute(
  "/_authenticated/recipes/$shortcode_/export",
)({
  validateSearch: recipeExportSearchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  loader: async ({ params, context }) => {
    const data = await context.queryClient.ensureQueryData(
      entityDetailFor("recipe").queryOptions(params.shortcode),
    );
    if (!data) throw notFound();
  },
  pendingComponent: DetailPagePending,
  errorComponent: RouteErrorComponent,
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`${params.shortcode} — export`) }],
  }),
  component: RecipeExportPage,
});

/** Guard split — see the note on RecipeDetailPage in recipes.$shortcode.tsx. */
function RecipeExportPage() {
  const { shortcode } = Route.useParams();
  const { data: recipe } = useSuspenseQuery(
    entityDetailFor("recipe").queryOptions(shortcode),
  );
  if (!recipe) return null;
  return <RecipeExportBody recipe={recipe} />;
}

function RecipeExportBody({ recipe }: { recipe: RecipeOut }) {
  const { shortcode } = Route.useParams();
  const { format: rawFormat, scale, nutritionBasis } = Route.useSearch();
  const navigate = useNavigate();
  const [flowReady, setFlowReady] = useState(false);
  const handleFlowReadyChange = useCallback((ready: boolean) => {
    setFlowReady(ready);
  }, []);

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
    format !== "flow",
  );
  const rootCosting = costingById?.get(recipe.id) ?? null;
  const totals = rootCosting?.totals ?? null;
  const nutritionView = getRecipeNutritionBasis(recipe, nutritionBasis, factor);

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
    format !== "flow" && format !== "read" && tree
      ? recipeTreeToMarkdown(tree, {
          flavor: format,
          quantityText: (node, row) => {
            // Both prep and nested render full-batch (native) amounts.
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
              if (choice) setFormat(choice.value);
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
            {format !== "flow" && format !== "read" && (
              <CopyDebugButton
                getText={getMarkdown}
                label="Copy Markdown"
                toastLabel="Copied markdown"
                title="Copy this sheet as Markdown"
              />
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => window.print()}
              disabled={format === "flow" && !flowReady}
            >
              <PrinterIcon className="mr-2 size-4" />
              Print
            </Button>
          </Row>
        </Row>

        {format === "read" ? (
          <RecipeMagazineView
            recipe={scaledRecipe}
            totals={totals}
            costing={rootCosting}
            nutrition={
              totals
                ? scaleNutrition(
                    totals.estimates.nutrition,
                    nutritionView.factor,
                  )
                : null
            }
            nutritionBasisLabel={nutritionView.label}
            nutritionFactor={nutritionView.factor}
          />
        ) : format === "flow" ? (
          <RecipeFlowView
            recipe={recipe}
            scaledRecipe={scaledRecipe}
            layout="table"
            onReadyChange={handleFlowReadyChange}
          />
        ) : tree ? (
          format === "prep" ? (
            <RecipePrepSheetView tree={tree} hideGrid />
          ) : format === "matrix" ? (
            <RecipeIngredientMatrixView tree={tree} />
          ) : (
            <RecipeSpecView tree={tree} variant="export" />
          )
        ) : (
          <div className="h-[300px]">
            <SimpleLoading />
          </div>
        )}
      </div>
    </Page>
  );
}

type RecipeOut = DetailRecordOf<"recipe">;
