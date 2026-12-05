import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphEdge,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import {
  Background,
  BackgroundVariant,
  type Connection,
  MarkerType,
  MiniMap,
  type NodeChange,
  Position,
  ReactFlow,
  type ReactFlowInstance,
  SelectionMode,
  type Viewport,
} from "@xyflow/react";
import { cn } from "cn";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  entityPreviewFacts,
  renderCompactFieldValue,
} from "~/entity/display/entity-display";
import {
  entities,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useColorScheme } from "~/ui/hooks/use-appearance";

import { graphBranchKey, graphRefKey } from "./entity-graph-state";
import { GraphCanvasDock } from "./flow/graph-canvas-dock";
import {
  GraphCanvasProvider,
  type GraphCanvasInteractionState,
} from "./flow/graph-flow-context";
import type {
  GraphCanvasActions,
  GraphGroupingMode,
  GraphLayoutMode,
  GraphLensMode,
  GraphNodeViewModel,
  GraphPrecomputedFact,
  GraphToolMode,
} from "./flow/graph-flow-types";
import {
  extractNodeHealth,
  extractNodeRecencyMs,
  extractNodeSpend,
} from "./flow/graph-lenses";
import {
  GRAPH_NODE_TYPES,
  type GraphCanvasFlowNode,
} from "./flow/graph-node-cards";
import {
  GRAPH_EDGE_TYPES,
  type GraphFlowEdge,
} from "./flow/graph-relationship-edge";
import {
  GRAPH_CARD_HEIGHT,
  GRAPH_CARD_WIDTH,
  graphMapLayoutOutputSchema,
  type GraphMapRect,
} from "./graph-map-layout";
import { graphBranchCount } from "./graph-map-state";

import "@xyflow/react/dist/style.css";
import "./graph-map.css";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;
const MIN_FOCUS_ZOOM = 0.65;
const BRANCH_NODE_HEIGHT = 76;
const MAX_HISTORY_ENTRIES = 30;
const DEFAULT_VIEWPORT: Viewport = { x: 32, y: 32, zoom: 1 };

const EMPTY_POSITIONS: Record<string, GraphMapRect> = {};
const EMPTY_BRANCHES: EntityGraphBranch[] = [];
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_BUSY: ReadonlySet<string> = new Set();
const EMPTY_EXPANDED: ReadonlySet<string> = new Set();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface GraphMapCamera {
  positions: Record<string, GraphMapRect>;
  viewport: Viewport;
  pinned?: string[];
  layoutMode?: GraphLayoutMode;
}

interface PositionSnapshot {
  positions: Record<string, GraphMapRect>;
  pinned: string[];
}

function edgeHandles(a?: GraphMapRect, b?: GraphMapRect) {
  const dx = (b ? b.x + b.width / 2 : 0) - (a ? a.x + a.width / 2 : 0);
  const dy = (b ? b.y + b.height / 2 : 0) - (a ? a.y + a.height / 2 : 0);
  const horizontal =
    Math.abs(dx) / GRAPH_CARD_WIDTH > Math.abs(dy) / GRAPH_CARD_HEIGHT;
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

function pairKey(a: string, b: string) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function containerGroupFor(
  node: EntityGraphNode,
  groupingMode: GraphGroupingMode,
  edgesByNode: ReadonlyMap<string, EntityGraphEdge[]>,
  nodesByKey: ReadonlyMap<string, EntityGraphNode>,
): { id: string; label: string; entityKind?: Entity } | undefined {
  if (groupingMode === "none") return undefined;
  if (groupingMode === "entityKind") {
    return {
      id: `group:kind:${node.entityKind}`,
      label: entityLabel(node.entityKind),
      entityKind: node.entityKind,
    };
  }
  const key = graphRefKey(node);
  const containerKinds: readonly Entity[] = ["location", "project", "cookbook"];
  if (containerKinds.includes(node.entityKind)) {
    return {
      id: `group:container:${key}`,
      label: node.label,
      entityKind: node.entityKind,
    };
  }
  for (const edge of edgesByNode.get(key) ?? []) {
    const otherRef =
      graphRefKey(edge.source) === key ? edge.target : edge.source;
    const other = nodesByKey.get(graphRefKey(otherRef));
    if (other && containerKinds.includes(other.entityKind)) {
      return {
        id: `group:container:${graphRefKey(other)}`,
        label: other.label,
        entityKind: other.entityKind,
      };
    }
  }
  return {
    id: `group:kind:${node.entityKind}`,
    label: entityLabel(node.entityKind),
    entityKind: node.entityKind,
  };
}

function fallbackMetadataFacts(node: EntityGraphNode): GraphPrecomputedFact[] {
  return Object.entries(node.metadata)
    .filter(([, value]) => value.trim().length > 0)
    .slice(0, 6)
    .map(([key, value]) => ({
      label: key.replace(/([A-Z])/g, " $1").trim(),
      value,
    }));
}

function minimapNodeColor(node: GraphCanvasFlowNode): string {
  if (node.selected) return "var(--primary)";
  if (node.type === "record") {
    const kind = node.data.record.entityKind;
    if (isBrowserRoutedEntity(kind)) return entities[kind].color.accent;
  }
  if (node.type === "branch") {
    const kind = node.data.branch.target;
    if (isBrowserRoutedEntity(kind)) return entities[kind].color.accent;
  }
  return "var(--muted-foreground)";
}

export function GraphMapCanvas({
  nodes,
  root,
  edges,
  anchors,
  selected,
  selectedEdge,
  onSelect,
  onSelectEdge,
  reveal,
  highlightedEdges,
  highlightedNodes = EMPTY_STRING_SET,
  pathEdgeSteps,
  camera,
  branches = EMPTY_BRANCHES,
  counts = EMPTY_COUNTS,
  busy = EMPTY_BUSY,
  expanded = EMPTY_EXPANDED,
  onExpandNode,
  onReRoot,
  onFindPath,
  pathStartKey,
  onStartPathFrom,
  onSelectionChangeNodes,
  onNodeViewModelsChange,
  onToggleBranch,
  showSiblings = false,
  onToggleSiblings,
  onMoreBranch,
  onCollapseAll,
  resolveHref,
  fullBleed = false,
  lensMode: controlledLens,
  onLensModeChange,
}: {
  root: EntityRef;
  nodes: EntityGraphNode[];
  edges: EntityGraphEdge[];
  anchors: ReadonlyMap<string, string>;
  selected: string;
  selectedEdge?: string;
  onSelect: (key: string, center?: boolean) => void;
  onSelectEdge: (key: string | undefined) => void;
  reveal: number;
  highlightedEdges: ReadonlySet<string>;
  highlightedNodes?: ReadonlySet<string>;
  pathEdgeSteps?: ReadonlyMap<string, number>;
  camera: GraphMapCamera;
  toolbarTarget?: HTMLElement | null;
  branches?: EntityGraphBranch[];
  counts?: ReadonlyMap<string, number>;
  busy?: ReadonlySet<string>;
  expanded?: ReadonlySet<string>;
  onExpandNode?: (ref: EntityRef) => void;
  onReRoot?: (ref: EntityRef) => void;
  onFindPath?: (startKey: string, targetKey: string) => void;
  pathStartKey?: string;
  onStartPathFrom?: (key: string) => void;
  onSelectionChangeNodes?: (keys: string[]) => void;
  onNodeViewModelsChange?: (viewModels: GraphNodeViewModel[]) => void;
  onToggleBranch?: (branch: EntityGraphBranch) => void;
  showSiblings?: boolean;
  onToggleSiblings?: () => void;
  onMoreBranch?: (branch: EntityGraphBranch) => void;
  onCollapseAll?: () => void;
  resolveHref?: (node: EntityGraphNode) => string | undefined;
  fullBleed?: boolean;
  lensMode?: GraphLensMode;
  onLensModeChange?: (lens: GraphLensMode) => void;
}) {
  const colorScheme = useColorScheme();
  const queryClient = useQueryClient();

  const [positions, setPositions] = useState<Record<string, GraphMapRect>>(
    camera.positions ?? EMPTY_POSITIONS,
  );
  const [groupFrames, setGroupFrames] = useState<Record<string, GraphMapRect>>(
    {},
  );
  const [pinnedSet, setPinnedSet] = useState<Set<string>>(
    () => new Set(camera.pinned ?? []),
  );
  const [layoutMode, setLayoutMode] = useState<GraphLayoutMode>(
    camera.layoutMode ?? "radial",
  );
  const [groupingMode, setGroupingMode] = useState<GraphGroupingMode>("none");
  const [localLens, setLocalLens] = useState<GraphLensMode>("domain");
  const lensMode = controlledLens ?? localLens;
  const setLensMode = onLensModeChange ?? setLocalLens;

  const [toolMode, setToolMode] = useState<GraphToolMode>("select");
  const [spacePanning, setSpacePanning] = useState(false);
  const [locked, setLocked] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState(true);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | undefined>();
  const [isolatedNodeId, setIsolatedNodeId] = useState<string | undefined>();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [animating, setAnimating] = useState(false);
  const [ready, setReady] = useState(
    () => Object.keys(camera.positions).length > 0,
  );
  const [layoutTrigger, setLayoutTrigger] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [layingOut, setLayingOut] = useState(false);

  // Undo/redo stack for drag/pin/reorganize operations.
  const [historyState, setHistoryState] = useState<{
    past: PositionSnapshot[];
    future: PositionSnapshot[];
  }>({ past: [], future: [] });

  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const pinnedRef = useRef(pinnedSet);
  pinnedRef.current = pinnedSet;
  const clearUnpinnedOnNextLayoutRef = useRef(false);

  const workerRef = useRef<Worker | null>(null);
  const requestID = useRef(0);
  const flowRef = useRef<ReactFlowInstance<
    GraphCanvasFlowNode,
    GraphFlowEdge
  > | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const needsInitialCenter = useRef(Object.keys(camera.positions).length === 0);
  const dragStartSnapshotRef = useRef<PositionSnapshot | null>(null);
  const animationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pushHistory = useCallback((snapshot: PositionSnapshot) => {
    setHistoryState((old) => ({
      past: [...old.past.slice(-(MAX_HISTORY_ENTRIES - 1)), snapshot],
      future: [],
    }));
  }, []);

  const triggerAnimation = useCallback(() => {
    setAnimating(true);
    if (animationTimerRef.current !== null)
      clearTimeout(animationTimerRef.current);
    animationTimerRef.current = setTimeout(() => {
      setAnimating(false);
      animationTimerRef.current = null;
    }, 280);
  }, []);

  useEffect(
    () => () => {
      if (animationTimerRef.current !== null)
        clearTimeout(animationTimerRef.current);
    },
    [],
  );

  // Pre-load entity metadata ONCE per unique entityKind instead of Suspense per node.
  const uniqueEntityKinds = useMemo(
    () => [...new Set(nodes.map((node) => node.entityKind))].sort(),
    [nodes],
  );
  const metadataReadySignature = useQueries({
    queries: uniqueEntityKinds.map((kind) => entityMetadataQueryOptions(kind)),
    combine: (results) =>
      results.map((query) => (query.isSuccess ? "1" : "0")).join(""),
  });

  const rootKey = graphRefKey(root);

  const nodesByKey = useMemo(
    () => new Map(nodes.map((node) => [graphRefKey(node), node])),
    [nodes],
  );

  const edgesByNode = useMemo(() => {
    const map = new Map<string, EntityGraphEdge[]>();
    for (const edge of edges) {
      const s = graphRefKey(edge.source);
      const t = graphRefKey(edge.target);
      const listS = map.get(s);
      if (listS) listS.push(edge);
      else map.set(s, [edge]);
      const listT = map.get(t);
      if (listT) listT.push(edge);
      else map.set(t, [edge]);
    }
    return map;
  }, [edges]);

  // Adjacency for BFS depth & hover spotlight (O(V+E), no array copying in loops).
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const edge of edges) {
      const s = graphRefKey(edge.source);
      const t = graphRefKey(edge.target);
      let sSet = map.get(s);
      if (!sSet) {
        sSet = new Set();
        map.set(s, sSet);
      }
      sSet.add(t);
      let tSet = map.get(t);
      if (!tSet) {
        tSet = new Set();
        map.set(t, tSet);
      }
      tSet.add(s);
    }
    return map;
  }, [edges]);

  const depths = useMemo(() => {
    const result = new Map<string, number>();
    const queue = [rootKey];
    result.set(rootKey, 0);
    for (const key of queue) {
      const nextDepth = (result.get(key) ?? 0) + 1;
      for (const neighbor of adjacency.get(key) ?? []) {
        if (!result.has(neighbor)) {
          result.set(neighbor, nextDepth);
          queue.push(neighbor);
        }
      }
    }
    return result;
  }, [rootKey, adjacency]);

  // Branch clusters for root and selected record (skipped for already-visible singletons).
  const groups = useMemo(() => {
    return branches.flatMap((branch) => {
      const owner = graphRefKey(branch.root);
      const record = nodesByKey.get(owner);
      if (
        !record ||
        (owner !== rootKey && owner !== selected) ||
        !branch.totalCount
      )
        return [];
      const count = graphBranchCount(branch, counts, root, showSiblings);
      if (
        branch.totalCount === 1 &&
        branch.items.every((item) => nodesByKey.has(graphRefKey(item)))
      )
        return [];
      return [
        {
          id: `branch:${graphBranchKey(branch.root, branch.relationshipKey)}`,
          owner,
          record,
          branch,
          count,
        },
      ];
    });
  }, [nodesByKey, branches, counts, root, rootKey, selected, showSiblings]);

  // Branch statistics per node so every card shows accurate +N hidden connections.
  const nodeBranchStats = useMemo(() => {
    const stats = new Map<
      string,
      { total: number; hidden: number; expandableBranches: number }
    >();
    for (const branch of branches) {
      const owner = graphRefKey(branch.root);
      const visible = graphBranchCount(branch, counts, root, showSiblings);
      const hidden = Math.max(0, branch.totalCount - visible);
      const current = stats.get(owner) ?? {
        total: 0,
        hidden: 0,
        expandableBranches: 0,
      };
      current.total += branch.totalCount;
      current.hidden += hidden;
      if (hidden > 0) current.expandableBranches += 1;
      stats.set(owner, current);
    }
    return stats;
  }, [branches, counts, root, showSiblings]);

  // Compute group metadata & node view models once per data/metadata change (NOT per hover!).
  const { nodeViewModels, groupMetadata } = useMemo(() => {
    const groupInfoMap = new Map<
      string,
      {
        label: string;
        entityKind?: Entity;
        memberCount: number;
        spendTotal: number;
      }
    >();

    const viewModels: GraphNodeViewModel[] = nodes.map((record) => {
      const key = graphRefKey(record);
      const hasMeta =
        metadataReadySignature.length > 0 &&
        queryClient.getQueryData(
          entityMetadataQueryOptions(record.entityKind).queryKey,
        ) !== undefined;

      let chip: GraphNodeViewModel["chip"];
      let facts: GraphPrecomputedFact[];
      if (hasMeta) {
        try {
          const meta = entityMetadata(queryClient, record.entityKind);
          const chipField = meta.fields.fields.find(
            (field) => field.key === meta.summary.detail.hero.chip,
          );
          if (chipField && record.preview) {
            chip = renderCompactFieldValue(
              queryClient,
              record.entityKind,
              record.preview,
              chipField,
            );
          }
          facts = entityPreviewFacts(
            queryClient,
            record.entityKind,
            record.preview ?? {},
            6,
            { singleLine: true },
          );
          if (facts.length === 0) facts = fallbackMetadataFacts(record);
        } catch {
          // SILENT: metadata bundle not yet admitted; fall back to raw graph metadata facts.
          facts = fallbackMetadataFacts(record);
        }
      } else {
        facts = fallbackMetadataFacts(record);
      }

      const branchStat = nodeBranchStats.get(key);
      const visibleDegree = adjacency.get(key)?.size ?? 0;
      const totalConnections = Math.max(
        record.connectionCount ?? 0,
        branchStat?.total ?? 0,
        visibleDegree,
      );
      const hiddenConnections = branchStat
        ? branchStat.hidden
        : Math.max(0, totalConnections - visibleDegree);

      const spendAmount = extractNodeSpend(record);
      const health = extractNodeHealth(record);
      const recencyMs = extractNodeRecencyMs(record);
      const group = containerGroupFor(
        record,
        groupingMode,
        edgesByNode,
        nodesByKey,
      );

      if (group) {
        const entry = groupInfoMap.get(group.id) ?? {
          label: group.label,
          entityKind: group.entityKind,
          memberCount: 0,
          spendTotal: 0,
        };
        entry.memberCount += 1;
        if (spendAmount !== undefined) entry.spendTotal += spendAmount;
        groupInfoMap.set(group.id, entry);
      }

      return {
        key,
        record,
        depth: depths.get(key) ?? 0,
        isRoot: key === rootKey,
        isPinned: pinnedSet.has(key),
        isExpanded: expanded.has(key) || key === rootKey,
        isBusy: busy.has(key),
        hiddenConnections,
        totalConnections,
        chip,
        facts,
        spendAmount,
        healthStatus: health.status,
        healthLabel: health.label,
        recencyMs,
        groupId: group?.id,
        expandableBranchCount: branchStat?.expandableBranches ?? 0,
        href: resolveHref?.(record),
      };
    });

    return { nodeViewModels: viewModels, groupMetadata: groupInfoMap };
  }, [
    nodes,
    metadataReadySignature,
    queryClient,
    nodeBranchStats,
    adjacency,
    groupingMode,
    edgesByNode,
    nodesByKey,
    depths,
    rootKey,
    pinnedSet,
    expanded,
    busy,
    resolveHref,
  ]);

  const onNodeViewModelsChangeRef = useRef(onNodeViewModelsChange);
  onNodeViewModelsChangeRef.current = onNodeViewModelsChange;
  useEffect(() => {
    onNodeViewModelsChangeRef.current?.(nodeViewModels);
  }, [nodeViewModels]);

  // Persistent Web Worker lifecycle — created once per mount, never torn down on reorganize!
  useEffect(() => {
    let layoutWorker: Worker;
    try {
      layoutWorker = new Worker(
        new URL("./graph-map-layout.worker.ts", import.meta.url),
        { type: "module" },
      );
    } catch (err) {
      setError(err);
      setLayingOut(false);
      return;
    }
    workerRef.current = layoutWorker;
    layoutWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
      const result = graphMapLayoutOutputSchema.safeParse(event.data);
      if (!result.success || result.data.revision !== requestID.current) return;
      setPositions(result.data.positions);
      setGroupFrames(result.data.groupFrames ?? {});
      camera.positions = result.data.positions;
      setLayingOut(false);
      setError(null);
      setReady(true);
    });
    layoutWorker.addEventListener("error", (event) => {
      setError(
        event.error ?? new Error(event.message || "Graph layout worker failed"),
      );
      setLayingOut(false);
    });
    return () => {
      layoutWorker.terminate();
      workerRef.current = null;
    };
  }, [camera]);

  // Memoized layout descriptor (avoids JSON.stringify on every unrelated render).
  const layoutDescriptor = useMemo(() => {
    const branchMemberOwner = new Map<string, string>();
    for (const group of groups) {
      for (const item of group.branch.items) {
        const key = graphRefKey(item);
        if (!branchMemberOwner.has(key))
          branchMemberOwner.set(key, `${group.owner}\u0000${group.id}`);
      }
    }

    const layoutNodes: Array<{
      id: string;
      anchor?: string;
      width?: number;
      height?: number;
      groupId?: string;
      entityKind?: string;
    }> = [];

    const rootViewModel = nodeViewModels.find((vm) => vm.key === rootKey);
    layoutNodes.push({
      id: rootKey,
      width: GRAPH_CARD_WIDTH,
      height: GRAPH_CARD_HEIGHT,
      groupId:
        rootViewModel?.groupId && !collapsedGroups.has(rootViewModel.groupId)
          ? rootViewModel.groupId
          : undefined,
      entityKind: root.entityKind,
    });

    for (const group of groups) {
      layoutNodes.push({
        id: group.id,
        anchor: group.owner,
        width: GRAPH_CARD_WIDTH,
        height: BRANCH_NODE_HEIGHT,
      });
    }

    for (const vm of nodeViewModels) {
      if (vm.key === rootKey) continue;
      if (vm.groupId && collapsedGroups.has(vm.groupId)) continue;
      const parent = anchors.get(vm.key);
      const branchOwner = branchMemberOwner.get(vm.key);
      let resolvedAnchor = parent ?? rootKey;
      if (branchOwner && parent) {
        const [owner, groupId] = branchOwner.split("\u0000");
        if (owner === parent && groupId) resolvedAnchor = groupId;
      }
      layoutNodes.push({
        id: vm.key,
        anchor: resolvedAnchor,
        width: GRAPH_CARD_WIDTH,
        height: GRAPH_CARD_HEIGHT,
        groupId: vm.groupId,
        entityKind: vm.record.entityKind,
      });
    }

    const layoutEdges = edges.map((edge) => ({
      source: graphRefKey(edge.source),
      target: graphRefKey(edge.target),
    }));

    const signature = [
      layoutMode,
      groupingMode,
      [...collapsedGroups].sort().join(","),
      layoutNodes
        .map((n) => `${n.id}|${n.anchor ?? ""}|${n.groupId ?? ""}`)
        .join(";"),
    ].join("#");

    return { layoutNodes, layoutEdges, signature };
  }, [
    groups,
    nodeViewModels,
    rootKey,
    root.entityKind,
    anchors,
    edges,
    layoutMode,
    groupingMode,
    collapsedGroups,
  ]);

  const lastSignatureRef = useRef<string>("");
  const lastLayoutTriggerRef = useRef<number>(-1);

  useEffect(() => {
    if (!workerRef.current) return;
    if (
      lastSignatureRef.current === layoutDescriptor.signature &&
      lastLayoutTriggerRef.current === layoutTrigger
    )
      return;
    lastSignatureRef.current = layoutDescriptor.signature;
    lastLayoutTriggerRef.current = layoutTrigger;

    let previousPositions = positionsRef.current;
    if (clearUnpinnedOnNextLayoutRef.current) {
      clearUnpinnedOnNextLayoutRef.current = false;
      const retained: Record<string, GraphMapRect> = {};
      for (const id of pinnedRef.current) {
        const rect = positionsRef.current[id];
        if (rect) retained[id] = rect;
      }
      previousPositions = retained;
    }

    requestID.current++;
    setLayingOut(true);
    workerRef.current?.postMessage(
      {
        revision: requestID.current,
        mode: layoutMode,
        nodes: layoutDescriptor.layoutNodes,
        edges: layoutDescriptor.layoutEdges,
        previous: previousPositions,
        pinned: [...pinnedRef.current],
      },
      { transfer: [] },
    );
  }, [layoutDescriptor, layoutMode, layoutTrigger]);

  // Compute interaction state (hover spotlight, isolation, search spotlight, lens scales).
  const interactionState = useMemo<GraphCanvasInteractionState>(() => {
    let maxSpend = 0;
    let minRecency = Number.POSITIVE_INFINITY;
    let maxRecency = 0;
    for (const vm of nodeViewModels) {
      if (vm.spendAmount !== undefined && vm.spendAmount > maxSpend)
        maxSpend = vm.spendAmount;
      if (vm.recencyMs !== undefined) {
        if (vm.recencyMs < minRecency) minRecency = vm.recencyMs;
        if (vm.recencyMs > maxRecency) maxRecency = vm.recencyMs;
      }
    }

    const activeNodeIds = new Set<string>();
    const activeEdgeIds = new Set<string>();
    let dimOthers = false;

    if (isolatedNodeId) {
      dimOthers = true;
      activeNodeIds.add(isolatedNodeId);
      for (const neighbor of adjacency.get(isolatedNodeId) ?? []) {
        activeNodeIds.add(neighbor);
      }
      for (const edge of edgesByNode.get(isolatedNodeId) ?? []) {
        activeEdgeIds.add(edge.id);
      }
    } else if (highlightedNodes.size > 0 || highlightedEdges.size > 0) {
      dimOthers = true;
      for (const id of highlightedNodes) activeNodeIds.add(id);
      for (const edge of edges) {
        if (highlightedEdges.has(edge.id)) {
          activeEdgeIds.add(edge.id);
          activeNodeIds.add(graphRefKey(edge.source));
          activeNodeIds.add(graphRefKey(edge.target));
        }
      }
    } else if (hoveredNodeId) {
      dimOthers = true;
      activeNodeIds.add(hoveredNodeId);
      for (const neighbor of adjacency.get(hoveredNodeId) ?? []) {
        activeNodeIds.add(neighbor);
      }
      for (const edge of edgesByNode.get(hoveredNodeId) ?? []) {
        activeEdgeIds.add(edge.id);
      }
    } else if (hoveredEdgeId) {
      dimOthers = true;
      activeEdgeIds.add(hoveredEdgeId);
      const edge = edges.find((candidate) => candidate.id === hoveredEdgeId);
      if (edge) {
        activeNodeIds.add(graphRefKey(edge.source));
        activeNodeIds.add(graphRefKey(edge.target));
      }
    }

    return {
      lens: lensMode,
      hoveredNodeId,
      hoveredEdgeId,
      isolatedNodeId,
      highlightedNodeIds: activeNodeIds,
      highlightedEdgeIds: activeEdgeIds,
      dimOthers,
      pathStartKey,
      maxSpend,
      recencyRange: {
        min: Number.isFinite(minRecency) ? minRecency : 0,
        max: maxRecency,
      },
    };
  }, [
    nodeViewModels,
    isolatedNodeId,
    highlightedNodes,
    highlightedEdges,
    hoveredNodeId,
    hoveredEdgeId,
    adjacency,
    edgesByNode,
    edges,
    lensMode,
    pathStartKey,
  ]);

  // Build React Flow nodes (groups first so they sit behind records, zero closures in data!).
  const flowNodes = useMemo<GraphCanvasFlowNode[]>(() => {
    const result: GraphCanvasFlowNode[] = [];

    if (groupingMode !== "none") {
      for (const [groupId, meta] of groupMetadata.entries()) {
        const collapsed = collapsedGroups.has(groupId);
        const frame = groupFrames[groupId];
        if (!frame && !collapsed) continue;
        const pos = frame ?? {
          x: 0,
          y: 0,
          width: GRAPH_CARD_WIDTH,
          height: 56,
        };
        result.push({
          id: groupId,
          type: "group",
          position: { x: pos.x, y: pos.y },
          width: pos.width,
          height: collapsed ? 56 : pos.height,
          draggable: false,
          selectable: false,
          focusable: false,
          zIndex: -10,
          data: {
            id: groupId,
            label: meta.label,
            entityKind: meta.entityKind,
            memberCount: meta.memberCount,
            spendTotal: meta.spendTotal > 0 ? meta.spendTotal : undefined,
            collapsed,
          },
        });
      }
    }

    for (const vm of nodeViewModels) {
      if (vm.groupId && collapsedGroups.has(vm.groupId)) continue;
      const position = positions[vm.key];
      if (!position) continue;
      result.push({
        id: vm.key,
        type: "record",
        position: { x: position.x, y: position.y },
        width: position.width,
        height: position.height,
        selected: vm.key === selected,
        draggable: !locked,
        ariaLabel: `Inspect ${vm.record.label}`,
        data: vm,
      });
    }

    for (const group of groups) {
      const position = positions[group.id];
      if (!position) continue;
      result.push({
        id: group.id,
        type: "branch",
        position: { x: position.x, y: position.y },
        width: position.width,
        height: position.height,
        draggable: !locked,
        selectable: false,
        focusable: false,
        data: {
          key: group.id,
          ownerKey: group.owner,
          owner: group.record,
          branch: group.branch,
          visibleCount: group.count,
          isBusy: busy.has(
            graphBranchKey(group.branch.root, group.branch.relationshipKey),
          ),
        },
      });
    }

    return result;
  }, [
    groupingMode,
    groupMetadata,
    collapsedGroups,
    groupFrames,
    nodeViewModels,
    positions,
    selected,
    locked,
    groups,
    busy,
  ]);

  // Build React Flow edges with parallel multi-edge curvature indexing.
  const flowEdges = useMemo<GraphFlowEdge[]>(() => {
    const branchEdgeOwner = new Map<string, { id: string; owner: string }>();
    for (const group of groups) {
      for (const edgeId of group.branch.edgeIds) {
        if (!branchEdgeOwner.has(edgeId))
          branchEdgeOwner.set(edgeId, { id: group.id, owner: group.owner });
      }
    }

    const mapped = edges.flatMap((edge) => {
      const group = branchEdgeOwner.get(edge.id);
      const from = graphRefKey(edge.source);
      const to = graphRefKey(edge.target);
      const source = group?.owner === from ? group.id : from;
      const target = group?.owner === to ? group.id : to;
      if (!positions[source] || !positions[target]) return [];
      return [{ edge, source, target }];
    });

    const pairBuckets = new Map<string, number[]>();
    mapped.forEach((item, index) => {
      const key = pairKey(item.source, item.target);
      const bucket = pairBuckets.get(key);
      if (bucket) bucket.push(index);
      else pairBuckets.set(key, [index]);
    });

    const relationshipEdges: GraphFlowEdge[] = mapped.map(
      ({ edge, source, target }, index) => {
        const bucket = pairBuckets.get(pairKey(source, target)) ?? [index];
        const slot = bucket.indexOf(index);
        const parallelCount = bucket.length;
        const parallelIndex = slot - (parallelCount - 1) / 2;
        const handles = edgeHandles(positions[source], positions[target]);
        const isDerived = edge.provenance.some(
          (entry) => entry.startsWith("derived:") || entry.startsWith("query:"),
        );
        return {
          id: edge.id,
          source,
          target,
          type: "relationship",
          ...handles,
          selected: edge.id === selectedEdge,
          ariaLabel: edge.label,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
          },
          data: {
            id: edge.id,
            edge,
            source,
            target,
            parallelIndex,
            parallelCount,
            pathStep: pathEdgeSteps?.get(edge.id),
            isDerived,
          },
        };
      },
    );

    const stemEdges: GraphFlowEdge[] = groups.flatMap((group) => {
      if (!positions[group.owner] || !positions[group.id]) return [];
      const handles = edgeHandles(positions[group.owner], positions[group.id]);
      const syntheticEdge: EntityGraphEdge = {
        id: `stem:${group.id}`,
        source: group.branch.root,
        target: group.branch.root,
        relationshipKey: group.branch.relationshipKey,
        label: group.branch.label,
        sourceKey: "stem",
        provenance: [],
      };
      return [
        {
          id: `stem:${group.id}`,
          source: group.owner,
          target: group.id,
          type: "relationship",
          ...handles,
          selectable: false,
          focusable: false,
          data: {
            id: `stem:${group.id}`,
            edge: syntheticEdge,
            source: group.owner,
            target: group.id,
            parallelIndex: 0,
            parallelCount: 1,
            isDerived: false,
            isStem: true,
          },
        },
      ];
    });

    return [...relationshipEdges, ...stemEdges];
  }, [edges, groups, positions, selectedEdge, pathEdgeSteps]);

  // Camera navigation helpers.
  const centerSelection = useCallback(() => {
    const rect = positionsRef.current[selected];
    if (rect) {
      void flowRef.current?.setCenter(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        {
          zoom: Math.max(0.95, flowRef.current.getZoom()),
          duration: 240,
        },
      );
    }
  }, [selected]);

  const fitFocus = useCallback(() => {
    void flowRef.current?.fitView({
      padding: 0.14,
      minZoom: MIN_FOCUS_ZOOM,
      maxZoom: 1.05,
      duration: 240,
      nodes: flowNodes.filter(
        (node) =>
          node.id === rootKey ||
          groups.some(
            (group) => group.id === node.id && group.owner === rootKey,
          ) ||
          anchors.get(node.id) === rootKey,
      ),
    });
  }, [flowNodes, rootKey, groups, anchors]);

  const fitAll = useCallback(() => {
    void flowRef.current?.fitView({
      padding: 0.12,
      minZoom: MIN_ZOOM,
      maxZoom: 1.1,
      duration: 260,
    });
  }, []);

  const zoomTo = useCallback((zoom: number) => {
    void flowRef.current?.zoomTo(zoom, { duration: 180 });
  }, []);

  const centerRef = useRef(centerSelection);
  centerRef.current = centerSelection;
  const fitFocusRef = useRef(fitFocus);
  fitFocusRef.current = fitFocus;

  useEffect(() => {
    if (reveal) centerRef.current();
  }, [reveal]);

  useEffect(() => {
    if (needsInitialCenter.current && positions[selected] && flowRef.current) {
      const frame = requestAnimationFrame(() => {
        fitFocusRef.current();
        needsInitialCenter.current = false;
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [positions, selected]);

  // Layout / pinning / undo-redo handlers.
  const handleReorganize = useCallback(
    (nextMode?: GraphLayoutMode) => {
      pushHistory({
        positions: { ...positionsRef.current },
        pinned: [...pinnedRef.current],
      });
      clearUnpinnedOnNextLayoutRef.current = true;
      if (nextMode) {
        setLayoutMode(nextMode);
        camera.layoutMode = nextMode;
      }
      triggerAnimation();
      setLayoutTrigger((n) => n + 1);
    },
    [pushHistory, camera, triggerAnimation],
  );

  const handleClearPins = useCallback(() => {
    if (pinnedRef.current.size === 0) return;
    pushHistory({
      positions: { ...positionsRef.current },
      pinned: [...pinnedRef.current],
    });
    const empty = new Set<string>();
    setPinnedSet(empty);
    pinnedRef.current = empty;
    camera.pinned = [];
    clearUnpinnedOnNextLayoutRef.current = true;
    triggerAnimation();
    setLayoutTrigger((n) => n + 1);
  }, [pushHistory, camera, triggerAnimation]);

  const handleTogglePin = useCallback(
    (key: string) => {
      setPinnedSet((old) => {
        const next = new Set(old);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        camera.pinned = [...next];
        return next;
      });
    },
    [camera],
  );

  const handleUndo = useCallback(() => {
    setHistoryState((old) => {
      const previous = old.past[old.past.length - 1];
      if (!previous) return old;
      const current: PositionSnapshot = {
        positions: { ...positionsRef.current },
        pinned: [...pinnedRef.current],
      };
      setPositions(previous.positions);
      camera.positions = previous.positions;
      const nextPinned = new Set(previous.pinned);
      setPinnedSet(nextPinned);
      camera.pinned = previous.pinned;
      triggerAnimation();
      return {
        past: old.past.slice(0, -1),
        future: [current, ...old.future.slice(0, MAX_HISTORY_ENTRIES - 1)],
      };
    });
  }, [camera, triggerAnimation]);

  const handleRedo = useCallback(() => {
    setHistoryState((old) => {
      const next = old.future[0];
      if (!next) return old;
      const current: PositionSnapshot = {
        positions: { ...positionsRef.current },
        pinned: [...pinnedRef.current],
      };
      setPositions(next.positions);
      camera.positions = next.positions;
      const nextPinned = new Set(next.pinned);
      setPinnedSet(nextPinned);
      camera.pinned = next.pinned;
      triggerAnimation();
      return {
        past: [...old.past.slice(-(MAX_HISTORY_ENTRIES - 1)), current],
        future: old.future.slice(1),
      };
    });
  }, [camera, triggerAnimation]);

  const handleExportSvg = useCallback(() => {
    const svg = containerRef.current?.querySelector("svg.react-flow__edges");
    if (!svg) return;
    const serialized = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([serialized], {
      type: "image/svg+xml;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `cubby-graph-${root.entityId}.svg`;
    link.click();
    URL.revokeObjectURL(url);
  }, [root.entityId]);

  // Apply drag position updates smoothly and pin dragged nodes on drag stop.
  const handleNodesChange = useCallback(
    (changes: NodeChange<GraphCanvasFlowNode>[]) => {
      let positionsChanged = false;
      const updated = { ...positionsRef.current };
      for (const change of changes) {
        if (change.type === "select" && change.selected) {
          if (change.id !== selected && !change.id.startsWith("branch:")) {
            onSelect(change.id);
          }
        } else if (change.type === "position" && change.position) {
          const existing = updated[change.id];
          if (existing) {
            updated[change.id] = {
              ...existing,
              x: change.position.x,
              y: change.position.y,
            };
            positionsChanged = true;
          }
        }
      }
      if (positionsChanged) {
        positionsRef.current = updated;
        camera.positions = updated;
        setPositions(updated);
      }
    },
    [selected, onSelect, camera],
  );

  // Dragging a connection line between any two nodes finds the shortest path between them!
  const handleConnect = useCallback(
    (connection: Connection) => {
      if (
        connection.source &&
        connection.target &&
        connection.source !== connection.target &&
        !connection.source.startsWith("branch:") &&
        !connection.target.startsWith("branch:")
      ) {
        onFindPath?.(connection.source, connection.target);
      }
    },
    [onFindPath],
  );

  // Keyboard shortcuts (Space temporary pan, V select, H pan, F fit, C center, E expand, L cycle layout, Esc clear).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.code === "Space" && !event.repeat) {
        setSpacePanning(true);
        return;
      }
      if (event.metaKey || event.ctrlKey) {
        if (event.key.toLowerCase() === "z") {
          event.preventDefault();
          if (event.shiftKey) handleRedo();
          else handleUndo();
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "v") setToolMode("select");
      else if (key === "h") setToolMode("pan");
      else if (key === "f") fitAll();
      else if (key === "c") centerSelection();
      else if (key === "l") {
        const order: readonly GraphLayoutMode[] = [
          "layered",
          "radial",
          "cluster",
        ];
        const next =
          order[(order.indexOf(layoutMode) + 1) % order.length] ?? "layered";
        handleReorganize(next);
      } else if (key === "e") {
        const current = nodesByKey.get(selected);
        if (current) onExpandNode?.(current);
      } else if (event.key === "Escape") {
        setIsolatedNodeId(undefined);
        onSelectEdge(undefined);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    fitAll,
    centerSelection,
    layoutMode,
    handleReorganize,
    handleUndo,
    handleRedo,
    nodesByKey,
    selected,
    onExpandNode,
    onSelectEdge,
  ]);

  const actions = useMemo<GraphCanvasActions>(
    () => ({
      onSelectNode: (key, center) => {
        if (pathStartKey && key !== pathStartKey) {
          onFindPath?.(pathStartKey, key);
          return;
        }
        onSelect(key, center);
      },
      onSelectEdge,
      onHoverNode: setHoveredNodeId,
      onHoverEdge: setHoveredEdgeId,
      onExpandNode: (ref) => onExpandNode?.(ref),
      onIsolateNode: (key) => setIsolatedNodeId(key),
      onStartPathFrom: (key) => onStartPathFrom?.(key),
      onTogglePinNode: handleTogglePin,
      onToggleBranch: (branch) => onToggleBranch?.(branch),
      onMoreBranch: (branch) => onMoreBranch?.(branch),
      onToggleGroupCollapse: (groupId) => {
        setCollapsedGroups((old) => {
          const next = new Set(old);
          if (next.has(groupId)) next.delete(groupId);
          else next.add(groupId);
          return next;
        });
        triggerAnimation();
      },
      onReRoot: (ref) => onReRoot?.(ref),
    }),
    [
      pathStartKey,
      onFindPath,
      onSelect,
      onSelectEdge,
      onExpandNode,
      onStartPathFrom,
      handleTogglePin,
      onToggleBranch,
      onMoreBranch,
      triggerAnimation,
      onReRoot,
    ],
  );

  const effectivePanMode = toolMode === "pan" || spacePanning;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <section
        ref={containerRef}
        className="graph-map @container min-h-0 flex-1"
        data-full-bleed={fullBleed}
        data-animating={animating}
        data-path-mode={Boolean(pathStartKey)}
        aria-label="Relationship graph"
      >
        <GraphCanvasProvider actions={actions} interaction={interactionState}>
          <ReactFlow<GraphCanvasFlowNode, GraphFlowEdge>
            className={cn(
              "opacity-0 transition-opacity duration-200 ease-out data-[ready=true]:opacity-100 motion-reduce:transition-none",
            )}
            data-ready={ready}
            colorMode={colorScheme}
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={GRAPH_NODE_TYPES}
            edgeTypes={GRAPH_EDGE_TYPES}
            onInit={(instance) => {
              flowRef.current = instance;
            }}
            onNodeClick={(_, node) => {
              if (node.type === "record") {
                if (pathStartKey && node.id !== pathStartKey) {
                  onFindPath?.(pathStartKey, node.id);
                } else {
                  onSelect(node.id);
                }
              }
            }}
            onNodeDragStart={() => {
              dragStartSnapshotRef.current = {
                positions: { ...positionsRef.current },
                pinned: [...pinnedRef.current],
              };
            }}
            onNodeDragStop={(_, node) => {
              if (dragStartSnapshotRef.current) {
                pushHistory(dragStartSnapshotRef.current);
                dragStartSnapshotRef.current = null;
              }
              if (node.type === "record" || node.type === "branch") {
                setPinnedSet((old) => {
                  if (old.has(node.id)) return old;
                  const next = new Set(old).add(node.id);
                  camera.pinned = [...next];
                  return next;
                });
              }
            }}
            onNodesChange={handleNodesChange}
            onEdgeClick={(_, edge) => {
              if (!edge.id.startsWith("stem:")) onSelectEdge(edge.id);
            }}
            onEdgesChange={(changes) => {
              const selection = changes.find(
                (change) => change.type === "select" && change.selected,
              );
              if (selection?.type === "select") onSelectEdge(selection.id);
            }}
            onConnect={handleConnect}
            onSelectionChange={({ nodes: selectedFlowNodes }) => {
              const recordIds = selectedFlowNodes
                .filter((item) => item.type === "record")
                .map((item) => item.id);
              onSelectionChangeNodes?.(recordIds);
            }}
            onPaneClick={() => {
              setIsolatedNodeId(undefined);
              onSelectEdge(undefined);
            }}
            nodesDraggable={!locked}
            nodesConnectable={!locked}
            edgesReconnectable={false}
            deleteKeyCode={null}
            onlyRenderVisibleElements
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            defaultViewport={camera.viewport ?? DEFAULT_VIEWPORT}
            onMoveEnd={(_, viewport) => {
              camera.viewport = viewport;
            }}
            panOnDrag={effectivePanMode ? true : [1, 2]}
            selectionOnDrag={!effectivePanMode}
            selectionMode={SelectionMode.Partial}
            zoomOnScroll
            zoomOnPinch
            zoomOnDoubleClick={false}
            fitView={false}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} />
            <GraphCanvasDock
              toolMode={effectivePanMode ? "pan" : "select"}
              onToolModeChange={setToolMode}
              layoutMode={layoutMode}
              onLayoutModeChange={(mode) => handleReorganize(mode)}
              groupingMode={groupingMode}
              onGroupingModeChange={(mode) => {
                setGroupingMode(mode);
                setCollapsedGroups(new Set());
                triggerAnimation();
                setLayoutTrigger((n) => n + 1);
              }}
              lensMode={lensMode}
              onLensModeChange={setLensMode}
              locked={locked}
              onToggleLock={() => setLocked((value) => !value)}
              showMiniMap={showMiniMap}
              onToggleMiniMap={() => setShowMiniMap((value) => !value)}
              canUndo={historyState.past.length > 0}
              canRedo={historyState.future.length > 0}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onZoomIn={() => void flowRef.current?.zoomIn({ duration: 160 })}
              onZoomOut={() => void flowRef.current?.zoomOut({ duration: 160 })}
              onZoomTo={zoomTo}
              onFitAll={fitAll}
              onFitFocus={fitFocus}
              onCenterSelection={centerSelection}
              onReorganize={() => handleReorganize()}
              onClearPins={handleClearPins}
              pinnedCount={pinnedSet.size}
              showSiblings={showSiblings}
              onToggleSiblings={onToggleSiblings}
              onCollapseAll={onCollapseAll}
              onExportSvg={handleExportSvg}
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
        </GraphCanvasProvider>
        {layingOut ? (
          <output className="sr-only">Placing new records…</output>
        ) : null}
      </section>
      {error !== null && (
        <ErrorDisplay
          error={error}
          title="the relationship graph layout"
          onRetry={() => setLayoutTrigger((old) => old + 1)}
        />
      )}
    </div>
  );
}
