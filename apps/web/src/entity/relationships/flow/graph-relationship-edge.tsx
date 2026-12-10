import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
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
  isWarning,
  isDerived,
  isActive,
  isHovered,
  isDimmed,
  baseStyle,
}: {
  isStem: boolean;
  isPath: boolean;
  isWarning: boolean;
  isDerived: boolean;
  isActive: boolean;
  isHovered: boolean;
  isDimmed: boolean;
  baseStyle?: CSSProperties;
}): CSSProperties {
  const stroke = isWarning
    ? "var(--destructive)"
    : isPath || isHovered || isActive
      ? "var(--primary)"
      : isStem
        ? "var(--border)"
        : "var(--muted-foreground)";

  const strokeWidth = isPath
    ? 2.75
    : isWarning
      ? isActive
        ? 2.5
        : 2
      : isHovered || isActive
        ? 2.25
        : isStem
          ? 1.5
          : 1.5;

  const opacity = isDimmed
    ? 0.14
    : isPath || isWarning || isActive || isHovered
      ? 1
      : isStem
        ? 0.7
        : 0.45;

  const strokeDasharray = isPath ? "6 4" : isDerived ? "5 4" : undefined;

  const animation = isPath ? "dashdraw 0.6s linear infinite" : undefined;

  return {
    ...baseStyle,
    stroke,
    strokeWidth,
    opacity,
    strokeDasharray,
    animation,
    transition:
      "opacity 150ms ease, stroke 150ms ease, stroke-width 150ms ease",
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
  const isWarning = Boolean(data?.isWarning);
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
    isWarning,
    isDerived,
    isActive,
    isHovered,
    isDimmed,
    baseStyle: style,
  });

  const labelText = data?.edge.label;
  const showLabel =
    !isStem &&
    Boolean(labelText) &&
    (Boolean(selected) ||
      isHovered ||
      isPath ||
      isWarning ||
      (showEdgeLabels && isActive));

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
        style={strokeStyle}
      />

      {showHoverFlow ? (
        <path
          d={edgePath}
          fill="none"
          stroke={isWarning ? "var(--destructive)" : "var(--primary)"}
          strokeOpacity={0.6}
          strokeWidth={2}
          strokeDasharray="5 5"
          style={{
            animation: "dashdraw 0.85s linear infinite",
            pointerEvents: "none",
          }}
        />
      ) : null}

      {showLabel && labelText ? (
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
              aria-pressed={Boolean(selected)}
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
                isWarning
                  ? "border-destructive/60 bg-destructive/12 text-destructive hover:bg-destructive/18"
                  : isPath || selected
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
              {isWarning ? (
                <WarningIcon className="size-3 shrink-0" aria-hidden />
              ) : null}
              <span className="truncate">{labelText}</span>
            </button>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

export const GRAPH_EDGE_TYPES = {
  relationship: GraphRelationshipEdge,
};
