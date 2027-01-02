import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
} from "@xyflow/react";
import { cn } from "cn";
import { type CSSProperties, memo } from "react";

import { parallelEdgeGeometry } from "~/ui/data-ink/graph-flow-primitives";

import { useFlowShowEdgeLabels } from "./flow-studio-shell";
import {
  useGraphCanvasActions,
  useGraphCanvasInteraction,
} from "./graph-flow-context";
import type { GraphEdgeViewModel } from "./graph-flow-types";

const PARALLEL_OFFSET_PX = 28;

type FlowEdgeData<T> = { [K in keyof T]: T[K] };

export type GraphFlowEdge = Edge<
  FlowEdgeData<GraphEdgeViewModel>,
  "relationship"
>;

function resolveStrokeStyle({
  isStem,
  isPath,
  isDerived,
  isActive,
  isDimmed,
  baseStyle,
}: {
  isStem: boolean;
  isPath: boolean;
  isDerived: boolean;
  isActive: boolean;
  isDimmed: boolean;
  baseStyle?: CSSProperties;
}): CSSProperties {
  const stroke = isActive
    ? "var(--primary)"
    : isStem
      ? "var(--border)"
      : "var(--muted-foreground)";
  const strokeWidth = isPath ? 2.75 : isActive ? 2.25 : 1.5;
  const opacity = isDimmed ? 0.14 : isActive ? 1 : isStem ? 0.7 : 0.45;

  const strokeDasharray = isPath ? "6 4" : isDerived ? "5 4" : undefined;

  return {
    ...baseStyle,
    stroke,
    strokeWidth,
    opacity,
    strokeDasharray,
    transition:
      "opacity var(--brand-motion-fast) var(--brand-ease-cozy), stroke var(--brand-motion-fast) var(--brand-ease-cozy)",
  };
}

const GraphRelationshipEdge = memo(function GraphRelationshipEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  selected,
  style,
  markerEnd,
  markerStart,
}: EdgeProps<GraphFlowEdge>) {
  const actions = useGraphCanvasActions();
  const interaction = useGraphCanvasInteraction();
  const showEdgeLabels = useFlowShowEdgeLabels();

  const isStem = Boolean(data?.isStem);
  const isDerived = Boolean(data?.isDerived);
  const pathStep = data?.pathStep;
  const isPath = pathStep !== undefined;

  const isHovered =
    interaction.hoveredEdgeId === id ||
    interaction.hoveredNodeId === source ||
    interaction.hoveredNodeId === target;
  const isHighlighted = interaction.highlightedEdgeIds.has(id);
  const isActive = Boolean(selected || isHovered || isHighlighted || isPath);
  const isDimmed = interaction.dimOthers && !isActive;

  const { edgePath, labelX, labelY } = parallelEdgeGeometry({
    offsetPx: PARALLEL_OFFSET_PX,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    parallelIndex: data?.parallelIndex ?? 0,
    parallelCount: data?.parallelCount ?? 1,
  });

  const strokeStyle = resolveStrokeStyle({
    isStem,
    isPath,
    isDerived,
    isActive,
    isDimmed,
    baseStyle: style,
  });

  const labelText = data?.label;
  const showLabel =
    !isStem &&
    Boolean(labelText) &&
    (Boolean(selected) || isHovered || isPath || (showEdgeLabels && isActive));

  const showHoverFlow = !isStem && !isPath && (isHovered || Boolean(selected));

  return (
    <>
      {isPath ? (
        <path
          d={edgePath}
          fill="none"
          stroke="var(--primary)"
          strokeOpacity={0.22}
          strokeWidth={6}
          className="pointer-events-none"
        />
      ) : null}

      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        markerStart={markerStart}
        interactionWidth={20}
        className={isPath ? "graph-edge-animated" : undefined}
        style={strokeStyle}
      />

      {showHoverFlow ? (
        <path
          d={edgePath}
          fill="none"
          stroke="var(--primary)"
          strokeOpacity={0.55}
          strokeWidth={2}
          strokeDasharray="5 5"
          className="pointer-events-none"
        />
      ) : null}

      {showLabel && labelText ? (
        <GraphRelationshipEdgeLabel
          id={id}
          labelText={labelText}
          labelX={labelX}
          labelY={labelY}
          pathStep={pathStep}
          isDerived={isDerived}
          isPath={isPath}
          isHovered={isHovered}
          isDimmed={isDimmed}
          selected={Boolean(selected)}
          actions={actions}
        />
      ) : null}
    </>
  );
});

function GraphRelationshipEdgeLabel({
  id,
  labelText,
  labelX,
  labelY,
  pathStep,
  isDerived,
  isPath,
  isHovered,
  isDimmed,
  selected,
  actions,
}: {
  id: string;
  labelText: string;
  labelX: number;
  labelY: number;
  pathStep: number | undefined;
  isDerived: boolean;
  isPath: boolean;
  isHovered: boolean;
  isDimmed: boolean;
  selected: boolean;
  actions: ReturnType<typeof useGraphCanvasActions>;
}) {
  return (
    <EdgeLabelRenderer>
      <div
        className="nodrag nopan pointer-events-auto absolute"
        style={{
          transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
          opacity: isDimmed ? 0.14 : 1,
        }}
      >
        <button
          type="button"
          aria-pressed={selected}
          aria-label={`Inspect ${labelText} relationship`}
          onMouseEnter={() => actions.onHoverEdge(id)}
          onMouseLeave={() => actions.onHoverEdge(undefined)}
          onClick={(event) => {
            event.stopPropagation();
            actions.onSelectEdge(id);
          }}
          className={cn(
            "inline-flex max-w-44 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium shadow-xs transition-colors",
            isDerived && "border-dashed",
            isPath || selected
              ? "border-primary bg-primary text-primary-foreground shadow-sm"
              : isHovered
                ? "border-primary/60 bg-card text-primary shadow-sm"
                : "border-border bg-card/95 text-foreground hover:border-primary/50 hover:text-primary",
          )}
        >
          {pathStep !== undefined ? (
            <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary-foreground/20 text-2xs font-bold tabular-nums">
              {pathStep}
            </span>
          ) : null}
          <span className="truncate">{labelText}</span>
        </button>
      </div>
    </EdgeLabelRenderer>
  );
}

export const GRAPH_EDGE_TYPES = {
  relationship: GraphRelationshipEdge,
};
