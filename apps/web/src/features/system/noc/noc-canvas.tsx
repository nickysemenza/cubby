import type { NocTopology } from "@cubby/schemas/observability";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { Position, type ReactFlowInstance } from "@xyflow/react";
import { useMemo, useRef, useState } from "react";

import {
  FlowStudioShell,
  useFlowStudioKeyboard,
} from "~/entity/relationships/flow/flow-studio-shell";

import { NOC_EDGE_TYPES, type NocFlowEdge } from "./noc-edge";
import { NocEdgeInspector, NocNodeInspector } from "./noc-inspector";
import {
  drawnEdges,
  lineageOf,
  NOC_HANDLE_Y,
  NOC_LENSES,
  NOC_NODE_WIDTH,
  NOC_SUMMARY_HANDLE_Y,
  type NocLens,
  type NocNode,
  type NocStageId,
  type NocWindow,
  placeNoc,
  spotlightMatches,
  stageNodeId,
  unhealthyOrder,
  VERDICT_STATE,
  worstVerdict,
} from "./noc-model";
import {
  NOC_NODE_TYPES,
  type NocCardFlowNode,
  type NocEmphasis,
  type NocStageFlowNode,
} from "./noc-node";
import { NocNeonTimeline } from "./noc-timeline";
import { nightResumeLabel, NocToolbar } from "./noc-toolbar";

type NocFlowNode = NocCardFlowNode | NocStageFlowNode;

const DEFAULT_VIEWPORT = { x: 32, y: 32, zoom: 0.9 };
/** Rough card height before measurement; edges attach on the title row. */
const CARD_INITIAL_HEIGHT = 150;

const handlesAt = (width: number, y: number) => [
  {
    type: "target" as const,
    position: Position.Left,
    x: 0,
    y,
    width: 1,
    height: 1,
  },
  {
    type: "source" as const,
    position: Position.Right,
    x: width - 1,
    y,
    width: 1,
    height: 1,
  },
];

export interface NocSelection {
  node?: string;
  edge?: string;
}

export interface NocCanvasProps {
  topology: NocTopology;
  lens: NocLens;
  onLensChange: (lens: NocLens) => void;
  window: NocWindow;
  onWindowChange: (window: NocWindow) => void;
  vendor: string | undefined;
  onVendorChange: (vendor: string | undefined) => void;
  selection: NocSelection;
  onSelectionChange: (selection: NocSelection) => void;
  refreshing: boolean;
  onRefresh: () => void;
}

/**
 * The live five-stage architecture map: every source, runtime lane, pipeline,
 * entity family and projection pinned to its stage column, flows sized by
 * volume, three lenses over the same placement, blast-radius isolation and a
 * click-to-inspect dock. A cold night (no retained snapshot) shows why.
 */
export function NocCanvas({
  topology,
  lens,
  onLensChange,
  window,
  onWindowChange,
  vendor,
  onVendorChange,
  selection,
  onSelectionChange,
  refreshing,
  onRefresh,
}: NocCanvasProps) {
  const data = topology.data;
  const spotlightRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  // Controlled nodes hand their measured size back so a re-render (lens,
  // spotlight, selection) never resets React Flow's measurement.
  const measuredRef = useRef(
    new Map<string, { width: number; height: number }>(),
  );
  const flowRef = useRef<ReactFlowInstance<NocFlowNode, NocFlowEdge> | null>(
    null,
  );
  const [spotlight, setSpotlight] = useState("");
  const [isolatedId, setIsolatedId] = useState<string | undefined>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<NocStageId>>(
    () => new Set(),
  );

  const nodeById = useMemo(
    () => new Map((data?.nodes ?? []).map((node) => [node.id, node])),
    [data],
  );
  const selectedNode = selection.node
    ? nodeById.get(selection.node)
    : undefined;
  const isolated = isolatedId ? nodeById.get(isolatedId) : undefined;

  const placement = useMemo(
    () => (data ? placeNoc(data, collapsed) : null),
    [data, collapsed],
  );
  const edges = useMemo(
    () => (data ? drawnEdges(data, collapsed) : []),
    [data, collapsed],
  );
  const lineage = useMemo(
    () => (data && isolated ? lineageOf(data.edges, isolated.id) : null),
    [data, isolated],
  );
  const spotlit = useMemo(
    () => (data ? spotlightMatches(data.nodes, spotlight) : null),
    [data, spotlight],
  );

  const emphasisOf = (node: NocNode): NocEmphasis => {
    if (lineage && !lineage.nodes.has(node.id)) return "faint";
    if (spotlit && !spotlit.has(node.id)) return "faint";
    if (lens === "health" && node.verdict === "healthy") return "dim";
    return "full";
  };

  const toggleStage = (stage: NocStageId) =>
    setCollapsed((old) => {
      const next = new Set(old);
      if (next.has(stage)) next.delete(stage);
      else next.add(stage);
      return next;
    });

  const flowNodes: NocFlowNode[] = [];
  if (placement) {
    for (const frame of placement.frames) {
      const frameEmphasis: NocEmphasis =
        frame.collapsed && frame.nodes.length
          ? frame.nodes.some((node) => emphasisOf(node) === "full")
            ? "full"
            : frame.nodes.some((node) => emphasisOf(node) === "dim")
              ? "dim"
              : "faint"
          : "full";
      flowNodes.push({
        id: stageNodeId(frame.stage.id),
        type: "nocStage",
        position: { x: frame.x, y: frame.y },
        width: frame.width,
        height: frame.height,
        zIndex: -1,
        draggable: false,
        selectable: false,
        focusable: false,
        handles: frame.collapsed
          ? handlesAt(frame.width, NOC_SUMMARY_HANDLE_Y)
          : [],
        data: {
          frame,
          worst: worstVerdict(frame.nodes),
          emphasis: frameEmphasis,
          onToggle: () => toggleStage(frame.stage.id),
        },
      });
      if (frame.collapsed) continue;
      for (const node of frame.nodes) {
        const position = placement.positions.get(node.id);
        if (!position) continue;
        flowNodes.push({
          id: node.id,
          type: "nocCard",
          position,
          initialWidth: NOC_NODE_WIDTH,
          initialHeight: CARD_INITIAL_HEIGHT,
          measured: measuredRef.current.get(node.id),
          draggable: false,
          selected: node.id === selection.node,
          ariaLabel: `${node.title}, ${VERDICT_STATE[node.verdict].option.label}`,
          handles: handlesAt(NOC_NODE_WIDTH, NOC_HANDLE_Y),
          data: {
            node,
            lens,
            emphasis: emphasisOf(node),
            spotlit: Boolean(spotlit?.has(node.id)),
            isolated: node.id === isolatedId,
          },
        });
      }
    }
  }

  const inspectEdge = (id: string) => onSelectionChange({ edge: id });
  const flowEdges: NocFlowEdge[] = edges.map((edge) => {
    const endpoints = edge.members.flatMap((member) => [
      member.source,
      member.target,
    ]);
    const emphasis: NocEmphasis =
      lineage && !edge.members.some((member) => lineage.edges.has(member.id))
        ? "faint"
        : spotlit && !endpoints.some((id) => spotlit.has(id))
          ? "faint"
          : lens === "health" &&
              endpoints.every((id) => nodeById.get(id)?.verdict === "healthy")
            ? "dim"
            : "full";
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: "nocFunnel",
      selected: edge.id === selection.edge,
      data: { edge, emphasis, onInspect: inspectEdge },
    };
  });

  const centerOn = (id: string) => {
    const position = placement?.positions.get(id);
    const flow = flowRef.current;
    if (!position || !flow) return;
    void flow.setCenter(
      position.x + NOC_NODE_WIDTH / 2,
      position.y + CARD_INITIAL_HEIGHT / 2,
      { zoom: flow.getZoom(), duration: 200 },
    );
  };

  const stepUnhealthy = (direction: 1 | -1) => {
    if (!data) return;
    const order = unhealthyOrder(data);
    if (!order.length) return;
    const current = selection.node ? order.indexOf(selection.node) : -1;
    const next =
      current === -1
        ? direction === 1
          ? 0
          : order.length - 1
        : (current + direction + order.length) % order.length;
    const id = order[next];
    const node = id ? nodeById.get(id) : undefined;
    if (!id || !node) return;
    if (collapsed.has(node.stageId)) toggleStage(node.stageId);
    onSelectionChange({ node: id });
    centerOn(id);
  };

  const toggleIsolation = () => {
    if (isolatedId && (!selectedNode || isolatedId === selectedNode.id))
      setIsolatedId(undefined);
    else if (selectedNode) setIsolatedId(selectedNode.id);
  };

  const canRefresh = !topology.meta.quietHoursActive && !refreshing;

  const fitView = () => {
    const width = canvasRef.current?.clientWidth ?? 0;
    if (width > 0)
      void flowRef.current?.fitView({ padding: 0.08, duration: 200 });
  };

  const { panMode } = useFlowStudioKeyboard({
    onFitView: fitView,
    onEscape: () => {
      if (isolatedId) setIsolatedId(undefined);
      else onSelectionChange({});
    },
    onShortcut: (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const lensIndex = ["1", "2", "3"].indexOf(event.key);
      const nextLens = NOC_LENSES[lensIndex];
      if (nextLens) {
        onLensChange(nextLens);
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "i") toggleIsolation();
      else if (event.key === "]") stepUnhealthy(1);
      else if (event.key === "[") stepUnhealthy(-1);
      else if (event.key === "/") {
        event.preventDefault();
        spotlightRef.current?.focus();
      } else if (key === "r" && canRefresh) onRefresh();
    },
  });

  const toolbar = (
    <NocToolbar
      topology={topology}
      lens={lens}
      onLensChange={onLensChange}
      window={window}
      onWindowChange={onWindowChange}
      vendor={vendor}
      onVendorChange={onVendorChange}
      spotlight={spotlight}
      onSpotlightChange={setSpotlight}
      spotlightRef={spotlightRef}
      refreshing={refreshing}
      onRefresh={onRefresh}
    />
  );

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {toolbar}
        <div className="flex flex-1 items-center justify-center bg-muted/40 p-4">
          <section
            data-noc-cold-night=""
            aria-label="Night cache empty"
            className="flex max-w-md flex-col gap-1.5 rounded-xl border border-border bg-card p-4"
          >
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <MoonIcon aria-hidden className="size-4 text-muted-foreground" />
              Night cache empty
            </h2>
            <p className="text-sm text-muted-foreground">
              Neon sleeps 23:00–07:00 PT · Snapshot refreshes automatically at{" "}
              {nightResumeLabel(topology.meta)}
            </p>
          </section>
        </div>
      </div>
    );
  }

  const inspectedEdge = selection.edge
    ? (edges.find((edge) => edge.id === selection.edge) ??
      data.edges.find((edge) => edge.id === selection.edge))
    : undefined;
  const titleOf = (id: string) =>
    nodeById.get(id)?.title ??
    data.stages.find((stage) => stageNodeId(stage.id) === id)?.title ??
    id;
  const inspector = selectedNode ? (
    <NocNodeInspector
      node={selectedNode}
      isolated={isolatedId === selectedNode.id}
      onToggleIsolate={toggleIsolation}
    />
  ) : inspectedEdge ? (
    <NocEdgeInspector
      edge={inspectedEdge}
      titleOf={titleOf}
      onInspectMember={inspectEdge}
    />
  ) : null;

  const statusMessage = isolated
    ? `Isolating ${isolated.title} lineage`
    : spotlit
      ? `${spotlit.size} of ${data.nodes.length} nodes match the spotlight`
      : undefined;

  return (
    <FlowStudioShell<NocFlowNode, NocFlowEdge>
      className="min-h-0 flex-1"
      canvasLabel="System architecture"
      canvasRef={canvasRef}
      canvasAttributes={{
        "data-noc-lens": lens,
        "data-noc-isolated": isolatedId,
      }}
      fullBleed
      panMode={panMode}
      statusMessage={statusMessage}
      topSlot={
        <>
          {toolbar}
          <NocNeonTimeline
            timeline={data.neonTimeline}
            observed={data.neonTimelineObserved}
          />
        </>
      }
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={NOC_NODE_TYPES}
      edgeTypes={NOC_EDGE_TYPES}
      onlyRenderVisibleElements={false}
      nodesDraggable={false}
      nodesConnectable={false}
      minZoom={0.2}
      maxZoom={1.6}
      defaultViewport={DEFAULT_VIEWPORT}
      onInit={(instance) => {
        flowRef.current = instance;
        fitView();
      }}
      onNodeClick={(_, node) => {
        if (node.type === "nocCard") onSelectionChange({ node: node.id });
      }}
      onNodesChange={(changes) => {
        for (const change of changes)
          if (change.type === "dimensions" && change.dimensions)
            measuredRef.current.set(change.id, change.dimensions);
        const picked = changes.find(
          (change) =>
            change.type === "select" &&
            change.selected &&
            nodeById.has(change.id),
        );
        if (picked?.type === "select" && picked.id !== selection.node)
          onSelectionChange({ node: picked.id });
      }}
      onEdgeClick={(_, edge) => inspectEdge(edge.id)}
      onPaneClick={() => onSelectionChange({})}
      inspectorContent={inspector}
      inspectorOpen={inspector !== null}
      inspectorTitle={selectedNode ? "Node" : "Flow"}
      onCloseInspector={() => onSelectionChange({})}
    />
  );
}
