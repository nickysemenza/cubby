import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphEdge,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import { round2 } from "@cubby/schemas/values/money";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import {
  type Connection,
  MarkerType,
  type NodeChangeset,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";

import {
  entityPreviewFacts,
  renderCompactFieldValue,
} from "~/entity/display/entity-display";
import {
  entities,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { toggleInSet } from "~/lib/toggle-in-set";
import {
  edgeHandlesBetween,
  parallelEdgeSlots,
} from "~/ui/data-ink/graph-flow-primitives";
import { buildUndirectedAdjacency } from "~/ui/data-ink/graph-layout-geometry";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineLoadFailure } from "~/ui/primitives/error-display";

import { graphBranchKey, graphRefKey } from "./entity-graph-state";
import {
  FlowStudioShell,
  useFlowStudioKeyboard,
} from "./flow/flow-studio-shell";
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
  graphGroupFrame,
  type GraphMapRect,
} from "./graph-map-layout";
import { graphBranchCount } from "./graph-map-state";
import { graphMapSvg } from "./graph-map-svg";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;
const MIN_FOCUS_ZOOM = 0.65;
const BRANCH_NODE_HEIGHT = 76;
const MAX_HISTORY_ENTRIES = 30;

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
  mode: GraphLayoutMode;
}

export interface GraphMapControls {
  togglePin: (key: string) => void;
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

export function useLayoutAnimationTimer() {
  const [animating, setAnimating] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerAnimation = useCallback(() => {
    setAnimating(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setAnimating(false);
      timerRef.current = null;
    }, 280);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return { animating, triggerAnimation };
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
  onCameraChange,
  branches = EMPTY_BRANCHES,
  counts = EMPTY_COUNTS,
  busy = EMPTY_BUSY,
  expanded = EMPTY_EXPANDED,
  onExpandNode,
  onReRoot,
  onFindPath,
  pathStartKey,
  onStartPathFrom,
  selectionKeys = EMPTY_STRING_SET,
  onSelectionChangeNodes,
  controlsRef,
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
  onCameraChange: (change: Partial<GraphMapCamera>) => void;
  branches?: EntityGraphBranch[];
  counts?: ReadonlyMap<string, number>;
  busy?: ReadonlySet<string>;
  expanded?: ReadonlySet<string>;
  onExpandNode?: (ref: EntityRef) => void;
  onReRoot?: (ref: EntityRef) => void;
  onFindPath?: (startKey: string, targetKey: string) => void;
  pathStartKey?: string;
  onStartPathFrom?: (key: string) => void;
  selectionKeys?: ReadonlySet<string>;
  onSelectionChangeNodes?: (keys: string[]) => void;
  controlsRef?: Ref<GraphMapControls>;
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
  const queryClient = useQueryClient();

  const [positions, setPositions] = useState<Record<string, GraphMapRect>>(
    camera.positions,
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

  const [locked, setLocked] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState(true);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | undefined>();
  const [isolatedNodeId, setIsolatedNodeId] = useState<string | undefined>();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const { animating, triggerAnimation } = useLayoutAnimationTimer();
  const [ready, setReady] = useState(
    () => Object.keys(camera.positions).length > 0,
  );
  const [layoutTrigger, setLayoutTrigger] = useState(0);
  const [workerAttempt, setWorkerAttempt] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [layingOut, setLayingOut] = useState(false);

  // Undo/redo stack for drag/pin/reorganize operations.
  const [historyState, setHistoryState] = useState<{
    past: PositionSnapshot[];
    future: PositionSnapshot[];
  }>({ past: [], future: [] });

  const selectionKeysRef = useRef(selectionKeys);
  selectionKeysRef.current = selectionKeys;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const pinnedRef = useRef(pinnedSet);
  pinnedRef.current = pinnedSet;
  const clearUnpinnedOnNextLayoutRef = useRef(false);

  // State, not a ref: React can re-run the worker effect (for example when a
  // Suspense boundary reveals again), and the replacement worker must get the
  // current layout job even though the layout signature did not change.
  const [layoutWorker, setLayoutWorker] = useState<Worker | null>(null);
  const requestID = useRef(0);
  const pendingLayout = useRef(false);
  const skipRestoredLayout = useRef(false);
  const layoutModeRef = useRef(layoutMode);
  layoutModeRef.current = layoutMode;
  const flowRef = useRef<ReactFlowInstance<
    GraphCanvasFlowNode,
    GraphFlowEdge
  > | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const needsInitialCenter = useRef(Object.keys(camera.positions).length === 0);
  const layoutDeferredForDrag = useRef(false);
  const dragStartSnapshotRef = useRef<PositionSnapshot | null>(null);

  const pushHistory = useCallback((snapshot: PositionSnapshot) => {
    setHistoryState((old) => ({
      past: [...old.past.slice(-(MAX_HISTORY_ENTRIES - 1)), snapshot],
      future: [],
    }));
  }, []);

  // Pre-load entity metadata ONCE per unique entityKind instead of Suspense per node.
  const uniqueEntityKinds = useMemo(
    () => [...new Set(nodes.map((node) => node.entityKind))].sort(),
    [nodes],
  );
  const metadataByKind = useQueries({
    queries: uniqueEntityKinds.map((kind) => entityMetadataQueryOptions(kind)),
    combine: (results) =>
      Object.fromEntries(
        results.flatMap(({ data }) =>
          data ? [[data.primary.entity, data.primary] as const] : [],
        ),
      ),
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
    const endpoints = edges.map(
      (edge) => [graphRefKey(edge.source), graphRefKey(edge.target)] as const,
    );
    const neighbors = buildUndirectedAdjacency(nodesByKey.keys(), endpoints);
    for (const [source, target] of endpoints) {
      if (source === target) neighbors.get(source)?.add(source);
    }
    return neighbors;
  }, [edges, nodesByKey]);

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
      if (
        !nodesByKey.has(owner) ||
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
        spendTotal?: number;
      }
    >();

    const viewModels: GraphNodeViewModel[] = nodes.map((record) => {
      const key = graphRefKey(record);
      const meta = metadataByKind[record.entityKind];
      let chip: GraphNodeViewModel["chip"];
      let facts: GraphPrecomputedFact[];
      if (meta) {
        try {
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
        };
        entry.memberCount += 1;
        if (spendAmount !== undefined) {
          entry.spendTotal = (entry.spendTotal ?? 0) + spendAmount;
        }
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
    metadataByKind,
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

  // Reuse the worker across layouts and replace it after a failed attempt.
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(
        new URL("./graph-map-layout.worker.ts", import.meta.url),
        { type: "module" },
      );
    } catch (err) {
      setError(err);
      setLayingOut(false);
      return;
    }
    // A replaced worker can still deliver a reply or an error event before it
    // terminates; ignore both once cleanup has run.
    let active = true;
    setLayoutWorker(worker);
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (!active) return;
      const result = graphMapLayoutOutputSchema.safeParse(event.data);
      if (!pendingLayout.current) return;
      if (!result.success) {
        pendingLayout.current = false;
        setLayingOut(false);
        setError(result.error);
        return;
      }
      if (result.data.revision !== requestID.current) return;
      pendingLayout.current = false;
      positionsRef.current = result.data.positions;
      setPositions(result.data.positions);
      setGroupFrames((old) => ({ ...old, ...result.data.groupFrames }));
      onCameraChange({ positions: result.data.positions });
      setLayingOut(false);
      setError(null);
      setReady(true);
    });
    worker.addEventListener("error", (event) => {
      if (!active) return;
      pendingLayout.current = false;
      setError(
        event.error ?? new Error(event.message || "Graph layout worker failed"),
      );
      setLayingOut(false);
    });
    return () => {
      active = false;
      worker.terminate();
      setLayoutWorker(null);
    };
  }, [onCameraChange, workerAttempt]);

  // Memoized layout descriptor (avoids JSON.stringify on every unrelated render).
  const layoutDescriptor = useMemo(() => {
    const branchMemberOwner = new Map<string, { owner: string; id: string }>();
    for (const group of groups) {
      for (const item of group.branch.items) {
        const key = graphRefKey(item);
        if (!branchMemberOwner.has(key)) branchMemberOwner.set(key, group);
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
        const { owner, id: groupId } = branchOwner;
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
      JSON.stringify(layoutEdges),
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

  const lastPostedRef = useRef<{
    worker: Worker;
    signature: string;
    trigger: number;
  } | null>(null);

  useEffect(() => {
    if (!layoutWorker) return;
    const last = lastPostedRef.current;
    if (
      last?.worker === layoutWorker &&
      last.signature === layoutDescriptor.signature &&
      last.trigger === layoutTrigger
    )
      return;
    if (dragStartSnapshotRef.current) {
      layoutDeferredForDrag.current = true;
      return;
    }
    lastPostedRef.current = {
      worker: layoutWorker,
      signature: layoutDescriptor.signature,
      trigger: layoutTrigger,
    };

    if (skipRestoredLayout.current) {
      skipRestoredLayout.current = false;
      return;
    }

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
    pendingLayout.current = true;
    setLayingOut(true);
    setError(null);
    /* oxlint-disable unicorn/require-post-message-target-origin -- Dedicated workers do not accept a Window target origin. */
    layoutWorker.postMessage({
      revision: requestID.current,
      mode: layoutMode,
      nodes: layoutDescriptor.layoutNodes,
      edges: layoutDescriptor.layoutEdges,
      previous: previousPositions,
      pinned: [...pinnedRef.current],
    });
    /* oxlint-enable unicorn/require-post-message-target-origin */
  }, [layoutDescriptor, layoutMode, layoutTrigger, layoutWorker]);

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

    const highlightNeighborhood = (key: string) => {
      dimOthers = true;
      activeNodeIds.add(key);
      for (const neighbor of adjacency.get(key) ?? []) {
        activeNodeIds.add(neighbor);
      }
      for (const edge of edgesByNode.get(key) ?? []) {
        activeEdgeIds.add(edge.id);
      }
    };

    if (isolatedNodeId) {
      highlightNeighborhood(isolatedNodeId);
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
      highlightNeighborhood(hoveredNodeId);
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
      focusedNodeId: selected,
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
    selected,
    pathStartKey,
  ]);

  // Build React Flow nodes (groups first so they sit behind records, zero closures in data!).
  const flowNodes = useMemo<GraphCanvasFlowNode[]>(() => {
    const result: GraphCanvasFlowNode[] = [];

    if (groupingMode !== "none") {
      for (const [groupId, meta] of groupMetadata.entries()) {
        const collapsed = collapsedGroups.has(groupId);
        const frame = collapsed
          ? groupFrames[groupId]
          : graphGroupFrame(
              nodeViewModels
                .filter((vm) => vm.groupId === groupId)
                .map((vm) => vm.key),
              positions,
            );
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
            spendTotal:
              meta.spendTotal === undefined
                ? undefined
                : round2(meta.spendTotal),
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
        selected: selectionKeys.has(vm.key),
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
    selectionKeys,
    locked,
    groups,
    busy,
  ]);

  // Build React Flow edges with parallel multi-edge curvature indexing.
  const flowEdges = useMemo<GraphFlowEdge[]>(() => {
    const renderedNodeIds = new Set(flowNodes.map((node) => node.id));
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
      if (!renderedNodeIds.has(source) || !renderedNodeIds.has(target))
        return [];
      return [{ edge, source, target }];
    });

    const slots = parallelEdgeSlots(mapped);

    const relationshipEdges: GraphFlowEdge[] = mapped.map(
      ({ edge, source, target }, index) => {
        const { parallelIndex, parallelCount } = slots[index]!;
        const handles = edgeHandlesBetween(
          positions[source],
          positions[target],
          GRAPH_CARD_WIDTH,
          GRAPH_CARD_HEIGHT,
        );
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
            label: edge.label,
            parallelIndex,
            parallelCount,
            pathStep: pathEdgeSteps?.get(edge.id),
            isDerived,
          },
        };
      },
    );

    const stemEdges: GraphFlowEdge[] = groups.flatMap((group) => {
      if (!renderedNodeIds.has(group.owner) || !renderedNodeIds.has(group.id))
        return [];
      const handles = edgeHandlesBetween(
        positions[group.owner],
        positions[group.id],
        GRAPH_CARD_WIDTH,
        GRAPH_CARD_HEIGHT,
      );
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
            label: group.branch.label,
            parallelIndex: 0,
            parallelCount: 1,
            isDerived: false,
            isStem: true,
          },
        },
      ];
    });

    return [...relationshipEdges, ...stemEdges];
  }, [edges, groups, positions, selectedEdge, pathEdgeSteps, flowNodes]);

  // Camera navigation helpers.
  const reducedMotion = () =>
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const centerSelection = useCallback(() => {
    const rect = positionsRef.current[selected];
    if (rect) {
      void flowRef.current?.setCenter(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        {
          zoom: Math.max(0.95, flowRef.current.getZoom()),
          duration: reducedMotion() ? 0 : 240,
        },
      );
    }
  }, [selected]);

  const fitFocus = useCallback(() => {
    void flowRef.current?.fitView({
      padding: "6.14%",
      minZoom: MIN_FOCUS_ZOOM,
      maxZoom: 1.05,
      duration: reducedMotion() ? 0 : 240,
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
      padding: "5.36%",
      minZoom: MIN_ZOOM,
      maxZoom: 1.1,
      duration: reducedMotion() ? 0 : 260,
    });
  }, []);

  const zoomTo = useCallback((zoom: number) => {
    void flowRef.current?.zoomTo(zoom, { duration: reducedMotion() ? 0 : 180 });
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

  const snapshot = useCallback(
    (): PositionSnapshot => ({
      positions: positionsRef.current,
      pinned: [...pinnedRef.current],
      mode: layoutModeRef.current,
    }),
    [],
  );

  const updatePins = useCallback(
    (next: Set<string>) => {
      pinnedRef.current = next;
      setPinnedSet(next);
      onCameraChange({ pinned: [...next] });
    },
    [onCameraChange],
  );

  const invalidateLayout = useCallback(() => {
    requestID.current++;
    pendingLayout.current = false;
    setLayingOut(false);
  }, []);

  const handleReorganize = useCallback(
    (nextMode?: GraphLayoutMode) => {
      pushHistory(snapshot());
      invalidateLayout();
      clearUnpinnedOnNextLayoutRef.current = true;
      if (nextMode) {
        layoutModeRef.current = nextMode;
        setLayoutMode(nextMode);
        onCameraChange({ layoutMode: nextMode });
      }
      triggerAnimation();
      setLayoutTrigger((n) => n + 1);
    },
    [pushHistory, snapshot, invalidateLayout, onCameraChange, triggerAnimation],
  );

  const handleClearPins = useCallback(() => {
    if (pinnedRef.current.size === 0) return;
    handleReorganize();
    updatePins(new Set());
  }, [handleReorganize, updatePins]);

  const handleTogglePin = useCallback(
    (key: string) => {
      pushHistory(snapshot());
      updatePins(toggleInSet(pinnedRef.current, key));
      if (pendingLayout.current) {
        invalidateLayout();
        setLayoutTrigger((n) => n + 1);
      }
    },
    [pushHistory, snapshot, updatePins, invalidateLayout],
  );

  useImperativeHandle(controlsRef, () => ({ togglePin: handleTogglePin }), [
    handleTogglePin,
  ]);

  const restore = (entry: PositionSnapshot) => {
    invalidateLayout();
    clearUnpinnedOnNextLayoutRef.current = false;
    positionsRef.current = entry.positions;
    setPositions(entry.positions);
    onCameraChange({ positions: entry.positions });
    updatePins(new Set(entry.pinned));
    if (entry.mode !== layoutModeRef.current) {
      skipRestoredLayout.current = true;
      layoutModeRef.current = entry.mode;
      setLayoutMode(entry.mode);
      onCameraChange({ layoutMode: entry.mode });
    }
    triggerAnimation();
  };

  const handleUndo = () => {
    const previous = historyState.past.at(-1);
    if (!previous) return;
    const current = snapshot();
    restore(previous);
    setHistoryState({
      past: historyState.past.slice(0, -1),
      future: [
        current,
        ...historyState.future.slice(0, MAX_HISTORY_ENTRIES - 1),
      ],
    });
  };

  const handleRedo = () => {
    const next = historyState.future[0];
    if (!next) return;
    const current = snapshot();
    restore(next);
    setHistoryState({
      past: [...historyState.past.slice(-(MAX_HISTORY_ENTRIES - 1)), current],
      future: historyState.future.slice(1),
    });
  };

  const handleExportSvg = () => {
    try {
      const blob = new Blob([graphMapSvg(flowNodes, flowEdges)], {
        type: "image/svg+xml;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `cubby-graph-${root.entityId}.svg`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      showErrorToast(error, "Export relationship graph");
    }
  };

  // Apply drag position updates smoothly and pin dragged nodes on drag stop.
  const handleNodesChange = useCallback(
    (changes: NodeChangeset<GraphCanvasFlowNode>) => {
      let positionsChanged = false;
      let selectionChanged = false;
      const nextSelection = new Set(selectionKeysRef.current);
      const updated = { ...positionsRef.current };
      for (const change of changes) {
        if (
          change.type === "select" &&
          !pathStartKey &&
          nodesByKey.has(change.id)
        ) {
          if (change.selected) nextSelection.add(change.id);
          else nextSelection.delete(change.id);
          selectionChanged = true;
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
      if (selectionChanged) {
        selectionKeysRef.current = nextSelection;
        onSelectionChangeNodes?.([...nextSelection]);
      }
      if (positionsChanged) {
        if (pendingLayout.current) {
          invalidateLayout();
          setLayoutTrigger((n) => n + 1);
        }
        positionsRef.current = updated;
        onCameraChange({ positions: updated });
        setPositions(updated);
      }
    },
    [
      onCameraChange,
      pathStartKey,
      nodesByKey,
      onSelectionChangeNodes,
      invalidateLayout,
    ],
  );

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

  // Studio keys (V, H, Space, F, Esc) plus graph keys: C center, E expand, L cycle layout, Cmd/Ctrl+Z undo/redo.
  const zoomIn = () =>
    void flowRef.current?.zoomIn({ duration: reducedMotion() ? 0 : 160 });
  const zoomOut = () =>
    void flowRef.current?.zoomOut({ duration: reducedMotion() ? 0 : 160 });
  const { setToolMode, panMode } = useFlowStudioKeyboard({
    containerRef,
    onFitView: fitFocus,
    onEscape: () => {
      setIsolatedNodeId(undefined);
      onSelectEdge(undefined);
    },
    onShortcut: (event) => {
      const key = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
        if (
          key === "z" &&
          (event.shiftKey ? historyState.future : historyState.past).length > 0
        ) {
          event.preventDefault();
          if (event.shiftKey) handleRedo();
          else handleUndo();
        }
        return;
      }
      if (key === "c") centerSelection();
      else if (key === "0") fitAll();
      else if (key === "1") zoomTo(1);
      else if (key === "+" || key === "=") zoomIn();
      else if (key === "-") zoomOut();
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
      }
    },
  });

  const activateRecord = (key: string) => {
    if (pathStartKey && key !== pathStartKey) onFindPath?.(pathStartKey, key);
    else onSelect(key);
  };

  const actions = useMemo<GraphCanvasActions>(
    () => ({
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
        if (!collapsedGroups.has(groupId)) {
          const frame = graphGroupFrame(
            nodeViewModels
              .filter((vm) => vm.groupId === groupId)
              .map((vm) => vm.key),
            positionsRef.current,
          );
          if (frame) setGroupFrames((old) => ({ ...old, [groupId]: frame }));
        }
        setCollapsedGroups((old) => toggleInSet(old, groupId));
        triggerAnimation();
      },
      onReRoot: (ref) => onReRoot?.(ref),
    }),
    [
      onSelectEdge,
      onExpandNode,
      onStartPathFrom,
      handleTogglePin,
      onToggleBranch,
      onMoreBranch,
      collapsedGroups,
      nodeViewModels,
      triggerAnimation,
      onReRoot,
    ],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <GraphCanvasProvider actions={actions} interaction={interactionState}>
        <FlowStudioShell<GraphCanvasFlowNode, GraphFlowEdge>
          className="min-h-0 flex-1"
          canvasLabel="Relationship graph"
          canvasRef={containerRef}
          canvasAttributes={{
            "data-animating": animating,
            "data-path-mode": Boolean(pathStartKey),
          }}
          fullBleed={fullBleed}
          ready={ready}
          panMode={panMode}
          showMiniMap={showMiniMap}
          miniMapNodeColor={minimapNodeColor}
          statusMessage={layingOut ? "Placing new records…" : undefined}
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={GRAPH_NODE_TYPES}
          edgeTypes={GRAPH_EDGE_TYPES}
          onInit={(instance) => {
            flowRef.current = instance;
          }}
          onNodeClick={(_, node) => {
            if (node.type === "record") activateRecord(node.id);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.target instanceof HTMLElement))
              return;
            if (!event.target.classList.contains("react-flow__node")) return;
            const key = event.target.dataset.id;
            if (key && nodesByKey.has(key)) activateRecord(key);
          }}
          onNodeDragStart={() => {
            dragStartSnapshotRef.current = snapshot();
            if (pendingLayout.current) {
              invalidateLayout();
              layoutDeferredForDrag.current = true;
            }
          }}
          onNodeDragStop={(_, node) => {
            if (dragStartSnapshotRef.current) {
              pushHistory(dragStartSnapshotRef.current);
              dragStartSnapshotRef.current = null;
            }
            if (node.type === "record" || node.type === "branch") {
              updatePins(new Set(pinnedRef.current).add(node.id));
            }
            if (layoutDeferredForDrag.current) {
              layoutDeferredForDrag.current = false;
              setLayoutTrigger((n) => n + 1);
            }
          }}
          onNodesChange={handleNodesChange}
          onEdgeClick={(_, edge) => {
            if (!edge.id.startsWith("stem:")) onSelectEdge(edge.id);
          }}
          onEdgesChange={(changes) => {
            const selection = changes
              .getByType("select")
              .find((change) => change.selected);
            if (selection) onSelectEdge(selection.id);
          }}
          onConnect={handleConnect}
          onPaneClick={() => {
            containerRef.current?.focus({ preventScroll: true });
            setIsolatedNodeId(undefined);
            onSelectEdge(undefined);
          }}
          nodesDraggable={!locked}
          nodesConnectable={!locked}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          defaultViewport={camera.viewport}
          onMoveEnd={(_, viewport) => onCameraChange({ viewport })}
        >
          <GraphCanvasDock
            toolMode={panMode ? "pan" : "select"}
            onToolModeChange={setToolMode}
            layoutMode={layoutMode}
            onLayoutModeChange={(mode) => handleReorganize(mode)}
            groupingMode={groupingMode}
            onGroupingModeChange={(mode) => {
              if (mode === groupingMode) return;
              clearUnpinnedOnNextLayoutRef.current = true;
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
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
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
        </FlowStudioShell>
      </GraphCanvasProvider>
      {error !== null && (
        <InlineLoadFailure
          error={error}
          title="the relationship graph layout"
          onRetry={() => setWorkerAttempt((old) => old + 1)}
        />
      )}
    </div>
  );
}
