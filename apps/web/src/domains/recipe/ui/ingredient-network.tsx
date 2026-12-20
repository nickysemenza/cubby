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

  return (
    <Visualization
      state={visualizationState({
        data,
        isLoading: false,
        error,
        empty: !data.nodes.length || !data.edges.length,
        onRetry: () => void refetch(),
      })}
      message="No ingredient relationships to display"
      subMessage="Add more recipes with shared ingredients to see connections"
      height={400}
    >
      <NetworkGraph nodes={data.nodes} edges={data.edges} />
    </Visualization>
  );
}

export const MAX_CANVAS_EDGES = 120;

export function buildIngredientNetworkView(
  nodes: readonly IngredientNode[],
  edges: readonly IngredientEdge[],
  maxCanvasEdges = MAX_CANVAS_EDGES,
) {
  const nodeNameById = new Map(nodes.map((node) => [node.id, node.name]));
  const sortedEdges = [...edges].sort(
    (a, b) =>
      b.weight - a.weight ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );
  const capped = sortedEdges.length > maxCanvasEdges;
  const canvasEdges = capped
    ? sortedEdges.slice(0, maxCanvasEdges)
    : sortedEdges;
  const connectedIds = capped
    ? new Set(canvasEdges.flatMap((edge) => [edge.source, edge.target]))
    : null;
  const canvasNodes = connectedIds
    ? nodes.filter((node) => connectedIds.has(node.id))
    : nodes;

  const data = {
    nodes: canvasNodes.map((node) => ({
      id: node.id,
      label: node.name,
      color: "var(--chart-3)",
      size: 12 + Math.min(32, Math.sqrt(node.recipeCount) * 4),
    })),
    links: canvasEdges.map((edge) => ({
      source: edge.source,
      target: edge.target,
      weight: edge.weight,
    })),
  };

  const summary = capped
    ? `Showing the ${canvasEdges.length} strongest connections across ${canvasNodes.length} ingredients. All ${sortedEdges.length} pairs are listed below. Node size shows recipe count. Thicker lines mean more shared recipes.`
    : `${canvasNodes.length} ingredients, ${canvasEdges.length} co-occurrence connections. Node size shows recipe count. Thicker lines mean more shared recipes.`;

  return { data, summary, sortedEdges, nodeNameById, capped };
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
  if (normalized.length < 2) return true;
  if (!/[a-z]/i.test(normalized)) return true;
  return NOISE_INGREDIENT_TOKENS.has(normalized);
}

const MATRIX_TOP_N = 18;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function NetworkGraph({
  nodes,
  edges,
}: {
  nodes: IngredientNode[];
  edges: IngredientEdge[];
}) {
  const [selection, setSelection] = useState<RelationalMatrixSelection | null>(
    null,
  );
  const {
    sortedEdges,
    nodeNameById,
    matrixNodes,
    edgeByPair,
    maxWeight,
    filteredNoiseCount,
  } = useMemo(() => {
    const cleanNodes = nodes.filter(
      (node) => !isNoiseIngredientName(node.name),
    );
    const cleanIds = new Set(cleanNodes.map((node) => node.id));
    const cleanEdges = edges.filter(
      (edge) => cleanIds.has(edge.source) && cleanIds.has(edge.target),
    );
    const view = buildIngredientNetworkView(cleanNodes, cleanEdges);
    const rankedNodes = [...cleanNodes]
      .toSorted(
        (a, b) => b.recipeCount - a.recipeCount || a.name.localeCompare(b.name),
      )
      .slice(0, MATRIX_TOP_N);
    const byPair = new Map<string, IngredientEdge>();
    let highest = 1;
    for (const edge of view.sortedEdges) {
      byPair.set(pairKey(edge.source, edge.target), edge);
      if (edge.weight > highest) highest = edge.weight;
    }
    return {
      sortedEdges: view.sortedEdges,
      nodeNameById: view.nodeNameById,
      matrixNodes: rankedNodes,
      edgeByPair: byPair,
      maxWeight: highest,
      filteredNoiseCount: nodes.length - cleanNodes.length,
    };
  }, [nodes, edges]);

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
          Top {formatCount(matrixNodes.length)} co-occurring ingredients by
          shared recipe count. Click a cell to inspect shared recipes.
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
          nodes={nodes}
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
            qualifier={`(${node.recipeCount})`}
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
