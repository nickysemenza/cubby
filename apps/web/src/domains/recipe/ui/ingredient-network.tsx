import type {
  IngredientEdge,
  IngredientNode,
} from "@cubby/schemas/ingredient-cooccurrence";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { NetworkChart } from "~/ui/data-ink/network-chart";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";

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

function NetworkGraph({
  nodes,
  edges,
}: {
  nodes: IngredientNode[];
  edges: IngredientEdge[];
}) {
  const { data, summary, sortedEdges, nodeNameById } = useMemo(
    () => buildIngredientNetworkView(nodes, edges),
    [nodes, edges],
  );
  return (
    <div>
      <NetworkChart data={data} summary={summary} />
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
