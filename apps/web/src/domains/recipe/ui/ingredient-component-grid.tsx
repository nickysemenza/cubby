import { sumBy } from "es-toolkit";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatMakes, gramText } from "~/entity/presentation/recipe-utils";
import { formatCurrencyRange } from "~/lib/number-format";
import { EMPTY_MARK, totalCell } from "~/ui/data-ink/matrix-chrome";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
} from "~/ui/data-ink/matrix/relational-matrix";

import {
  buildIngredientMatrix,
  flattenComponents,
  fullBatchCostByComponent,
  type RecipeTreeNode,
  recipeTreeDisplayImage,
} from "./recipe-tree";

// Ingredient × component grid: rows are ingredients, columns are each sub-recipe
// + the root assembly at FULL BATCH, cells are how much of that ingredient the
// component's batch needs, and the Total column is the full-batch shopping total.
// The ingredient column sticks while the component columns scroll horizontally.
//
// Shared by the print/export sheet (RecipeIngredientMatrixView) and the Prep
// view's "grid" sub-mode. `showCost` adds a per-component batch-cost footer row
// (the Prep view's cost atom); the export sheet leaves it off.

export function IngredientComponentGrid({
  tree,
  showCost = false,
}: {
  tree: RecipeTreeNode;
  showCost?: boolean;
}) {
  const {
    columns,
    rows,
    columnTotals,
    grandTotal,
    costByComponent,
    costTotal,
    costTotalUpper,
  } = useMemo(() => {
    const cols = flattenComponents(tree);
    const matrix = buildIngredientMatrix(tree);
    // Per-component column total (sum of its direct-ingredient cells).
    const colTotals = new Map<string, number>();
    for (const row of matrix) {
      for (const [recipeId, grams] of row.byComponent) {
        colTotals.set(recipeId, (colTotals.get(recipeId) ?? 0) + grams);
      }
    }
    // Per-component direct-leaf cost (the cost atom) — sums to `total`, same
    // axis as the gram subtotal row (sub-recipe rows aren't double-counted).
    const { byComponent, total, totalUpper } = fullBatchCostByComponent(tree);
    return {
      // Column key is the component's recipe id — the same key `byComponent`
      // and `columnTotals` are keyed by, so cells look up without a mapping.
      columns: cols.map((node): RelationalMatrixColumn<RecipeTreeNode> => ({
        key: node.recipe.id,
        exportLabel: node.recipe.name,
        data: node,
      })),
      rows: matrix,
      columnTotals: colTotals,
      grandTotal: sumBy(matrix, (r) => r.total),
      costByComponent: byComponent,
      costTotal: total,
      costTotalUpper: totalUpper,
    };
  }, [tree]);

  const footer: CrossTabFooterRow[] = [
    {
      key: "subtotal",
      label: "Subtotal",
      labelTitle:
        "Total ingredient weight per component (raw inputs — differs from the yield when a batch loses water in cooking)",
      cell: (recipeId) =>
        columnTotals.has(recipeId)
          ? gramText(columnTotals.get(recipeId)!)
          : EMPTY_MARK,
      pinnedCell: () => (
        <span className="text-primary">{gramText(grandTotal)}</span>
      ),
    },
  ];
  if (showCost) {
    footer.push({
      key: "cost",
      label: "Cost",
      emphasis: "plain",
      cell: (recipeId) =>
        costByComponent.has(recipeId)
          ? formatCurrencyRange(
              costByComponent.get(recipeId)!.price,
              costByComponent.get(recipeId)!.priceUpper,
            )
          : EMPTY_MARK,
      pinnedCell: () => (
        <span className="text-primary">
          {costTotal != null
            ? formatCurrencyRange(costTotal, costTotalUpper ?? undefined)
            : EMPTY_MARK}
        </span>
      ),
    });
  }

  return (
    <RelationalMatrix
      cornerLabel="Ingredient"
      columns={columns}
      rows={rows.map((row) => ({
        id: row.ingredientId,
        depth: 0,
        hasChildren: false,
        childCount: 0,
        expanded: false,
        matched: true,
        data: row,
      }))}
      rowIndent={false}
      columnHeaderLayout="horizontal"
      hideToolbar
      trailingColumns={[
        {
          key: "total",
          header: "Total",
          align: "right",
          cellClassName: totalCell,
          exportValue: ({ data: row }) =>
            `${gramText(row.total)}${row.estimated ? " ~" : ""}`,
          cell: ({ data: row }) => (
            <>
              {gramText(row.total)}
              {row.estimated && <span className="text-warning"> ~</span>}
            </>
          ),
        },
      ]}
      footer={footer}
      getRowExportLabel={({ data: row }) => row.name}
      renderColumnHeader={({ data: node }) => {
        const makes = formatMakes(
          node.recipe.yield,
          node.costing?.totals.weight ?? null,
        );
        return (
          <>
            <div>
              <EntityRefLink
                displayImage={recipeTreeDisplayImage(node.recipe)}
                entity="recipe"
                id={node.recipe.id}
                name={node.recipe.name}
              />
            </div>
            {makes && (
              <div className="text-2xs font-normal tracking-normal text-muted-foreground normal-case">
                makes {makes}
              </div>
            )}
          </>
        );
      }}
      renderRowHeader={({ data: row }) => (
        <EntityRefLink
          entity="ingredient"
          id={row.ingredientShortcode}
          name={row.name}
        />
      )}
      getCell={({ data: row }, column) => {
        const grams = row.byComponent.get(column.key);
        if (grams == null) return null;
        const text = gramText(grams);
        return {
          numericValue: grams,
          exportText: text,
          content: text,
        };
      }}
    />
  );
}
