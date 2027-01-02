import { countLabel } from "@cubby/schemas/values/pluralize";
import { type ComponentProps, useMemo } from "react";

import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import {
  RecordList,
  RecordRow,
  recordColumnsOf,
} from "~/ui/domain/record-list";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ChartSwatch } from "./chart-card";
import type { DependencyGraphCanvas as DependencyGraphCanvasComponent } from "./dependency-graph-canvas";
import {
  graphEdgeIdentity,
  type GraphData,
  type GraphFilters,
  type GraphNode,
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
}: {
  data: GraphData;
  filters: GraphFilters;
}) {
  const graph = useMemo(() => prepareGraph(data, filters), [data, filters]);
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
            className="inline-flex items-center gap-1.5 text-foreground"
          >
            <ChartSwatch
              color={
                kind === "project"
                  ? "var(--chart-4)"
                  : kind === "task"
                    ? "var(--chart-3)"
                    : kind === "recipe"
                      ? "var(--brand-domain-cook)"
                      : "var(--muted-foreground)"
              }
            />
            <span>{label}</span>
          </span>
        ))}
        {hasDashedNodeState && (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <ChartSwatch color="var(--muted-foreground)" mark="dashed-line" />
            <span>Completed or outside scope</span>
          </span>
        )}
        {(hasRedNodeState || hasCycleState) && (
          <span className="inline-flex items-center gap-1.5 text-destructive">
            <WarningIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {hasRedNodeState && hasCycleState
                ? "Overdue or dependency cycle"
                : hasCycleState
                  ? "Dependency cycle"
                  : "Overdue"}
            </span>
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
          focus={filters.focus}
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
                detail={
                  outgoing.length > 0 ? (
                    <ul className="text-xs/5 text-muted-foreground">
                      {outgoing.map((edge) => (
                        <li key={graphEdgeIdentity(edge)}>
                          {edge.kind === "hierarchy"
                            ? "Contains"
                            : (edge.label ?? "Blocks")}
                          :{" "}
                          {graph.nodes.find(
                            (target) => target.id === edge.target,
                          )?.name ?? edge.target}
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
