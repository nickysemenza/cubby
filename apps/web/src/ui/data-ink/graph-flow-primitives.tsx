import { getBezierPath, Handle, Position } from "@xyflow/react";
import type { ReactNode } from "react";

import { Button } from "~/ui/primitives/button";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * React Flow pieces shared by the record graph canvases: the dependency
 * graph, the entity graph map, and the entity-reference schema map. Layout
 * math lives in `graph-layout-geometry.ts`.
 */

export const HANDLE_POSITIONS: readonly Position[] = [
  Position.Top,
  Position.Right,
  Position.Bottom,
  Position.Left,
];

/** An order-independent key for the unordered node pair `{a, b}`. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * Each edge's slot among the edges joining the same node pair, in either
 * direction. `parallelIndex` is centered on zero so the bundle fans out
 * symmetrically around the straight path.
 */
export function parallelEdgeSlots(
  edges: ReadonlyArray<{ source: string; target: string }>,
): Array<{ parallelIndex: number; parallelCount: number }> {
  const buckets = new Map<string, number[]>();
  edges.forEach((edge, index) => {
    const key = pairKey(edge.source, edge.target);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(index);
    else buckets.set(key, [index]);
  });
  return edges.map((edge, index) => {
    const bucket = buckets.get(pairKey(edge.source, edge.target)) ?? [index];
    const parallelCount = bucket.length;
    return {
      parallelIndex: bucket.indexOf(index) - (parallelCount - 1) / 2,
      parallelCount,
    };
  });
}

interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The side handles facing each other between two cards: horizontal when the
 * centre offset, normalised by the card size, is wider than it is tall. A
 * missing rectangle counts as a centre at the origin.
 */
export function edgeHandlesBetween(
  source: RectLike | undefined,
  target: RectLike | undefined,
  cardWidth: number,
  cardHeight: number,
): { sourceHandle: string; targetHandle: string } {
  const dx =
    (target ? target.x + target.width / 2 : 0) -
    (source ? source.x + source.width / 2 : 0);
  const dy =
    (target ? target.y + target.height / 2 : 0) -
    (source ? source.y + source.height / 2 : 0);
  const horizontal = Math.abs(dx) / cardWidth > Math.abs(dy) / cardHeight;
  const sourceSide = horizontal
    ? dx >= 0
      ? Position.Right
      : Position.Left
    : dy >= 0
      ? Position.Bottom
      : Position.Top;
  const targetSide = horizontal
    ? dx >= 0
      ? Position.Left
      : Position.Right
    : dy >= 0
      ? Position.Top
      : Position.Bottom;
  return {
    sourceHandle: `source-${sourceSide}`,
    targetHandle: `target-${targetSide}`,
  };
}

/**
 * Bezier path for a single edge, or a quadratic curve fanned perpendicular to
 * the endpoint axis when several edges share the same node pair.
 */
export function parallelEdgeGeometry({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  parallelIndex,
  parallelCount,
  offsetPx,
}: {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  /** Offset slot centred on 0 (…, -1, 0, 1, …). */
  parallelIndex: number;
  parallelCount: number;
  /** Label offset between neighbouring parallel edges. */
  offsetPx: number;
}): { edgePath: string; labelX: number; labelY: number } {
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const len = Math.hypot(dx, dy);
  if (parallelCount <= 1 || len < 1) {
    const [edgePath, labelX, labelY] = getBezierPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
    });
    return { edgePath, labelX, labelY };
  }

  // Canonicalize the perpendicular normal direction by endpoint order so
  // opposite-direction parallel edges (A->B and B->A) always fan apart.
  const forward =
    sourceX < targetX || (sourceX === targetX && sourceY <= targetY);
  const cdx = forward ? dx : -dx;
  const cdy = forward ? dy : -dy;
  const nx = -cdy / len;
  const ny = cdx / len;

  const offset = parallelIndex * offsetPx;
  const midX = (sourceX + targetX) / 2;
  const midY = (sourceY + targetY) / 2;

  // For quadratic Bezier Q(cx, cy), B(0.5) = mid + 0.5 * (control - mid),
  // so placing control at mid + 2 * offset shifts the curve midpoint by `offset`.
  const cx = midX + nx * offset * 2;
  const cy = midY + ny * offset * 2;

  return {
    edgePath: `M ${sourceX} ${sourceY} Q ${cx} ${cy} ${targetX} ${targetY}`,
    labelX: midX + nx * offset,
    labelY: midY + ny * offset,
  };
}

/**
 * Invisible, non-connectable handles on all four sides so edges can attach to
 * whichever side `edgeHandlesBetween` picks.
 */
export function HiddenNodeHandles() {
  return (
    <>
      {HANDLE_POSITIONS.map((position) => (
        <Handle
          key={`target-${position}`}
          id={`target-${position}`}
          type="target"
          position={position}
          isConnectable={false}
          className="pointer-events-none! size-2! border-0! bg-transparent! opacity-0!"
        />
      ))}
      {HANDLE_POSITIONS.map((position) => (
        <Handle
          key={`source-${position}`}
          id={`source-${position}`}
          type="source"
          position={position}
          isConnectable={false}
          className="pointer-events-none! size-2! border-0! bg-transparent! opacity-0!"
        />
      ))}
    </>
  );
}

/**
 * An icon button in a graph canvas dock. `pressed` makes it a toggle: it
 * renders `aria-pressed` and the secondary fill while on.
 */
export function GraphDockButton({
  label,
  tooltip = label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  tooltip?: ReactNode;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <LazyTooltip content={tooltip}>
      <Button
        variant={pressed ? "secondary" : "ghost"}
        size="icon-sm"
        mobileSize="compact"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </Button>
    </LazyTooltip>
  );
}
