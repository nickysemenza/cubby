import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CirclesThreeIcon } from "@phosphor-icons/react/dist/csr/CirclesThree";
import { CursorIcon } from "@phosphor-icons/react/dist/csr/Cursor";
import { FlowArrowIcon } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { HandIcon } from "@phosphor-icons/react/dist/csr/Hand";
import { LockIcon } from "@phosphor-icons/react/dist/csr/Lock";
import { LockOpenIcon } from "@phosphor-icons/react/dist/csr/LockOpen";
import { MapTrifoldIcon } from "@phosphor-icons/react/dist/csr/MapTrifold";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getBezierPath,
  Handle,
  MarkerType,
  MiniMap,
  type Node,
  type NodeChange,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  type ReactFlowInstance,
  type ReactFlowState,
  SelectionMode,
  useStore,
} from "@xyflow/react";
import { cn } from "cn";
import {
  createContext,
  type CSSProperties,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useColorScheme } from "~/lib/hooks/use-appearance";
import { Image } from "~/ui/domain/image";
import { Button } from "~/ui/primitives/button";
import { Separator } from "~/ui/primitives/separator";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import {
  buildGroupAssignments,
  CARD_HEIGHT,
  CARD_WIDTH,
  GROUP_PADDING,
  kindAccent,
  type LayoutMode,
  type LayoutRect,
  placeDependencyGraph,
} from "./dependency-graph-layout";
import {
  type GraphEdge,
  graphEdgeIdentity,
  type GraphNode,
  type PreparedGraph,
} from "./dependency-graph-model";
import { frameAroundMembers } from "./graph-layout-geometry";

import "@xyflow/react/dist/style.css";
import "./dependency-graph.css";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;
/**
 * The automatic first view never opens below this: a large graph fitted to
 * 15% is unreadable, so it opens legible around the centre and "Fit all" or
 * zoom out reaches the rest.
 */
const INITIAL_FIT_MIN_ZOOM = 0.4;
const COLLAPSED_GROUP_HEIGHT = 48;
const PARALLEL_OFFSET_PX = 26;

const HANDLE_POSITIONS: readonly Position[] = [
  Position.Top,
  Position.Right,
  Position.Bottom,
  Position.Left,
];

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_OVERRIDES: Record<string, { x: number; y: number }> = {};

type ZoomTier = "macro" | "standard" | "detail";
type ToolMode = "select" | "pan";

interface DependencyRecordNodeData extends Record<string, unknown> {
  node: GraphNode;
  inCycle: boolean;
  isFocus: boolean;
  accent: string;
}

interface DependencyGroupNodeData extends Record<string, unknown> {
  groupId: string;
  label: string;
  accent: string;
  memberCount: number;
  collapsed: boolean;
}

interface DependencyEdgeData extends Record<string, unknown> {
  edge: GraphEdge;
  isCycle: boolean;
  parallelIndex: number;
  parallelCount: number;
}

type DependencyRecordFlowNode = Node<DependencyRecordNodeData, "record">;
type DependencyGroupFlowNode = Node<DependencyGroupNodeData, "group">;
type DependencyFlowNode = DependencyRecordFlowNode | DependencyGroupFlowNode;
type DependencyFlowEdge = Edge<DependencyEdgeData, "dependency">;

interface DependencyCanvasContextValue {
  hoveredNodeId?: string;
  hoveredEdgeId?: string;
  highlightedNodeIds: ReadonlySet<string>;
  highlightedEdgeIds: ReadonlySet<string>;
  dimOthers: boolean;
  onHoverNode: (id: string | undefined) => void;
  onHoverEdge: (id: string | undefined) => void;
  onSelectEdge: (id: string | undefined) => void;
  onToggleGroupCollapse: (groupId: string) => void;
}

const noop = () => {};

const DependencyCanvasContext = createContext<DependencyCanvasContextValue>({
  highlightedNodeIds: EMPTY_STRING_SET,
  highlightedEdgeIds: EMPTY_STRING_SET,
  dimOthers: false,
  onHoverNode: noop,
  onHoverEdge: noop,
  onSelectEdge: noop,
  onToggleGroupCollapse: noop,
});

const selectZoomTier = (state: ReactFlowState): ZoomTier =>
  state.transform[2] < 0.45
    ? "macro"
    : state.transform[2] < 0.85
      ? "standard"
      : "detail";

const selectShowEdgeLabels = (state: ReactFlowState): boolean =>
  state.transform[2] >= 0.72;

const selectZoomPercent = (state: ReactFlowState): number =>
  Math.round(state.transform[2] * 100);

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function resolveEdgeHandles(
  sourceRect: LayoutRect | undefined,
  targetRect: LayoutRect | undefined,
  layoutMode: LayoutMode,
): { sourceHandle: string; targetHandle: string } {
  if (!sourceRect || !targetRect) {
    return {
      sourceHandle: `source-${Position.Right}`,
      targetHandle: `target-${Position.Left}`,
    };
  }
  if (
    layoutMode === "layered" &&
    targetRect.x > sourceRect.x + sourceRect.width * 0.25
  ) {
    return {
      sourceHandle: `source-${Position.Right}`,
      targetHandle: `target-${Position.Left}`,
    };
  }
  const dx =
    targetRect.x + targetRect.width / 2 - (sourceRect.x + sourceRect.width / 2);
  const dy =
    targetRect.y +
    targetRect.height / 2 -
    (sourceRect.y + sourceRect.height / 2);
  const horizontal = Math.abs(dx) / CARD_WIDTH > Math.abs(dy) / CARD_HEIGHT;
  const source = horizontal
    ? dx >= 0
      ? Position.Right
      : Position.Left
    : dy >= 0
      ? Position.Bottom
      : Position.Top;
  const target = horizontal
    ? dx >= 0
      ? Position.Left
      : Position.Right
    : dy >= 0
      ? Position.Top
      : Position.Bottom;
  return {
    sourceHandle: `source-${source}`,
    targetHandle: `target-${target}`,
  };
}

function computeEdgeGeometry({
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  parallelIndex,
  parallelCount,
}: {
  source: string;
  target: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  parallelIndex: number;
  parallelCount: number;
}): { edgePath: string; labelX: number; labelY: number } {
  if (source === target) {
    const loopX = sourceX + 42;
    const loopTopY = sourceY - 58;
    return {
      edgePath: `M ${sourceX} ${sourceY} C ${loopX} ${loopTopY}, ${targetX - 42} ${loopTopY}, ${targetX} ${targetY}`,
      labelX: (sourceX + targetX) / 2,
      labelY: loopTopY + 12,
    };
  }

  if (parallelCount <= 1) {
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

  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const len = Math.hypot(dx, dy);
  if (len < 1) {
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

  const forward =
    sourceX < targetX || (sourceX === targetX && sourceY <= targetY);
  const cdx = forward ? dx : -dx;
  const cdy = forward ? dy : -dy;
  const nx = -cdy / len;
  const ny = cdx / len;
  const offset = parallelIndex * PARALLEL_OFFSET_PX;
  const midX = (sourceX + targetX) / 2;
  const midY = (sourceY + targetY) / 2;
  const cx = midX + nx * offset * 2;
  const cy = midY + ny * offset * 2;

  return {
    edgePath: `M ${sourceX} ${sourceY} Q ${cx} ${cy} ${targetX} ${targetY}`,
    labelX: midX + nx * offset,
    labelY: midY + ny * offset,
  };
}

function DependencyHandles() {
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

function RecordStatusBadges({
  isFocus,
  overdue,
  inCycle,
}: {
  isFocus: boolean;
  overdue?: boolean;
  inCycle: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      {isFocus ? (
        <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs font-semibold text-primary">
          Focus
        </span>
      ) : null}
      {overdue ? (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-semibold text-destructive">
          <WarningIcon className="size-3 shrink-0" aria-hidden />
          <span>Overdue</span>
        </span>
      ) : null}
      {inCycle ? (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-semibold text-destructive">
          <WarningCircleIcon className="size-3 shrink-0" aria-hidden />
          <span>Cycle</span>
        </span>
      ) : null}
    </div>
  );
}

function DependencyMacroCard({
  node,
  accent,
  inCycle,
  isFocus,
}: {
  node: GraphNode;
  accent: string;
  inCycle: boolean;
  isFocus: boolean;
}) {
  const hasAlert = Boolean(node.overdue) || inCycle;
  return (
    <div
      className="flex h-full w-full items-center gap-2.5 px-3 py-2"
      style={{
        backgroundColor: `color-mix(in oklab, ${accent} 10%, var(--card))`,
      }}
    >
      <span
        className="size-3 shrink-0 rounded-full"
        style={{ backgroundColor: accent }}
        aria-hidden
      />
      <span
        className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-semibold text-foreground"
        title={node.name}
      >
        {node.name}
      </span>
      {hasAlert ? (
        <WarningCircleIcon
          className="size-4 shrink-0 text-destructive"
          aria-label={inCycle ? "Cycle" : "Overdue"}
        />
      ) : isFocus ? (
        <span className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs font-semibold text-primary">
          Focus
        </span>
      ) : null}
    </div>
  );
}

const DependencyRecordNode = memo(function DependencyRecordNode({
  data,
  selected,
}: NodeProps<DependencyRecordFlowNode>) {
  const ctx = useContext(DependencyCanvasContext);
  const zoomTier = useZoomTier();
  const { node, inCycle, isFocus, accent } = data;

  const isHovered = ctx.hoveredNodeId === node.id;
  const isHighlighted = ctx.highlightedNodeIds.has(node.id) || isHovered;
  const isDimmed = ctx.dimOthers && !isHighlighted && !selected;
  const isDashed = Boolean(node.completed || node.external);
  const isDanger = Boolean(node.overdue || inCycle);

  const pills = useMemo(() => {
    const items = [...(node.metadata ?? [])];
    if (zoomTier === "detail") {
      if (node.completed && !items.some((item) => /done|complet/i.test(item))) {
        items.push("Completed");
      }
      if (node.external) items.push("Outside scope");
    }
    return zoomTier === "detail" ? items : items.slice(0, 2);
  }, [node.metadata, node.completed, node.external, zoomTier]);

  const kindText = node.kindLabel ?? node.kind ?? "Record";

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-xl border bg-card text-foreground shadow-xs transition-[opacity,box-shadow,border-color] duration-150",
        isDashed && "border-dashed",
        isDanger
          ? "border-destructive ring-2 ring-destructive/30"
          : isFocus || selected
            ? "border-primary shadow-sm ring-2 ring-primary/35"
            : isHovered
              ? "border-primary/60 shadow-sm"
              : "border-border",
        isDimmed
          ? "opacity-25"
          : isDashed && !isHovered && !isFocus && !selected
            ? "opacity-80"
            : undefined,
      )}
      data-kind={node.kind ?? "entity"}
      data-zoom-tier={zoomTier}
      data-focus={isFocus || undefined}
      onMouseEnter={() => ctx.onHoverNode(node.id)}
      onMouseLeave={() => ctx.onHoverNode(undefined)}
    >
      <DependencyHandles />
      <div
        className="h-1 w-full shrink-0"
        style={{ backgroundColor: isDanger ? "var(--destructive)" : accent }}
        aria-hidden
      />

      {zoomTier === "macro" ? (
        <DependencyMacroCard
          node={node}
          accent={accent}
          inCycle={inCycle}
          isFocus={isFocus}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col px-3 py-2">
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: accent }}
                aria-hidden
              />
              <span className="truncate text-2xs font-medium text-muted-foreground capitalize">
                {kindText}
              </span>
              {zoomTier === "detail" ? (
                <span className="truncate font-mono text-2xs text-muted-foreground/80">
                  {node.id}
                </span>
              ) : null}
            </div>
            <RecordStatusBadges
              isFocus={isFocus}
              overdue={node.overdue}
              inCycle={inCycle}
            />
          </div>

          <div className="mt-1.5 flex items-start gap-2">
            {node.imageUrl ? (
              <Image
                src={node.imageUrl}
                alt=""
                displayWidth={36}
                preview={false}
                className="size-9 shrink-0 rounded-md border border-border/60 bg-muted/30 object-cover"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              {node.href ? (
                <a
                  href={node.href}
                  className="nodrag nopan group inline-flex max-w-full items-start gap-1 text-sm leading-snug font-semibold text-foreground hover:text-primary hover:underline"
                  title={node.name}
                  onClick={(event) => event.stopPropagation()}
                >
                  <span className="line-clamp-2">{node.name}</span>
                  <ArrowSquareOutIcon
                    className="mt-0.5 size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
                    aria-hidden
                  />
                </a>
              ) : (
                <div
                  className="line-clamp-2 text-sm leading-snug font-semibold text-foreground"
                  title={node.name}
                >
                  {node.name}
                </div>
              )}
            </div>
          </div>

          {pills.length > 0 ? (
            <div className="mt-auto flex flex-wrap items-center gap-1 pt-1.5">
              {pills.map((pill) => (
                <span
                  key={pill}
                  className={cn(
                    "max-w-full truncate rounded-full px-1.5 py-0.5 text-2xs font-medium",
                    pill.startsWith("Due ") && node.overdue
                      ? "bg-destructive/12 text-destructive"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {pill}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
});

const DependencyGroupNode = memo(function DependencyGroupNode({
  data,
}: NodeProps<DependencyGroupFlowNode>) {
  const ctx = useContext(DependencyCanvasContext);

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden rounded-2xl border border-dashed border-border/90"
      style={{
        backgroundColor: `color-mix(in oklab, ${data.accent} 6%, transparent)`,
      }}
      data-collapsed={data.collapsed}
    >
      <div
        className="flex items-center justify-between gap-2 border-b border-dashed border-border/75 px-3 py-2"
        style={{
          backgroundColor: `color-mix(in oklab, ${data.accent} 10%, var(--card))`,
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={!data.collapsed}
            aria-label={`${data.collapsed ? "Expand" : "Collapse"} ${data.label} group`}
            onClick={(event) => {
              event.stopPropagation();
              ctx.onToggleGroupCollapse(data.groupId);
            }}
            className="nodrag nopan inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {data.collapsed ? (
              <CaretRightIcon className="size-3.5" aria-hidden />
            ) : (
              <CaretDownIcon className="size-3.5" aria-hidden />
            )}
          </button>
          <span
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: data.accent }}
            aria-hidden
          />
          <span className="truncate text-xs font-semibold text-foreground">
            {data.label}
          </span>
        </div>
        <span className="shrink-0 rounded-full border border-border/70 bg-card/90 px-2 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
          {countLabel(data.memberCount, "record")}
        </span>
      </div>
    </div>
  );
});

const DependencyEdgeComponent = memo(function DependencyEdgeComponent({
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
  markerEnd,
  style,
}: EdgeProps<DependencyFlowEdge>) {
  const ctx = useContext(DependencyCanvasContext);
  const showEdgeLabels = useStore(selectShowEdgeLabels);

  const edge = data?.edge;
  const isCycle = Boolean(data?.isCycle);
  const isHierarchy = edge?.kind === "hierarchy";
  const isRelationship = edge?.kind === "relationship";

  const isHovered =
    ctx.hoveredEdgeId === id ||
    ctx.hoveredNodeId === source ||
    ctx.hoveredNodeId === target;
  const isHighlighted = ctx.highlightedEdgeIds.has(id);
  const isActive = Boolean(selected || isHovered || isHighlighted);
  const isDimmed = ctx.dimOthers && !isActive && !isCycle;

  const { edgePath, labelX, labelY } = computeEdgeGeometry({
    source,
    target,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    parallelIndex: data?.parallelIndex ?? 0,
    parallelCount: data?.parallelCount ?? 1,
  });

  const stroke = isCycle
    ? "var(--destructive)"
    : isActive || isRelationship
      ? "var(--primary)"
      : isHierarchy
        ? "var(--border)"
        : "var(--muted-foreground)";

  const strokeStyle: CSSProperties = {
    ...style,
    stroke,
    strokeWidth: isCycle ? 2.25 : isActive ? 2.25 : 1.5,
    opacity: isDimmed
      ? 0.14
      : isCycle || isActive
        ? 1
        : isHierarchy
          ? 0.75
          : 0.6,
    strokeDasharray: isCycle ? undefined : isHierarchy ? "4 4" : undefined,
    transition:
      "opacity 150ms ease, stroke 150ms ease, stroke-width 150ms ease",
  };

  const labelText = isHierarchy
    ? undefined
    : (edge?.label ?? (isCycle ? "cycle" : "blocks"));

  const shouldShowLabel =
    Boolean(labelText) &&
    (Boolean(selected) ||
      isHovered ||
      isCycle ||
      (showEdgeLabels && Boolean(edge?.label)));

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={isHierarchy ? undefined : markerEnd}
        interactionWidth={20}
        className={isCycle ? "dependency-edge-cycle" : undefined}
        style={strokeStyle}
      />

      {shouldShowLabel && labelText ? (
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
              aria-label={`Inspect ${labelText} connection`}
              onMouseEnter={() => ctx.onHoverEdge(id)}
              onMouseLeave={() => ctx.onHoverEdge(undefined)}
              onClick={(event) => {
                event.stopPropagation();
                ctx.onSelectEdge(id);
              }}
              className={cn(
                "inline-flex max-w-40 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium shadow-xs transition-colors",
                isCycle
                  ? "border-destructive/70 bg-destructive/12 text-destructive hover:bg-destructive/18"
                  : selected
                    ? "border-primary bg-primary text-primary-foreground shadow-sm"
                    : isHovered
                      ? "border-primary/60 bg-card text-primary shadow-sm"
                      : "border-border bg-card/95 text-foreground hover:border-primary/50 hover:text-primary",
              )}
            >
              {isCycle ? (
                <WarningCircleIcon className="size-3 shrink-0" aria-hidden />
              ) : null}
              <span className="truncate">{labelText}</span>
            </button>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

const DEPENDENCY_NODE_TYPES = {
  record: DependencyRecordNode,
  group: DependencyGroupNode,
};

const DEPENDENCY_EDGE_TYPES = {
  dependency: DependencyEdgeComponent,
};

function useZoomTier(): ZoomTier {
  return useStore(selectZoomTier);
}

const LAYOUT_MODES: ReadonlyArray<{
  mode: LayoutMode;
  label: string;
}> = [
  { mode: "layered", label: "Layered" },
  { mode: "radial", label: "Radial" },
  { mode: "cluster", label: "Cluster" },
];

function LayoutModeIcon({ mode }: { mode: LayoutMode }) {
  if (mode === "radial") {
    return <TreeStructureIcon className="size-3.5 shrink-0" aria-hidden />;
  }
  if (mode === "cluster") {
    return <CirclesThreeIcon className="size-3.5 shrink-0" aria-hidden />;
  }
  return <FlowArrowIcon className="size-3.5 shrink-0" aria-hidden />;
}

function ZoomPercentButton({ onResetZoom }: { onResetZoom: () => void }) {
  const zoomPercent = useStore(selectZoomPercent);
  return (
    <LazyTooltip content="Reset zoom to 100%">
      <Button
        variant="ghost"
        size="sm"
        mobileSize="compact"
        aria-label={`Zoom ${zoomPercent}%, reset to 100%`}
        className="min-w-12 px-1.5 font-mono text-2xs tabular-nums"
        onClick={onResetZoom}
      >
        {zoomPercent}%
      </Button>
    </LazyTooltip>
  );
}

function DependencyGraphDock({
  toolMode,
  onToolModeChange,
  layoutMode,
  onLayoutModeChange,
  locked,
  onToggleLock,
  showMiniMap,
  onToggleMiniMap,
  hasOverrides,
  onReorganize,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onFitAll,
}: {
  toolMode: ToolMode;
  onToolModeChange: (mode: ToolMode) => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  locked: boolean;
  onToggleLock: () => void;
  showMiniMap: boolean;
  onToggleMiniMap: () => void;
  hasOverrides: boolean;
  onReorganize: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onFitAll: () => void;
}) {
  return (
    <Panel position="bottom-left" className="m-3!">
      <div
        role="toolbar"
        aria-label="Dependency graph controls"
        className="flex flex-wrap items-center gap-1 rounded-xl bg-card/95 p-1 text-card-foreground shadow-sm ring-1 ring-border backdrop-blur-sm"
      >
        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Pointer tool"
        >
          <LazyTooltip content="Select tool">
            <Button
              variant={toolMode === "select" ? "secondary" : "ghost"}
              size="icon-sm"
              mobileSize="compact"
              aria-label="Select tool"
              aria-pressed={toolMode === "select"}
              onClick={() => onToolModeChange("select")}
            >
              <CursorIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <LazyTooltip content="Pan tool">
            <Button
              variant={toolMode === "pan" ? "secondary" : "ghost"}
              size="icon-sm"
              mobileSize="compact"
              aria-label="Pan tool"
              aria-pressed={toolMode === "pan"}
              onClick={() => onToolModeChange("pan")}
            >
              <HandIcon aria-hidden />
            </Button>
          </LazyTooltip>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Layout mode"
        >
          {LAYOUT_MODES.map(({ mode, label }) => (
            <Button
              key={mode}
              variant={layoutMode === mode ? "secondary" : "ghost"}
              size="sm"
              mobileSize="compact"
              aria-pressed={layoutMode === mode}
              className="gap-1 px-2 text-xs"
              onClick={() => onLayoutModeChange(mode)}
            >
              <LayoutModeIcon mode={mode} />
              <span className="hidden sm:inline">{label}</span>
            </Button>
          ))}
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Zoom controls"
        >
          <LazyTooltip content="Zoom out">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Zoom out"
              onClick={onZoomOut}
            >
              <MinusIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <ZoomPercentButton onResetZoom={onResetZoom} />
          <LazyTooltip content="Zoom in">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Zoom in"
              onClick={onZoomIn}
            >
              <PlusIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <LazyTooltip content="Fit all">
            <Button
              variant="ghost"
              size="sm"
              mobileSize="compact"
              aria-label="Fit all"
              className="gap-1 px-2 text-xs"
              onClick={onFitAll}
            >
              <ArrowsOutSimpleIcon className="size-3.5" aria-hidden />
              <span className="hidden sm:inline">Fit all</span>
            </Button>
          </LazyTooltip>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        {hasOverrides ? (
          <LazyTooltip content="Reset dragged positions">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Reset dragged positions"
              onClick={onReorganize}
            >
              <ArrowsClockwiseIcon aria-hidden />
            </Button>
          </LazyTooltip>
        ) : null}

        <LazyTooltip content={locked ? "Unlock nodes" : "Lock nodes"}>
          <Button
            variant={locked ? "secondary" : "ghost"}
            size="icon-sm"
            mobileSize="compact"
            aria-label={locked ? "Unlock nodes" : "Lock nodes"}
            aria-pressed={locked}
            onClick={onToggleLock}
          >
            {locked ? <LockIcon aria-hidden /> : <LockOpenIcon aria-hidden />}
          </Button>
        </LazyTooltip>

        <LazyTooltip content={showMiniMap ? "Hide minimap" : "Show minimap"}>
          <Button
            variant={showMiniMap ? "secondary" : "ghost"}
            size="icon-sm"
            mobileSize="compact"
            aria-label={showMiniMap ? "Hide minimap" : "Show minimap"}
            aria-pressed={showMiniMap}
            onClick={onToggleMiniMap}
          >
            <MapTrifoldIcon aria-hidden />
          </Button>
        </LazyTooltip>
      </div>
    </Panel>
  );
}

function minimapNodeColor(node: DependencyFlowNode): string {
  if (node.type === "group") {
    return "color-mix(in oklab, var(--muted) 75%, transparent)";
  }
  if (node.data.inCycle || node.data.node.overdue) {
    return "var(--destructive)";
  }
  if (node.data.isFocus || node.selected) {
    return "var(--primary)";
  }
  return node.data.accent;
}

export interface DependencyGraphCanvasProps {
  graph: PreparedGraph;
  grouped: boolean;
  groupByLocation?: boolean;
  focus?: string;
  selectedEdgeId?: string;
  onSelectNode?: (id: string) => void;
  onSelectEdge?: (id: string | undefined) => void;
}

export function DependencyGraphCanvas({
  graph,
  grouped,
  groupByLocation = false,
  focus,
  selectedEdgeId,
  onSelectNode,
  onSelectEdge,
}: DependencyGraphCanvasProps) {
  const colorScheme = useColorScheme();
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("layered");
  const [toolMode, setToolMode] = useState<ToolMode>("pan");
  const [locked, setLocked] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState(true);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | undefined>();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [animating, setAnimating] = useState(false);
  const [overrideState, setOverrideState] = useState<{
    key: string;
    overrides: Record<string, { x: number; y: number }>;
  }>({ key: "", overrides: EMPTY_OVERRIDES });

  const flowRef = useRef<ReactFlowInstance<
    DependencyFlowNode,
    DependencyFlowEdge
  > | null>(null);
  const animationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerAnimation = useCallback(() => {
    setAnimating(true);
    if (animationTimerRef.current !== null) {
      clearTimeout(animationTimerRef.current);
    }
    animationTimerRef.current = setTimeout(() => {
      setAnimating(false);
      animationTimerRef.current = null;
    }, 260);
  }, []);

  useEffect(
    () => () => {
      if (animationTimerRef.current !== null) {
        clearTimeout(animationTimerRef.current);
      }
    },
    [],
  );

  const cycleSet = useMemo(() => new Set(graph.cycleIds), [graph.cycleIds]);

  const { groupByNodeId, groups } = useMemo(
    () => buildGroupAssignments(graph.nodes, grouped, groupByLocation),
    [graph.nodes, grouped, groupByLocation],
  );

  const layoutKey = useMemo(
    () =>
      [
        layoutMode,
        grouped ? "g" : "u",
        groupByLocation ? "l" : "p",
        graph.nodes.map((node) => node.id).join(","),
        graph.edges.map((edge) => graphEdgeIdentity(edge)).join(","),
      ].join("|"),
    [layoutMode, grouped, groupByLocation, graph.nodes, graph.edges],
  );

  const baseLayout = useMemo(
    () => placeDependencyGraph(graph, layoutMode, groupByNodeId, groups, focus),
    [graph, layoutMode, groupByNodeId, groups, focus],
  );

  const activeOverrides =
    overrideState.key === layoutKey ? overrideState.overrides : EMPTY_OVERRIDES;

  const effectivePositions = useMemo(() => {
    if (Object.keys(activeOverrides).length === 0) {
      return baseLayout.positions;
    }
    const merged: Record<string, LayoutRect> = {};
    for (const [id, rect] of Object.entries(baseLayout.positions)) {
      const override = activeOverrides[id];
      merged[id] = override ? { ...rect, x: override.x, y: override.y } : rect;
    }
    return merged;
  }, [baseLayout.positions, activeOverrides]);

  const effectiveGroupFrames = useMemo(() => {
    const result: Record<string, LayoutRect> = {
      ...baseLayout.groupFrames,
    };
    if (Object.keys(activeOverrides).length === 0) return result;
    for (const [groupId, meta] of groups.entries()) {
      if (meta.memberIds.some((id) => activeOverrides[id] !== undefined)) {
        const recomputed = frameAroundMembers(
          meta.memberIds,
          effectivePositions,
          GROUP_PADDING,
        );
        if (recomputed) result[groupId] = recomputed;
      }
    }
    return result;
  }, [baseLayout.groupFrames, activeOverrides, groups, effectivePositions]);

  const { adjacency, edgesByNode, edgeById } = useMemo(() => {
    const adj = new Map<string, Set<string>>();
    const byNode = new Map<string, string[]>();
    const byId = new Map<string, GraphEdge>();

    for (const edge of graph.edges) {
      const id = graphEdgeIdentity(edge);
      byId.set(id, edge);
      let sAdj = adj.get(edge.source);
      if (!sAdj) {
        sAdj = new Set();
        adj.set(edge.source, sAdj);
      }
      sAdj.add(edge.target);
      let tAdj = adj.get(edge.target);
      if (!tAdj) {
        tAdj = new Set();
        adj.set(edge.target, tAdj);
      }
      tAdj.add(edge.source);

      const sList = byNode.get(edge.source);
      if (sList) sList.push(id);
      else byNode.set(edge.source, [id]);

      const tList = byNode.get(edge.target);
      if (tList) tList.push(id);
      else byNode.set(edge.target, [id]);
    }
    return { adjacency: adj, edgesByNode: byNode, edgeById: byId };
  }, [graph.edges]);

  const handleToggleGroupCollapse = useCallback(
    (groupId: string) => {
      setCollapsedGroups((old) => {
        const next = new Set(old);
        if (next.has(groupId)) next.delete(groupId);
        else next.add(groupId);
        return next;
      });
      triggerAnimation();
    },
    [triggerAnimation],
  );

  const handleSelectEdge = useCallback(
    (edgeId: string | undefined) => {
      onSelectEdge?.(edgeId);
    },
    [onSelectEdge],
  );

  const contextValue = useMemo<DependencyCanvasContextValue>(() => {
    const highlightedNodeIds = new Set<string>();
    const highlightedEdgeIds = new Set<string>();
    let dimOthers = false;

    if (hoveredNodeId) {
      dimOthers = true;
      highlightedNodeIds.add(hoveredNodeId);
      for (const neighbor of adjacency.get(hoveredNodeId) ?? []) {
        highlightedNodeIds.add(neighbor);
      }
      for (const edgeId of edgesByNode.get(hoveredNodeId) ?? []) {
        highlightedEdgeIds.add(edgeId);
      }
    } else if (hoveredEdgeId) {
      dimOthers = true;
      highlightedEdgeIds.add(hoveredEdgeId);
      const edge = edgeById.get(hoveredEdgeId);
      if (edge) {
        highlightedNodeIds.add(edge.source);
        highlightedNodeIds.add(edge.target);
      }
    }

    return {
      hoveredNodeId,
      hoveredEdgeId,
      highlightedNodeIds,
      highlightedEdgeIds,
      dimOthers,
      onHoverNode: setHoveredNodeId,
      onHoverEdge: setHoveredEdgeId,
      onSelectEdge: handleSelectEdge,
      onToggleGroupCollapse: handleToggleGroupCollapse,
    };
  }, [
    hoveredNodeId,
    hoveredEdgeId,
    adjacency,
    edgesByNode,
    edgeById,
    handleSelectEdge,
    handleToggleGroupCollapse,
  ]);

  const visibleNodeIds = useMemo(() => {
    const visible = new Set<string>();
    for (const node of graph.nodes) {
      const groupId = groupByNodeId.get(node.id);
      if (groupId && collapsedGroups.has(groupId)) continue;
      if (effectivePositions[node.id]) visible.add(node.id);
    }
    return visible;
  }, [graph.nodes, groupByNodeId, collapsedGroups, effectivePositions]);

  const flowNodes = useMemo<DependencyFlowNode[]>(() => {
    const result: DependencyFlowNode[] = [];

    for (const [groupId, meta] of groups.entries()) {
      const frame = effectiveGroupFrames[groupId];
      if (!frame) continue;
      const collapsed = collapsedGroups.has(groupId);
      result.push({
        id: groupId,
        type: "group",
        position: { x: frame.x, y: frame.y },
        width: collapsed
          ? Math.max(CARD_WIDTH, Math.min(frame.width, 320))
          : frame.width,
        height: collapsed ? COLLAPSED_GROUP_HEIGHT : frame.height,
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -10,
        data: {
          groupId,
          label: meta.label,
          accent: meta.accent,
          memberCount: meta.memberIds.length,
          collapsed,
        },
      });
    }

    for (const node of graph.nodes) {
      if (!visibleNodeIds.has(node.id)) continue;
      const rect = effectivePositions[node.id];
      if (!rect) continue;
      result.push({
        id: node.id,
        type: "record",
        position: { x: rect.x, y: rect.y },
        width: rect.width,
        height: rect.height,
        draggable: !locked,
        ariaLabel: node.name,
        data: {
          node,
          inCycle: cycleSet.has(node.id),
          isFocus: node.id === focus,
          accent: kindAccent(node.kind),
        },
      });
    }

    return result;
  }, [
    groups,
    effectiveGroupFrames,
    collapsedGroups,
    graph.nodes,
    visibleNodeIds,
    effectivePositions,
    locked,
    cycleSet,
    focus,
  ]);

  const flowEdges = useMemo<DependencyFlowEdge[]>(() => {
    const visibleEdges = graph.edges.filter(
      (edge) =>
        visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target),
    );

    const buckets = new Map<string, number[]>();
    visibleEdges.forEach((edge, index) => {
      const key = pairKey(edge.source, edge.target);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(index);
      else buckets.set(key, [index]);
    });

    return visibleEdges.map((edge, index) => {
      const edgeId = graphEdgeIdentity(edge);
      const bucket = buckets.get(pairKey(edge.source, edge.target)) ?? [index];
      const slot = bucket.indexOf(index);
      const parallelCount = bucket.length;
      const parallelIndex = slot - (parallelCount - 1) / 2;
      const isCycle =
        edge.kind !== "hierarchy" &&
        cycleSet.has(edge.source) &&
        cycleSet.has(edge.target);
      const handles = resolveEdgeHandles(
        effectivePositions[edge.source],
        effectivePositions[edge.target],
        layoutMode,
      );

      return {
        id: edgeId,
        source: edge.source,
        target: edge.target,
        type: "dependency",
        ...handles,
        selected: edgeId === selectedEdgeId,
        ariaLabel:
          edge.label ?? (edge.kind === "hierarchy" ? "contains" : "blocks"),
        markerEnd:
          edge.kind === "hierarchy"
            ? undefined
            : {
                type: MarkerType.ArrowClosed,
                width: 14,
                height: 14,
                color: isCycle ? "var(--destructive)" : undefined,
              },
        data: {
          edge,
          isCycle,
          parallelIndex,
          parallelCount,
        },
      };
    });
  }, [
    graph.edges,
    visibleNodeIds,
    cycleSet,
    effectivePositions,
    layoutMode,
    selectedEdgeId,
  ]);

  const fitAll = useCallback(() => {
    void flowRef.current?.fitView({
      padding: 0.14,
      minZoom: MIN_ZOOM,
      maxZoom: 1.1,
      duration: 240,
    });
  }, []);

  const handleLayoutModeChange = useCallback(
    (nextMode: LayoutMode) => {
      setLayoutMode(nextMode);
      triggerAnimation();
      requestAnimationFrame(() => {
        void flowRef.current?.fitView({
          padding: 0.14,
          minZoom: MIN_ZOOM,
          maxZoom: 1.1,
          duration: 240,
        });
      });
    },
    [triggerAnimation],
  );

  const handleReorganize = useCallback(() => {
    setOverrideState({ key: layoutKey, overrides: EMPTY_OVERRIDES });
    triggerAnimation();
    requestAnimationFrame(() => {
      void flowRef.current?.fitView({
        padding: 0.14,
        minZoom: MIN_ZOOM,
        maxZoom: 1.1,
        duration: 240,
      });
    });
  }, [layoutKey, triggerAnimation]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<DependencyFlowNode>[]) => {
      let changed = false;
      const nextOverrides = { ...activeOverrides };
      for (const change of changes) {
        if (change.type === "position" && change.position) {
          nextOverrides[change.id] = {
            x: change.position.x,
            y: change.position.y,
          };
          changed = true;
        }
      }
      if (changed) {
        setOverrideState({ key: layoutKey, overrides: nextOverrides });
      }
    },
    [activeOverrides, layoutKey],
  );

  useEffect(() => {
    if (!focus || !flowRef.current) return;
    const rect = baseLayout.positions[focus];
    if (!rect) return;
    const frame = requestAnimationFrame(() => {
      void flowRef.current?.setCenter(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        { zoom: Math.max(0.85, flowRef.current.getZoom()), duration: 240 },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, baseLayout.positions]);

  return (
    <section
      aria-label="Entity dependency graph"
      data-animating={animating}
      className="dependency-graph @container h-[65dvh] min-h-96 w-full"
    >
      <DependencyCanvasContext.Provider value={contextValue}>
        <ReactFlow<DependencyFlowNode, DependencyFlowEdge>
          colorMode={colorScheme}
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={DEPENDENCY_NODE_TYPES}
          edgeTypes={DEPENDENCY_EDGE_TYPES}
          onInit={(instance) => {
            flowRef.current = instance;
            requestAnimationFrame(() => {
              const focusRect = focus ? baseLayout.positions[focus] : undefined;
              if (focusRect) {
                void instance.setCenter(
                  focusRect.x + focusRect.width / 2,
                  focusRect.y + focusRect.height / 2,
                  { zoom: 0.95, duration: 0 },
                );
              } else {
                void instance.fitView({
                  padding: 0.14,
                  minZoom: INITIAL_FIT_MIN_ZOOM,
                  maxZoom: 1.1,
                  duration: 0,
                });
              }
            });
          }}
          onNodesChange={handleNodesChange}
          onNodeClick={(_, node) => {
            if (node.type === "record") {
              onSelectNode?.(node.id);
            }
          }}
          onEdgeClick={(_, edge) => {
            onSelectEdge?.(edge.id);
          }}
          onPaneClick={() => {
            onSelectEdge?.(undefined);
          }}
          nodesDraggable={!locked}
          nodesConnectable={false}
          edgesReconnectable={false}
          deleteKeyCode={null}
          onlyRenderVisibleElements
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          panOnDrag={toolMode === "pan" ? true : [1, 2]}
          selectionOnDrag={toolMode === "select"}
          selectionMode={SelectionMode.Partial}
          zoomOnScroll
          zoomOnPinch
          fitView
          fitViewOptions={{
            padding: 0.14,
            minZoom: INITIAL_FIT_MIN_ZOOM,
            maxZoom: 1.1,
          }}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} />
          <DependencyGraphDock
            toolMode={toolMode}
            onToolModeChange={setToolMode}
            layoutMode={layoutMode}
            onLayoutModeChange={handleLayoutModeChange}
            locked={locked}
            onToggleLock={() => setLocked((value) => !value)}
            showMiniMap={showMiniMap}
            onToggleMiniMap={() => setShowMiniMap((value) => !value)}
            hasOverrides={Object.keys(activeOverrides).length > 0}
            onReorganize={handleReorganize}
            onZoomIn={() => void flowRef.current?.zoomIn({ duration: 160 })}
            onZoomOut={() => void flowRef.current?.zoomOut({ duration: 160 })}
            onResetZoom={() =>
              void flowRef.current?.zoomTo(1, { duration: 180 })
            }
            onFitAll={fitAll}
          />
          {showMiniMap ? (
            <MiniMap
              pannable
              zoomable
              nodeColor={minimapNodeColor}
              className="hidden @min-[540px]:block"
            />
          ) : null}
        </ReactFlow>
      </DependencyCanvasContext.Provider>
    </section>
  );
}
