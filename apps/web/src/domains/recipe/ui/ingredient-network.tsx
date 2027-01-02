import type {
  IngredientEdge,
  IngredientNode,
} from "@cubby/schemas/ingredient-cooccurrence";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatCount } from "~/lib/number-format";
import { heatBucket } from "~/ui/data-ink/heat-scale";
import type { FlattenedMatrixRow } from "~/ui/data-ink/matrix/matrix-tree";
import {
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixSelection,
} from "~/ui/data-ink/matrix/relational-matrix";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Button } from "~/ui/primitives/button";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";

const ingredientNetworkRead = recipe.getIngredientCooccurrence.queryOptions({
  minEdgeWeight: 2,
});

export default function IngredientNetwork() {
  return (
    <QuerySection
      title="ingredient connections"
      fallback={
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-[400px] w-full" />
          <Skeleton className="h-3 w-48" />
        </div>
      }
    >
      <IngredientNetworkRead />
    </QuerySection>
  );
}

function IngredientNetworkRead() {
  const { data, error, refetch } = useSuspenseQuery(ingredientNetworkRead);

  const view = useMemo(
    () => buildIngredientNetworkView(data.nodes, data.edges),
    [data],
  );
  return (
    <Visualization
      state={visualizationState({
        data,
        isLoading: false,
        error,
        empty: view.sortedEdges.length === 0,
        onRetry: () => void refetch(),
      })}
      message="No ingredient relationships to display"
      subMessage="Add more recipes with shared ingredients to see connections"
      height={400}
    >
      <NetworkGraph view={view} />
    </Visualization>
  );
}

export function buildIngredientNetworkView(
  nodes: readonly IngredientNode[],
  edges: readonly IngredientEdge[],
) {
  const cleanNodes = nodes.filter((node) => !isNoiseIngredientName(node.name));
  const cleanIds = new Set(cleanNodes.map((node) => node.id));
  const sortedEdges = edges
    .filter((edge) => cleanIds.has(edge.source) && cleanIds.has(edge.target))
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target),
    );
  const connectedIds = new Set(
    sortedEdges.flatMap((edge) => [edge.source, edge.target]),
  );
  const connectedNodes = cleanNodes.filter((node) => connectedIds.has(node.id));
  const matrixNodes = connectedNodes
    .toSorted(
      (a, b) => b.recipeCount - a.recipeCount || a.name.localeCompare(b.name),
    )
    .slice(0, MATRIX_TOP_N);
  return {
    sortedEdges,
    connectedNodes,
    matrixNodes,
    nodeNameById: new Map(connectedNodes.map((node) => [node.id, node.name])),
    edgeByPair: new Map(
      sortedEdges.map((edge) => [pairKey(edge.source, edge.target), edge]),
    ),
    maxWeight: sortedEdges[0]?.weight ?? 1,
    filteredNoiseCount: nodes.length - cleanNodes.length,
  };
}

const NOISE_INGREDIENT_TOKENS = new Set([
  "addition",
  "additions",
  "optional",
  "garnish",
  "taste",
  "serving",
  "topping",
  "variation",
  "notes",
]);

function isNoiseIngredientName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!/\p{L}/u.test(normalized)) return true;
  return NOISE_INGREDIENT_TOKENS.has(normalized);
}

const MATRIX_TOP_N = 18;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function NetworkGraph({
  view,
}: {
  view: ReturnType<typeof buildIngredientNetworkView>;
}) {
  const [selection, setSelection] = useState<RelationalMatrixSelection | null>(
    null,
  );
  const {
    sortedEdges,
    connectedNodes,
    nodeNameById,
    matrixNodes,
    edgeByPair,
    maxWeight,
    filteredNoiseCount,
  } = view;

  const matrixRows: FlattenedMatrixRow<IngredientNode>[] = useMemo(
    () =>
      matrixNodes.map((node) => ({
        id: node.id,
        data: node,
        depth: 0,
        hasChildren: false,
        expanded: false,
        isGroup: false,
        matched: true,
        childCount: 0,
      })),
    [matrixNodes],
  );

  const matrixColumns: RelationalMatrixColumn<IngredientNode>[] = useMemo(
    () =>
      matrixNodes.map((node) => ({
        key: node.id,
        data: node,
        label: node.name,
        title: `${node.name} (${countLabel(node.recipeCount, "recipe")})`,
        exportLabel: node.name,
      })),
    [matrixNodes],
  );

  const selectedEdge =
    selection?.rowId &&
    selection.columnKey &&
    selection.rowId !== selection.columnKey
      ? (edgeByPair.get(pairKey(selection.rowId, selection.columnKey)) ?? null)
      : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>
          Top {formatCount(matrixNodes.length)} connected ingredients by recipe
          count. Click a cell to inspect shared recipes.
          {filteredNoiseCount > 0
            ? ` (${formatCount(filteredNoiseCount)} parser-noise ${filteredNoiseCount === 1 ? "token" : "tokens"} hidden.)`
            : ""}
        </span>
      </div>
      <RelationalMatrix<IngredientNode, IngredientNode>
        cornerLabel={
          <span className="text-2xs text-muted-foreground">Ingredient</span>
        }
        rows={matrixRows}
        columns={matrixColumns}
        rowIndent={false}
        columnHeaderLayout="angled"
        valueModeLabel="#"
        selection={selection}
        onSelect={setSelection}
        onClearSelection={() => setSelection(null)}
        getRowExportLabel={(row) => row.data.name}
        renderRowHeader={(row) => (
          <EntityRefLink
            entity="ingredient"
            id={row.data.id}
            name={row.data.name}
            qualifier={`(${formatCount(row.data.recipeCount)})`}
          />
        )}
        renderColumnHeader={(column) => column.data.name}
        getCell={(row, column) => {
          if (row.id === column.key) {
            return {
              content: "—",
              tone: "muted",
              exportText: "",
              ariaLabel: `${row.data.name} (self)`,
            };
          }
          const edge = edgeByPair.get(pairKey(row.id, column.key));
          if (!edge) return null;
          return {
            content: formatCount(edge.weight),
            numericValue: edge.weight,
            exportText: String(edge.weight),
            heatBucket: heatBucket(edge.weight, maxWeight),
            title: `${row.data.name} + ${column.data.name}: ${countLabel(edge.weight, "shared recipe")}`,
            ariaLabel: `${row.data.name} and ${column.data.name}, ${countLabel(edge.weight, "shared recipe")}`,
          };
        }}
        emptyMessage="No ingredient co-occurrences to display."
      />
      {selectedEdge ? (
        <Panel tone="muted" flush className="p-3 text-xs">
          <Row justify="between" align="center" gap="sm" wrap>
            <span className="font-medium text-foreground-strong">
              {nodeNameById.get(selectedEdge.source)} +{" "}
              {nodeNameById.get(selectedEdge.target)} ·{" "}
              {countLabel(selectedEdge.weight, "shared recipe")}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setSelection(null)}
            >
              Clear
            </Button>
          </Row>
          <ul className="mt-2 flex flex-wrap gap-2">
            {selectedEdge.recipes.map((item) => (
              <li key={item.id}>
                <EntityRefLink entity="recipe" id={item.id} name={item.name} />
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <Disclosure
        summary="Ingredients and shared recipes"
        className="border-t border-border p-2"
      >
        <IngredientPairs
          nodes={connectedNodes}
          sortedEdges={sortedEdges}
          nodeNameById={nodeNameById}
        />
      </Disclosure>
    </div>
  );
}

// Defer creating recipe links for the full network until the disclosure opens.
function IngredientPairs({
  nodes,
  sortedEdges,
  nodeNameById,
}: {
  nodes: readonly IngredientNode[];
  sortedEdges: readonly IngredientEdge[];
  nodeNameById: ReadonlyMap<IngredientNode["id"], string>;
}) {
  return (
    <>
      <nav
        aria-label="Connected ingredients"
        className="flex flex-wrap gap-2 py-2 text-xs"
      >
        {nodes.map((node) => (
          <EntityRefLink
            key={node.id}
            entity="ingredient"
            id={node.id}
            name={node.name}
            qualifier={`(${formatCount(node.recipeCount)})`}
          />
        ))}
      </nav>
      <ul className="max-h-64 space-y-2 overflow-auto">
        {sortedEdges.map((edge) => (
          <li key={`${edge.source}-${edge.target}`}>
            <span className="font-medium">
              {nodeNameById.get(edge.source)} + {nodeNameById.get(edge.target)}
            </span>
            {": "}
            {countLabel(edge.weight, "recipe")}
            <ul className="pl-3">
              {edge.recipes.map((recipe) => (
                <li key={recipe.id}>
                  <EntityRefLink
                    entity="recipe"
                    id={recipe.id}
                    name={recipe.name}
                  />
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </>
  );
}
