import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";

import type { GraphCanvasActions, GraphLensMode } from "./graph-flow-types";

export interface GraphCanvasInteractionState {
  lens: GraphLensMode;
  focusedNodeId?: string;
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

const GraphCanvasActionsContext = createContext<GraphCanvasActions | null>(
  null,
);
const GraphCanvasInteractionContext =
  createContext<GraphCanvasInteractionState | null>(null);

/**
 * Provides a referentially stable `GraphCanvasActions` facade backed by a ref
 * so memoized React Flow nodes and edges are never invalidated when parent
 * callbacks change across renders.
 */
function GraphCanvasActionsProvider({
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
  const value = useContext(GraphCanvasActionsContext);
  if (!value)
    throw new Error("Graph canvas actions require GraphCanvasProvider");
  return value;
}

export function useGraphCanvasInteraction(): GraphCanvasInteractionState {
  const value = useContext(GraphCanvasInteractionContext);
  if (!value)
    throw new Error("Graph canvas interaction requires GraphCanvasProvider");
  return value;
}
