import { sumBy } from "es-toolkit";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatMakes, gramText } from "~/entity/presentation/recipe-utils";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrencyRange } from "~/lib/number-format";
import { EMPTY_MARK, totalCell } from "~/ui/data-ink/matrix-chrome";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
} from "~/ui/data-ink/matrix/relational-matrix";
import { PhoneRows, type PhoneRow } from "~/ui/domain/phone-rows";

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

const matrixWeightText = (grams: number, known: boolean, partial: boolean) =>
  known ? `${gramText(grams)}${partial ? " (partial)" : ""}` : EMPTY_MARK;

export function IngredientComponentGrid({
  tree,
  showCost = false,
  phoneRows = false,
}: {
  tree: RecipeTreeNode;
  showCost?: boolean;
  /** On a phone, list each ingredient's total with its parts beneath. */
  phoneRows?: boolean;
}) {
  const isMobile = useIsMobile();
  const [phoneTable, setPhoneTable] = useState(false);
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
    const cost = showCost ? fullBatchCostByComponent(tree) : null;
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
      costByComponent: cost?.byComponent,
      costTotal: cost?.total,
      costTotalUpper: cost?.totalUpper,
    };
  }, [showCost, tree]);

  const totalWeightText = matrixWeightText(
    grandTotal,
    columnTotals.size > 0,
    rows.some((row) => row.estimated),
  );

  if (phoneRows && isMobile && !phoneTable)
    return (
      <PhoneRows
        label="Ingredients by component"
        rows={[
          ...rows.map((row): PhoneRow => ({
            kind: "row",
            id: row.ingredientShortcode,
            title: (
              <EntityRefLink
                entity="ingredient"
                id={row.ingredientShortcode}
                name={row.name}
              />
            ),
            trailing: matrixWeightText(
              row.total,
              row.byComponent.size > 0,
              row.estimated,
            ),
            detail: columns.flatMap(({ key, exportLabel }) => {
              const grams = row.byComponent.get(key);
              return grams === undefined
                ? []
                : [{ id: key, node: `${gramText(grams)} ${exportLabel}` }];
            }),
          })),
          {
            kind: "row",
            id: "total",
            title: "Total",
            trailing: totalWeightText,
            detail:
              showCost && costTotal != null
                ? [
                    {
                      id: "cost",
                      node: formatCurrencyRange(
                        costTotal,
                        costTotalUpper ?? undefined,
                      ),
                    },
                  ]
                : [],
          },
        ]}
        onShowTable={() => setPhoneTable(true)}
      />
    );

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
      pinnedCell: () => <span className="text-primary">{totalWeightText}</span>,
    },
  ];
  if (showCost) {
    footer.push({
      key: "cost",
      label: "Cost",
      emphasis: "plain",
      cell: (recipeId) => {
        const cost = costByComponent?.get(recipeId);
        return cost
          ? formatCurrencyRange(cost.price, cost.priceUpper)
          : EMPTY_MARK;
      },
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
        id: row.ingredientShortcode,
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
            matrixWeightText(
              row.total,
              row.byComponent.size > 0,
              row.estimated,
            ),
          cell: ({ data: row }) =>
            matrixWeightText(
              row.total,
              row.byComponent.size > 0,
              row.estimated,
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
