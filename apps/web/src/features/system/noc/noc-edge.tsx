import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  type ReactFlowState,
  useStore,
} from "@xyflow/react";
import { cn } from "cn";
import { memo } from "react";

import { computeFlowEdgeGeometry } from "~/entity/relationships/flow/flow-studio-shell";
import { formatCount } from "~/lib/number-format";

import { edgeStrokeWidth, funnelShares, type NocDrawnEdge } from "./noc-model";
import type { NocEmphasis } from "./noc-node";

export type NocFlowEdge = Edge<
  {
    edge: NocDrawnEdge;
    emphasis: NocEmphasis;
    onInspect: (id: string) => void;
  },
  "nocFunnel"
>;

const EMPHASIS_OPACITY = {
  full: 1,
  dim: 0.4,
  faint: 0.2,
} as const satisfies Record<NocEmphasis, number>;

/**
 * Flow pills show from 0.48 zoom, below the shared 0.72, so the counts and
 * funnel splits read at the NOC's initial fitView. Subscribes to the threshold
 * only, not every zoom frame.
 */
const selectShowPills = (state: ReactFlowState) => state.transform[2] >= 0.48;

/** `64 · 69% kept · 28% drop`, or the volume and label without a funnel. */
export function funnelPillText(edge: NocDrawnEdge): string {
  const volume = formatCount(edge.volume);
  if (!edge.funnel) return `${volume} · ${edge.label}`;
  const shares = funnelShares(edge.funnel);
  return `${volume} · ${shares.kept}% kept · ${shares.drop}% drop`;
}

/**
 * The pill's painted text: the volume and kept share only, so it fits the
 * gap between stage columns instead of covering their cards. The split bar
 * under it and its accessible name carry the drop share.
 */
function funnelPillShortText(edge: NocDrawnEdge): string {
  const volume = formatCount(edge.volume);
  if (!edge.funnel) return `${volume} · ${edge.label}`;
  return `${volume} · ${funnelShares(edge.funnel).kept}% kept`;
}

const NocFunnelEdge = memo(function NocFunnelEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  selected,
}: EdgeProps<NocFlowEdge>) {
  const showLabels = useStore(selectShowPills);
  if (!data) return null;
  const { edge, emphasis, onInspect } = data;
  const { edgePath, labelX, labelY } = computeFlowEdgeGeometry({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    parallelIndex: 0,
    parallelCount: 1,
  });
  const width = edgeStrokeWidth(edge.volume);
  const opacity = EMPHASIS_OPACITY[emphasis];
  const shares = edge.funnel ? funnelShares(edge.funnel) : null;
  const text = funnelPillText(edge);
  const shortText = funnelPillShortText(edge);
  const showPill = showLabels || Boolean(selected);

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        interactionWidth={Math.max(16, width + 10)}
        style={{
          stroke: selected
            ? "var(--primary)"
            : shares && shares.failed > 0
              ? "color-mix(in oklab, var(--destructive) 55%, var(--muted-foreground))"
              : "var(--xy-edge-stroke-default)",
          strokeWidth: width,
          opacity,
          transition: "opacity 150ms ease",
        }}
      />
      {edge.active ? (
        <path
          d={edgePath}
          fill="none"
          stroke="var(--brand-work-running)"
          strokeWidth={Math.max(1.25, width / 2.5)}
          opacity={opacity}
          data-noc-active-edge={id}
          className="graph-edge-animated pointer-events-none"
        />
      ) : null}
      {showPill ? (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-auto absolute"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              opacity,
            }}
          >
            <button
              type="button"
              aria-pressed={Boolean(selected)}
              aria-label={`Inspect flow ${text}`}
              title={text}
              onClick={(event) => {
                event.stopPropagation();
                onInspect(id);
              }}
              className={cn(
                "flex max-w-28 cursor-pointer flex-col items-stretch gap-0.5 rounded-[4px] border bg-card px-1.5 py-0.5 font-mono text-xs leading-4 tabular-nums",
                selected
                  ? "border-primary text-primary"
                  : "border-border text-foreground hover:border-primary/60",
              )}
            >
              <span className="truncate">{shortText}</span>
              {shares ? (
                <span aria-hidden className="flex h-px w-full overflow-hidden">
                  <span
                    className="bg-progress-done"
                    style={{ width: `${shares.kept}%` }}
                  />
                  <span
                    className="bg-queued"
                    style={{ width: `${shares.drop}%` }}
                  />
                  <span
                    className="bg-destructive"
                    style={{ width: `${shares.failed}%` }}
                  />
                </span>
              ) : null}
            </button>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

export const NOC_EDGE_TYPES = {
  nocFunnel: NocFunnelEdge,
};
