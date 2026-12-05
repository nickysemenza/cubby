import type { Entity } from "@cubby/schemas/entity";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { CirclesThreeIcon } from "@phosphor-icons/react/dist/csr/CirclesThree";
import { FlowArrowIcon } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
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
  type Node,
  type NodeChange,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  type ReactFlowInstance,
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

import {
  entities,
  EntityIcon,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import {
  type GraphMapLayoutMode,
  type GraphMapRect,
  placeGraphMap,
} from "~/entity/relationships/graph-map-layout";
import type { EntityColor } from "~/entity/types";
import { useColorScheme } from "~/ui/hooks/use-appearance";
import { domainForEntity } from "~/ui/navigation/domain-wayfinding";
import { Button } from "~/ui/primitives/button";
import { Separator } from "~/ui/primitives/separator";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import type { EntityGraphLens } from "./entity-reference-graph";

import "@xyflow/react/dist/style.css";
import "~/entity/relationships/graph-map.css";

const SCHEMA_NODE_WIDTH = 212;
const SCHEMA_NODE_HEIGHT = 86;
const PARALLEL_OFFSET_PX = 24;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;

const HANDLE_POSITIONS: readonly Position[] = [
  Position.Top,
  Position.Right,
  Position.Bottom,
  Position.Left,
];

const DEFAULT_ENTITY_COLOR: EntityColor = {
  accent: "var(--slate)",
  bg: "bg-slate/15",
  text: "text-slate",
  border: "border-l-slate",
};

const LAYOUT_OPTIONS: ReadonlyArray<{
  value: GraphMapLayoutMode;
  label: string;
}> = [
  { value: "cluster", label: "Cluster" },
  { value: "layered", label: "Layered" },
  { value: "radial", label: "Radial" },
];

export interface SchemaGraphEntry {
  entity: Entity;
  abbreviation: string;
  relationships: ReadonlyArray<{
    key: string;
    target: Entity;
    cardinality: string;
  }>;
}

export interface EntityReferenceFlowCanvasProps {
  graph: readonly SchemaGraphEntry[];
  selected: Entity | null;
  onSelect?: (entity: Entity) => void;
  lens: EntityGraphLens;
  unhealthyEntities: ReadonlySet<Entity>;
  summary: string;
}

type SchemaEntityNodeData = {
  entity: Entity;
  label: string;
  abbreviation: string;
  incomingCount: number;
  outgoingCount: number;
  selfReferenceKeys: readonly string[];
  isUnhealthy: boolean;
  isSelectable: boolean;
};

type SchemaRelationEdgeData = {
  relationKey: string;
  cardinality: string;
  parallelIndex: number;
  parallelCount: number;
  touchesUnhealthy: boolean;
};

type SchemaEntityFlowNode = Node<SchemaEntityNodeData, "schemaEntity">;
type SchemaRelationFlowEdge = Edge<SchemaRelationEdgeData, "schemaRelation">;

interface SchemaFlowInteraction {
  lens: EntityGraphLens;
  selectedEntity: Entity | null;
  hoveredNodeId?: string;
  hoveredEdgeId?: string;
  spotlightActive: boolean;
  highlightedNodeIds: ReadonlySet<string>;
  highlightedEdgeIds: ReadonlySet<string>;
}

interface SchemaFlowActions {
  onHoverNode: (id: string | undefined) => void;
  onHoverEdge: (id: string | undefined) => void;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const DEFAULT_INTERACTION: SchemaFlowInteraction = {
  lens: "logical",
  selectedEntity: null,
  spotlightActive: false,
  highlightedNodeIds: EMPTY_STRING_SET,
  highlightedEdgeIds: EMPTY_STRING_SET,
};

const NOOP = () => {};

const DEFAULT_ACTIONS: SchemaFlowActions = {
  onHoverNode: NOOP,
  onHoverEdge: NOOP,
};

const SchemaFlowInteractionContext =
  createContext<SchemaFlowInteraction>(DEFAULT_INTERACTION);
const SchemaFlowActionsContext =
  createContext<SchemaFlowActions>(DEFAULT_ACTIONS);

function entityColorFor(entity: Entity): EntityColor {
  return isBrowserRoutedEntity(entity)
    ? entities[entity].color
    : DEFAULT_ENTITY_COLOR;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function edgeHandles(a?: GraphMapRect, b?: GraphMapRect) {
  const dx = (b ? b.x + b.width / 2 : 0) - (a ? a.x + a.width / 2 : 0);
  const dy = (b ? b.y + b.height / 2 : 0) - (a ? a.y + a.height / 2 : 0);
  const horizontal =
    Math.abs(dx) / SCHEMA_NODE_WIDTH > Math.abs(dy) / SCHEMA_NODE_HEIGHT;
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
  return { sourceHandle: `source-${source}`, targetHandle: `target-${target}` };
}

function computeEdgeGeometry({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  parallelIndex,
  parallelCount,
}: {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  parallelIndex: number;
  parallelCount: number;
}) {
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

function SchemaNodeHandles() {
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

const SchemaEntityNode = memo(function SchemaEntityNode({
  id,
  data,
  selected,
}: NodeProps<SchemaEntityFlowNode>) {
  const interaction = useContext(SchemaFlowInteractionContext);
  const actions = useContext(SchemaFlowActionsContext);

  const color = entityColorFor(data.entity);
  const isHealthLens = interaction.lens === "health";
  const isUnhealthy = isHealthLens && data.isUnhealthy;
  const isHovered = interaction.hoveredNodeId === id;
  const isSelected = Boolean(selected) || interaction.selectedEntity === id;
  const isHighlighted =
    isHovered || isSelected || interaction.highlightedNodeIds.has(id);

  const isSpotlightDimmed = interaction.spotlightActive && !isHighlighted;
  const isHealthDimmed = isHealthLens && !data.isUnhealthy && !isHighlighted;

  const accentColor = isUnhealthy ? "var(--destructive)" : color.accent;
  const routed = isBrowserRoutedEntity(data.entity);

  const countsTitle = `${countLabel(data.incomingCount, "incoming reference")}, ${countLabel(data.outgoingCount, "outgoing reference")}`;

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-xl border bg-card text-foreground shadow-xs transition-[opacity,border-color,box-shadow] duration-150",
        data.isSelectable && "cursor-pointer",
        isUnhealthy &&
          (isSelected
            ? "border-destructive shadow-sm ring-2 ring-destructive/55"
            : "border-destructive ring-2 ring-destructive/30"),
        !isUnhealthy &&
          isSelected &&
          "border-primary shadow-sm ring-2 ring-primary/35",
        !isUnhealthy &&
          !isSelected &&
          (isHovered
            ? "border-primary/60 shadow-sm"
            : "border-border hover:border-border"),
        isSpotlightDimmed
          ? "opacity-25"
          : isHealthDimmed
            ? "opacity-45"
            : "opacity-100",
      )}
      onMouseEnter={() => actions.onHoverNode(id)}
      onMouseLeave={() => actions.onHoverNode(undefined)}
    >
      <SchemaNodeHandles />

      <div
        className="h-0.75 w-full shrink-0"
        style={{ backgroundColor: accentColor }}
        aria-hidden
      />

      <div className="flex min-h-0 flex-1 flex-col justify-between px-2.5 py-2">
        <div className="flex items-start gap-2">
          <span
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/50",
              isUnhealthy
                ? "bg-destructive/12 text-destructive"
                : cn(color.bg, color.text),
            )}
          >
            {routed ? (
              <EntityIcon entity={data.entity} className="size-4" />
            ) : (
              <span className="font-mono text-2xs font-semibold uppercase">
                {data.abbreviation || data.entity.slice(0, 2)}
              </span>
            )}
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <span
                className="truncate text-xs leading-tight font-semibold text-foreground"
                title={data.label}
              >
                {data.label}
              </span>
              {isUnhealthy ? (
                <span
                  className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-semibold text-destructive"
                  title="Referential-integrity findings"
                >
                  <WarningIcon
                    className="size-2.5 shrink-0"
                    weight="fill"
                    aria-hidden
                  />
                  <span>Issue</span>
                </span>
              ) : null}
            </div>
            <div
              className="truncate font-mono text-2xs text-muted-foreground"
              title={data.entity}
            >
              {data.entity}
            </div>
          </div>
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-1.5 text-2xs text-muted-foreground">
          <span className="truncate tabular-nums" title={countsTitle}>
            <span className="font-medium text-foreground/85">
              {data.incomingCount}
            </span>{" "}
            in
            <span aria-hidden className="mx-1 opacity-50">
              /
            </span>
            <span className="font-medium text-foreground/85">
              {data.outgoingCount}
            </span>{" "}
            out
          </span>

          {data.selfReferenceKeys.length > 0 ? (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border/70 bg-muted/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground"
              title={`Self-reference: ${data.selfReferenceKeys.join(", ")}`}
            >
              <ArrowsClockwiseIcon className="size-2.5 shrink-0" aria-hidden />
              <span>
                {data.selfReferenceKeys.length > 1
                  ? `self · ${data.selfReferenceKeys.length}`
                  : "self"}
              </span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
});

const SchemaRelationEdge = memo(function SchemaRelationEdge({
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
  markerEnd,
}: EdgeProps<SchemaRelationFlowEdge>) {
  const interaction = useContext(SchemaFlowInteractionContext);
  const actions = useContext(SchemaFlowActionsContext);

  const isEdgeHovered = interaction.hoveredEdgeId === id;
  const isConnectedToHovered =
    interaction.hoveredNodeId === source ||
    interaction.hoveredNodeId === target;
  const isConnectedToSelected =
    interaction.selectedEntity === source ||
    interaction.selectedEntity === target;
  const isHighlighted = interaction.highlightedEdgeIds.has(id);
  const isActive =
    isEdgeHovered ||
    isConnectedToHovered ||
    isConnectedToSelected ||
    isHighlighted;
  const isDimmed = interaction.spotlightActive && !isActive;

  const isHealthWarning =
    interaction.lens === "health" && Boolean(data?.touchesUnhealthy);

  const { edgePath, labelX, labelY } = computeEdgeGeometry({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    parallelIndex: data?.parallelIndex ?? 0,
    parallelCount: data?.parallelCount ?? 1,
  });

  const activeStroke = isHealthWarning
    ? "var(--destructive)"
    : "var(--primary)";

  const strokeStyle: CSSProperties = {
    stroke: isActive
      ? activeStroke
      : isHealthWarning
        ? "var(--destructive)"
        : "var(--muted-foreground)",
    strokeWidth: isActive ? 2 : isHealthWarning ? 1.75 : 1.35,
    opacity: isDimmed ? 0.12 : isActive ? 0.95 : isHealthWarning ? 0.65 : 0.42,
    transition:
      "opacity 150ms ease, stroke 150ms ease, stroke-width 150ms ease",
  };

  const showLabel =
    Boolean(data?.relationKey) &&
    (isEdgeHovered || isConnectedToHovered || isConnectedToSelected);

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={18}
        style={strokeStyle}
      />

      {isActive && !isDimmed ? (
        <path
          d={edgePath}
          fill="none"
          stroke={activeStroke}
          strokeOpacity={0.55}
          strokeWidth={2}
          className="graph-edge-animated pointer-events-none"
        />
      ) : null}

      {showLabel && data ? (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-auto absolute"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              zIndex: isEdgeHovered ? 20 : isActive ? 10 : 1,
            }}
            onMouseEnter={() => actions.onHoverEdge(id)}
            onMouseLeave={() => actions.onHoverEdge(undefined)}
          >
            <span
              className={cn(
                "inline-flex max-w-48 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium shadow-xs",
                isHealthWarning
                  ? "border-destructive/60 bg-card/95 text-destructive"
                  : isEdgeHovered
                    ? "border-primary bg-primary text-primary-foreground shadow-sm"
                    : "border-primary/50 bg-card/95 text-foreground",
              )}
            >
              <span className="truncate font-mono">{data.relationKey}</span>
              <span aria-hidden className="opacity-50">
                ·
              </span>
              <span className="shrink-0 opacity-80">{data.cardinality}</span>
            </span>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

const SCHEMA_NODE_TYPES = {
  schemaEntity: SchemaEntityNode,
};

const SCHEMA_EDGE_TYPES = {
  schemaRelation: SchemaRelationEdge,
};

function LayoutModeIcon({ mode }: { mode: GraphMapLayoutMode }) {
  if (mode === "layered")
    return <FlowArrowIcon className="size-3.5 shrink-0" aria-hidden />;
  if (mode === "radial")
    return <TreeStructureIcon className="size-3.5 shrink-0" aria-hidden />;
  return <CirclesThreeIcon className="size-3.5 shrink-0" aria-hidden />;
}

function ZoomReadoutButton({ onReset }: { onReset: () => void }) {
  const zoomPercent = useStore((state) => Math.round(state.transform[2] * 100));
  return (
    <LazyTooltip content="Reset zoom to 100%">
      <Button
        variant="ghost"
        size="sm"
        mobileSize="compact"
        aria-label={`Zoom ${zoomPercent}%, reset to 100%`}
        onClick={onReset}
        className="min-w-11 px-1.5 font-mono text-2xs tabular-nums"
      >
        {zoomPercent}%
      </Button>
    </LazyTooltip>
  );
}

function SchemaCanvasDock({
  layoutMode,
  onLayoutModeChange,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onFitAll,
  filterQuery,
  onFilterQueryChange,
  onFilterSubmit,
  matchCount,
  totalCount,
}: {
  layoutMode: GraphMapLayoutMode;
  onLayoutModeChange: (mode: GraphMapLayoutMode) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onFitAll: () => void;
  filterQuery: string;
  onFilterQueryChange: (value: string) => void;
  onFilterSubmit: () => void;
  matchCount: number;
  totalCount: number;
}) {
  const hasFilter = filterQuery.trim().length > 0;

  return (
    <Panel position="bottom-left" className="m-2.5! max-w-[calc(100%-20px)]">
      <div
        role="toolbar"
        aria-label="Schema graph controls"
        className="flex flex-wrap items-center gap-1 rounded-xl bg-card/95 p-1 text-card-foreground shadow-sm ring-1 ring-border backdrop-blur-sm"
      >
        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Graph layout"
        >
          {LAYOUT_OPTIONS.map((option) => (
            <Button
              key={option.value}
              variant={layoutMode === option.value ? "secondary" : "ghost"}
              size="sm"
              mobileSize="compact"
              aria-pressed={layoutMode === option.value}
              onClick={() => onLayoutModeChange(option.value)}
              className="gap-1 px-2 text-2xs"
            >
              <LayoutModeIcon mode={option.value} />
              <span className="hidden @min-[480px]:inline">{option.label}</span>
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
          <ZoomReadoutButton onReset={onZoomReset} />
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
          <LazyTooltip content="Fit all entities">
            <Button
              variant="ghost"
              size="sm"
              mobileSize="compact"
              aria-label="Fit all entities"
              onClick={onFitAll}
              className="gap-1 px-2 text-2xs"
            >
              <ArrowsOutSimpleIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="hidden @min-[540px]:inline">Fit all</span>
            </Button>
          </LazyTooltip>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <div className="relative flex items-center">
          <MagnifyingGlassIcon
            className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
            aria-hidden
          />
          <input
            type="search"
            value={filterQuery}
            onChange={(event) => onFilterQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onFilterSubmit();
              } else if (event.key === "Escape" && hasFilter) {
                event.preventDefault();
                onFilterQueryChange("");
              }
            }}
            placeholder="Spotlight entity…"
            aria-label="Spotlight entity on schema graph"
            className="h-7 w-32 rounded-lg border border-border/80 bg-background/80 pr-7 pl-7 text-2xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary/40 focus:outline-none @min-[560px]:w-40"
          />
          {hasFilter ? (
            <button
              type="button"
              aria-label="Clear spotlight filter"
              onClick={() => onFilterQueryChange("")}
              className="absolute right-1.5 inline-flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          ) : null}
        </div>

        {hasFilter ? (
          <span
            className="px-1 font-mono text-2xs text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            {matchCount}/{totalCount}
          </span>
        ) : null}
      </div>
    </Panel>
  );
}

interface SchemaEdgeRecord {
  id: string;
  source: Entity;
  target: Entity;
  relationKey: string;
  cardinality: string;
}

export function EntityReferenceFlowCanvas({
  graph,
  selected,
  onSelect,
  lens,
  unhealthyEntities,
  summary,
}: EntityReferenceFlowCanvasProps) {
  const colorScheme = useColorScheme();
  const [layoutMode, setLayoutMode] = useState<GraphMapLayoutMode>("cluster");
  const [filterQuery, setFilterQuery] = useState("");
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | undefined>();
  const [dragOverrides, setDragOverrides] = useState<
    Record<string, { x: number; y: number }>
  >({});
  const [ready, setReady] = useState(false);
  const [animating, setAnimating] = useState(false);

  const flowRef = useRef<ReactFlowInstance<
    SchemaEntityFlowNode,
    SchemaRelationFlowEdge
  > | null>(null);
  const animationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (animationTimerRef.current !== null)
        clearTimeout(animationTimerRef.current);
    },
    [],
  );

  // Extract normalized inter-node edges, self-references, and incoming/outgoing degree counts.
  const topology = useMemo(() => {
    const validEntities = new Set<Entity>(graph.map((entry) => entry.entity));
    const incomingCounts = new Map<Entity, number>();
    const outgoingCounts = new Map<Entity, number>();
    const selfRefs = new Map<Entity, string[]>();
    const edges: SchemaEdgeRecord[] = [];
    const adjacency = new Map<string, Set<string>>();
    const incidentEdges = new Map<string, string[]>();

    for (const entry of graph) {
      adjacency.set(entry.entity, new Set());
      incidentEdges.set(entry.entity, []);
    }

    for (const entry of graph) {
      const from = entry.entity;
      let outCount = 0;
      for (const relation of entry.relationships) {
        if (relation.target === from) {
          const list = selfRefs.get(from);
          if (list) list.push(relation.key);
          else selfRefs.set(from, [relation.key]);
          continue;
        }
        if (!validEntities.has(relation.target)) continue;
        outCount += 1;
        incomingCounts.set(
          relation.target,
          (incomingCounts.get(relation.target) ?? 0) + 1,
        );
        const edgeId = `${from}:${relation.key}:${relation.target}`;
        edges.push({
          id: edgeId,
          source: from,
          target: relation.target,
          relationKey: relation.key,
          cardinality: relation.cardinality,
        });
        adjacency.get(from)?.add(relation.target);
        adjacency.get(relation.target)?.add(from);
        incidentEdges.get(from)?.push(edgeId);
        incidentEdges.get(relation.target)?.push(edgeId);
      }
      outgoingCounts.set(from, outCount);
    }

    return {
      edges,
      incomingCounts,
      outgoingCounts,
      selfRefs,
      adjacency,
      incidentEdges,
    };
  }, [graph]);

  // Synchronous deterministic layout via placeGraphMap.
  const basePositions = useMemo(() => {
    const ordered = [...graph].sort((a, b) => {
      const degA =
        (topology.incomingCounts.get(a.entity) ?? 0) +
        (topology.outgoingCounts.get(a.entity) ?? 0);
      const degB =
        (topology.incomingCounts.get(b.entity) ?? 0) +
        (topology.outgoingCounts.get(b.entity) ?? 0);
      return degB - degA || a.entity.localeCompare(b.entity);
    });

    const output = placeGraphMap({
      revision: 1,
      mode: layoutMode,
      nodes: ordered.map((entry) => ({
        id: entry.entity,
        width: SCHEMA_NODE_WIDTH,
        height: SCHEMA_NODE_HEIGHT,
        entityKind: domainForEntity(entry.entity) ?? "core",
      })),
      edges: topology.edges.map((edge) => ({
        source: edge.source,
        target: edge.target,
      })),
      previous: {},
    });
    return output.positions;
  }, [graph, layoutMode, topology]);

  const positions = useMemo(() => {
    if (Object.keys(dragOverrides).length === 0) return basePositions;
    const merged: Record<string, GraphMapRect> = { ...basePositions };
    for (const [id, point] of Object.entries(dragOverrides)) {
      const base = merged[id];
      if (base) merged[id] = { ...base, x: point.x, y: point.y };
    }
    return merged;
  }, [basePositions, dragOverrides]);

  const filterMatches = useMemo(() => {
    const query = filterQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return graph
      .filter((entry) => {
        const label = entityLabel(entry.entity).toLocaleLowerCase();
        return (
          label.includes(query) ||
          entry.entity.toLocaleLowerCase().includes(query) ||
          entry.abbreviation.toLocaleLowerCase().includes(query)
        );
      })
      .map((entry) => entry.entity);
  }, [graph, filterQuery]);

  const interaction = useMemo<SchemaFlowInteraction>(() => {
    const highlightedNodeIds = new Set<string>();
    const highlightedEdgeIds = new Set<string>();
    let spotlightActive = false;

    const hasFilter = filterQuery.trim().length > 0;

    if (hoveredEdgeId) {
      spotlightActive = true;
      highlightedEdgeIds.add(hoveredEdgeId);
      const edge = topology.edges.find((item) => item.id === hoveredEdgeId);
      if (edge) {
        highlightedNodeIds.add(edge.source);
        highlightedNodeIds.add(edge.target);
      }
    } else if (hoveredNodeId) {
      spotlightActive = true;
      highlightedNodeIds.add(hoveredNodeId);
      for (const neighbor of topology.adjacency.get(hoveredNodeId) ?? []) {
        highlightedNodeIds.add(neighbor);
      }
      for (const edgeId of topology.incidentEdges.get(hoveredNodeId) ?? []) {
        highlightedEdgeIds.add(edgeId);
      }
    } else if (hasFilter) {
      spotlightActive = true;
      for (const entity of filterMatches) {
        highlightedNodeIds.add(entity);
        for (const edgeId of topology.incidentEdges.get(entity) ?? []) {
          highlightedEdgeIds.add(edgeId);
        }
      }
    } else if (selected) {
      spotlightActive = true;
      highlightedNodeIds.add(selected);
      for (const neighbor of topology.adjacency.get(selected) ?? []) {
        highlightedNodeIds.add(neighbor);
      }
      for (const edgeId of topology.incidentEdges.get(selected) ?? []) {
        highlightedEdgeIds.add(edgeId);
      }
    }

    return {
      lens,
      selectedEntity: selected,
      hoveredNodeId,
      hoveredEdgeId,
      spotlightActive,
      highlightedNodeIds,
      highlightedEdgeIds,
    };
  }, [
    lens,
    selected,
    hoveredNodeId,
    hoveredEdgeId,
    filterQuery,
    filterMatches,
    topology,
  ]);

  const actions = useMemo<SchemaFlowActions>(
    () => ({
      onHoverNode: setHoveredNodeId,
      onHoverEdge: setHoveredEdgeId,
    }),
    [],
  );

  const flowNodes = useMemo<SchemaEntityFlowNode[]>(() => {
    return graph.flatMap((entry) => {
      const rect = positions[entry.entity];
      if (!rect) return [];
      const label = entityLabel(entry.entity);
      return [
        {
          id: entry.entity,
          type: "schemaEntity",
          position: { x: rect.x, y: rect.y },
          width: rect.width,
          height: rect.height,
          selected: selected === entry.entity,
          ariaLabel: onSelect ? `Inspect ${label}` : label,
          data: {
            entity: entry.entity,
            label,
            abbreviation: entry.abbreviation,
            incomingCount: topology.incomingCounts.get(entry.entity) ?? 0,
            outgoingCount: topology.outgoingCounts.get(entry.entity) ?? 0,
            selfReferenceKeys: topology.selfRefs.get(entry.entity) ?? [],
            isUnhealthy: unhealthyEntities.has(entry.entity),
            isSelectable: Boolean(onSelect),
          },
        },
      ];
    });
  }, [graph, positions, selected, onSelect, topology, unhealthyEntities]);

  const flowEdges = useMemo<SchemaRelationFlowEdge[]>(() => {
    const pairBuckets = new Map<string, number[]>();
    topology.edges.forEach((edge, index) => {
      const key = pairKey(edge.source, edge.target);
      const bucket = pairBuckets.get(key);
      if (bucket) bucket.push(index);
      else pairBuckets.set(key, [index]);
    });

    return topology.edges.flatMap((edge, index) => {
      const sourceRect = positions[edge.source];
      const targetRect = positions[edge.target];
      if (!sourceRect || !targetRect) return [];

      const bucket = pairBuckets.get(pairKey(edge.source, edge.target)) ?? [
        index,
      ];
      const slot = bucket.indexOf(index);
      const parallelCount = bucket.length;
      const parallelIndex = slot - (parallelCount - 1) / 2;
      const handles = edgeHandles(sourceRect, targetRect);

      return [
        {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          type: "schemaRelation",
          ...handles,
          selectable: false,
          focusable: false,
          ariaLabel: `${edge.source} ${edge.relationKey} ${edge.target} (${edge.cardinality})`,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
          },
          data: {
            relationKey: edge.relationKey,
            cardinality: edge.cardinality,
            parallelIndex,
            parallelCount,
            touchesUnhealthy:
              unhealthyEntities.has(edge.source) ||
              unhealthyEntities.has(edge.target),
          },
        },
      ];
    });
  }, [topology.edges, positions, unhealthyEntities]);

  const fitAll = useCallback((duration = 240) => {
    void flowRef.current?.fitView({
      padding: 0.14,
      minZoom: MIN_ZOOM,
      maxZoom: 1.25,
      duration,
    });
  }, []);

  const handleLayoutModeChange = useCallback(
    (nextMode: GraphMapLayoutMode) => {
      setDragOverrides({});
      setLayoutMode(nextMode);
      setAnimating(true);
      if (animationTimerRef.current !== null)
        clearTimeout(animationTimerRef.current);
      animationTimerRef.current = setTimeout(() => {
        setAnimating(false);
        animationTimerRef.current = null;
      }, 280);
      requestAnimationFrame(() => {
        fitAll(260);
      });
    },
    [fitAll],
  );

  const handleFilterSubmit = useCallback(() => {
    if (filterMatches.length === 0) return;
    const matchSet = new Set<string>(filterMatches);
    const matchingNodes = flowNodes.filter((node) => matchSet.has(node.id));
    if (matchingNodes.length === 0) return;
    void flowRef.current?.fitView({
      nodes: matchingNodes,
      padding: 0.25,
      minZoom: MIN_ZOOM,
      maxZoom: 1.2,
      duration: 240,
    });
  }, [filterMatches, flowNodes]);

  const entityById = useMemo(
    () =>
      new Map<string, Entity>(
        graph.map((entry) => [entry.entity, entry.entity]),
      ),
    [graph],
  );

  const handleNodesChange = useCallback(
    (changes: NodeChange<SchemaEntityFlowNode>[]) => {
      const nextOffsets: Record<string, { x: number; y: number }> = {};
      let moved = false;
      for (const change of changes) {
        if (change.type === "select" && change.selected) {
          const matched = entityById.get(change.id);
          if (matched && matched !== selected) onSelect?.(matched);
        } else if (change.type === "position" && change.position) {
          nextOffsets[change.id] = {
            x: change.position.x,
            y: change.position.y,
          };
          moved = true;
        }
      }
      if (moved) {
        setDragOverrides((previous) => ({ ...previous, ...nextOffsets }));
      }
    },
    [entityById, selected, onSelect],
  );

  return (
    <section
      className="graph-map @container h-[460px] w-full"
      data-animating={animating}
      aria-label={summary}
    >
      <SchemaFlowActionsContext.Provider value={actions}>
        <SchemaFlowInteractionContext.Provider value={interaction}>
          <ReactFlow<SchemaEntityFlowNode, SchemaRelationFlowEdge>
            className="opacity-0 transition-opacity duration-200 ease-out data-[ready=true]:opacity-100 motion-reduce:transition-none"
            data-ready={ready}
            colorMode={colorScheme}
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={SCHEMA_NODE_TYPES}
            edgeTypes={SCHEMA_EDGE_TYPES}
            onInit={(instance) => {
              flowRef.current = instance;
              requestAnimationFrame(() => {
                void instance.fitView({
                  padding: 0.14,
                  minZoom: MIN_ZOOM,
                  maxZoom: 1.25,
                  duration: 0,
                });
                setReady(true);
              });
            }}
            onNodesChange={handleNodesChange}
            onNodeClick={(_, node) => {
              onSelect?.(node.data.entity);
            }}
            onEdgeMouseEnter={(_, edge) => setHoveredEdgeId(edge.id)}
            onEdgeMouseLeave={() => setHoveredEdgeId(undefined)}
            nodesConnectable={false}
            edgesReconnectable={false}
            deleteKeyCode={null}
            onlyRenderVisibleElements
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            fitView={false}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} />
            <SchemaCanvasDock
              layoutMode={layoutMode}
              onLayoutModeChange={handleLayoutModeChange}
              onZoomIn={() => void flowRef.current?.zoomIn({ duration: 160 })}
              onZoomOut={() => void flowRef.current?.zoomOut({ duration: 160 })}
              onZoomReset={() =>
                void flowRef.current?.zoomTo(1, { duration: 180 })
              }
              onFitAll={() => fitAll(240)}
              filterQuery={filterQuery}
              onFilterQueryChange={setFilterQuery}
              onFilterSubmit={handleFilterSubmit}
              matchCount={filterMatches.length}
              totalCount={graph.length}
            />
          </ReactFlow>
        </SchemaFlowInteractionContext.Provider>
      </SchemaFlowActionsContext.Provider>
      <p className="sr-only">{summary}</p>
    </section>
  );
}
