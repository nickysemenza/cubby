import { countLabel } from "@cubby/schemas/values/pluralize";
import { type ComponentProps, useMemo } from "react";

import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import {
  RecordList,
  RecordRow,
  recordColumnsOf,
} from "~/ui/domain/record-list";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { DependencyGraphCanvas as DependencyGraphCanvasComponent } from "./dependency-graph-canvas";
import {
  graphEdgeIdentity,
  neighborhoodGraph,
  type GraphData,
  type GraphFilters,
  type GraphNode,
  type GraphEdge,
  prepareGraph,
} from "./dependency-graph-model";

import "./dependency-graph.css";

/**
 * Metadata strings are unlabelled per graph source, so they share one Details
 * column; graph-derived flags share State.
 */
function graphNodeFacts(node: GraphNode, inCycle: boolean): Fact[] {
  const state = [
    node.completed ? "Completed" : null,
    node.overdue ? "Overdue" : null,
    node.external ? "Outside scope" : null,
    inCycle ? "Cycle" : null,
  ].filter((part) => part !== null);
  return [
    ...(node.metadata?.length
      ? [{ id: "details", label: "Details", value: node.metadata.join(" · ") }]
      : []),
    ...(state.length
      ? [{ id: "state", label: "State", value: state.join(" · ") }]
      : []),
  ];
}

/** An unlabelled kind reads as itself: `shopping_list` → "Shopping list". */
function kindFallbackLabel(kind: string) {
  const words = kind
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const LayoutLoading = () => <output>Loading graph…</output>;

// React Flow runs in the browser; keep it out of Worker SSR bundles.
const DependencyGraphCanvas = browserOnlyLazy<
  ComponentProps<typeof DependencyGraphCanvasComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("./dependency-graph-canvas").then((module) => ({
          default: module.DependencyGraphCanvas,
        })),
  LayoutLoading,
);

export function DependencyGraphViewer({
  data,
  filters,
  onSelectNode,
  neighborhoodRoot,
  onSelectEdge,
  selectedEdgeId,
}: {
  data: GraphData;
  filters: GraphFilters;
  neighborhoodRoot?: string;
  /** Graph interactions can inspect or expand a record without navigating away. */
  onSelectNode?: (node: GraphNode) => void;
  onSelectEdge?: (edge: GraphEdge | undefined) => void;
  selectedEdgeId?: string;
}) {
  const graph = useMemo(() => {
    const prepared = prepareGraph(data, filters);
    return neighborhoodRoot
      ? neighborhoodGraph(prepared, neighborhoodRoot)
      : prepared;
  }, [data, filters, neighborhoodRoot]);
  const kinds = useMemo(
    () => [
      ...new Map(
        graph.nodes
          .filter((node): node is GraphNode & { kind: string } =>
            Boolean(node.kind),
          )
          .map((node) => [
            node.kind,
            node.kindLabel ?? kindFallbackLabel(node.kind),
          ]),
      ).entries(),
    ],
    [graph.nodes],
  );
  const rows = useMemo(
    () =>
      graph.nodes.map((node) => ({
        node,
        facts: graphNodeFacts(node, graph.cycleIds.includes(node.id)),
      })),
    [graph],
  );
  const hasDashedNodeState = graph.nodes.some(
    (node) => node.completed || node.external,
  );
  const hasRedNodeState = graph.nodes.some((node) => node.overdue);
  const hasCycleState = graph.cycleIds.length > 0;
  return (
    <Stack gap="md">
      <p className="text-sm text-muted-foreground">
        {countLabel(graph.nodes.length, "record", { formatted: true })} ·{" "}
        {formatCount(graph.hiddenNodeCount)} hidden by filters ·{" "}
        {countLabel(graph.removedEdgeCount, "redundant edge", {
          formatted: true,
        })}{" "}
        hidden
      </p>
      <Row wrap gap="md" className="text-sm" aria-label="Graph legend">
        {kinds.map(([kind, label]) => (
          <span
            key={kind}
            className={
              kind === "project"
                ? "text-chart-4"
                : kind === "task"
                  ? "text-chart-3"
                  : kind === "recipe"
                    ? "text-domain-cook"
                    : "text-muted-foreground"
            }
          >
            ● {label}
          </span>
        ))}
        {hasDashedNodeState && (
          <span className="text-muted-foreground">
            Dashed border: completed or outside scope
          </span>
        )}
        {(hasRedNodeState || hasCycleState) && (
          <span className="text-destructive">
            {hasRedNodeState && hasCycleState
              ? "Red border: overdue or cycle"
              : hasCycleState
                ? "Red border: cycle"
                : "Red border: overdue"}
          </span>
        )}
      </Row>
      {graph.cycleIds.length > 0 && (
        <output className="text-sm text-destructive">
          Dependency cycle detected. Cycle records are marked in the graph and
          list.
        </output>
      )}
      {graph.nodes.length === 0 ? (
        <p>No records match these graph filters.</p>
      ) : (
        <DependencyGraphCanvas
          graph={graph}
          grouped={filters.grouped}
          groupByLocation={filters.groupByLocation}
          selectedEdgeId={selectedEdgeId}
          onSelectEdge={
            onSelectEdge == null
              ? undefined
              : (id) =>
                  onSelectEdge(
                    id == null
                      ? undefined
                      : graph.edges.find(
                          (edge) => graphEdgeIdentity(edge) === id,
                        ),
                  )
          }
          focus={neighborhoodRoot ?? filters.focus}
          onSelectNode={
            onSelectNode == null
              ? undefined
              : (id) => {
                  const node = graph.nodes.find(
                    (candidate) => candidate.id === id,
                  );
                  if (node) onSelectNode(node);
                }
          }
        />
      )}
      <Disclosure
        summary="Record and relationship list"
        meta={graph.nodes.length}
      >
        <RecordList
          aria-label="Records and relationships"
          columns={recordColumnsOf(rows)}
        >
          {rows.map(({ node, facts }) => {
            const outgoing = graph.edges.filter(
              (edge) => edge.source === node.id,
            );
            return (
              <RecordRow
                key={node.id}
                primary={
                  node.href == null ? (
                    <span className="font-medium">{node.name}</span>
                  ) : (
                    <a className="text-primary underline" href={node.href}>
                      {node.name}
                    </a>
                  )
                }
                secondary={
                  <span className="font-mono text-2xs">{node.id}</span>
                }
                facts={facts}
                actions={
                  onSelectNode && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onSelectNode(node)}
                    >
                      Explore {node.name}
                    </Button>
                  )
                }
                detail={
                  outgoing.length > 0 ? (
                    <ul className="text-xs/5 text-muted-foreground">
                      {outgoing.map((edge) => (
                        <li
                          key={`${edge.kind}-${edge.id ?? edge.relationshipKey ?? edge.key ?? edge.label ?? ""}-${edge.target}`}
                        >
                          {edge.kind === "hierarchy"
                            ? "Contains"
                            : (edge.label ?? "Blocks")}
                          :{" "}
                          {graph.nodes.find(
                            (target) => target.id === edge.target,
                          )?.name ?? edge.target}
                          {onSelectEdge && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => onSelectEdge(edge)}
                            >
                              Inspect connection
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : null
                }
              />
            );
          })}
        </RecordList>
      </Disclosure>
    </Stack>
  );
}
