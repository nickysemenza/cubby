import { type ReactFlowState, useStore } from "@xyflow/react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";

import type {
  GraphCanvasActions,
  GraphLensMode,
  GraphZoomTier,
} from "./graph-flow-types";

export interface GraphCanvasInteractionState {
  lens: GraphLensMode;
  hoveredNodeId?: string;
  hoveredEdgeId?: string;
  isolatedNodeId?: string;
  highlightedNodeIds: ReadonlySet<string>;
  highlightedEdgeIds: ReadonlySet<string>;
  dimOthers: boolean;
  pathStartKey?: string;
  maxSpend: number;
  recencyRange: { min: number; max: number };
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export const DEFAULT_GRAPH_INTERACTION_STATE: GraphCanvasInteractionState = {
  lens: "domain",
  highlightedNodeIds: EMPTY_STRING_SET,
  highlightedEdgeIds: EMPTY_STRING_SET,
  dimOthers: false,
  maxSpend: 0,
  recencyRange: { min: 0, max: 0 },
};

const noop = () => {};

const NOOP_GRAPH_ACTIONS: GraphCanvasActions = {
  onSelectNode: noop,
  onSelectEdge: noop,
  onHoverNode: noop,
  onHoverEdge: noop,
  onExpandNode: noop,
  onIsolateNode: noop,
  onStartPathFrom: noop,
  onTogglePinNode: noop,
  onToggleBranch: noop,
  onMoreBranch: noop,
  onToggleGroupCollapse: noop,
  onReRoot: noop,
};

export const GraphCanvasActionsContext =
  createContext<GraphCanvasActions>(NOOP_GRAPH_ACTIONS);

export const GraphCanvasInteractionContext =
  createContext<GraphCanvasInteractionState>(DEFAULT_GRAPH_INTERACTION_STATE);

/**
 * Provides a referentially stable `GraphCanvasActions` facade backed by a ref
 * so memoized React Flow nodes and edges are never invalidated when parent
 * callbacks change across renders.
 */
export function GraphCanvasActionsProvider({
  actions,
  children,
}: {
  actions: GraphCanvasActions;
  children: ReactNode;
}) {
  const actionsRef = useRef(actions);

  useEffect(() => {
    actionsRef.current = actions;
  });

  const stableActions = useMemo<GraphCanvasActions>(
    () => ({
      onSelectNode: (key, center) =>
        actionsRef.current.onSelectNode(key, center),
      onSelectEdge: (edgeId) => actionsRef.current.onSelectEdge(edgeId),
      onHoverNode: (key) => actionsRef.current.onHoverNode(key),
      onHoverEdge: (edgeId) => actionsRef.current.onHoverEdge(edgeId),
      onExpandNode: (ref) => actionsRef.current.onExpandNode(ref),
      onIsolateNode: (key) => actionsRef.current.onIsolateNode(key),
      onStartPathFrom: (key) => actionsRef.current.onStartPathFrom(key),
      onTogglePinNode: (key) => actionsRef.current.onTogglePinNode(key),
      onToggleBranch: (branch) => actionsRef.current.onToggleBranch(branch),
      onMoreBranch: (branch) => actionsRef.current.onMoreBranch(branch),
      onToggleGroupCollapse: (groupId) =>
        actionsRef.current.onToggleGroupCollapse(groupId),
      onReRoot: (ref) => actionsRef.current.onReRoot(ref),
    }),
    [],
  );

  return (
    <GraphCanvasActionsContext.Provider value={stableActions}>
      {children}
    </GraphCanvasActionsContext.Provider>
  );
}

/**
 * Combined provider for stable graph canvas actions and transient visual
 * interaction state (lens, hover, isolation, spotlight, path mode).
 */
export function GraphCanvasProvider({
  actions,
  interaction,
  children,
}: {
  actions: GraphCanvasActions;
  interaction: GraphCanvasInteractionState;
  children: ReactNode;
}) {
  return (
    <GraphCanvasActionsProvider actions={actions}>
      <GraphCanvasInteractionContext.Provider value={interaction}>
        {children}
      </GraphCanvasInteractionContext.Provider>
    </GraphCanvasActionsProvider>
  );
}

export function useGraphCanvasActions(): GraphCanvasActions {
  return useContext(GraphCanvasActionsContext);
}

export function useGraphCanvasInteraction(): GraphCanvasInteractionState {
  return useContext(GraphCanvasInteractionContext);
}

const selectZoomTier = (state: ReactFlowState): GraphZoomTier =>
  state.transform[2] < 0.45
    ? "macro"
    : state.transform[2] < 0.85
      ? "standard"
      : "detail";

/**
 * Subscribes only to discrete semantic zoom tier transitions (`0.45` and `0.85`),
 * preventing node re-renders on intermediate zoom frames.
 */
export function useZoomTier(): GraphZoomTier {
  return useStore(selectZoomTier);
}

const selectShowEdgeLabels = (state: ReactFlowState): boolean =>
  state.transform[2] >= 0.72;

/**
 * Subscribes only to the `0.72` zoom threshold for displaying edge pill labels.
 */
export function useShowEdgeLabels(): boolean {
  return useStore(selectShowEdgeLabels);
}
