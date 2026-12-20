import {
  Background,
  BackgroundVariant,
  type Edge,
  Handle,
  type Node,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  type ReactFlowInstance,
  useViewportStore,
} from "@xyflow/react";
import { cn } from "cn";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";

import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { MaximizeIcon } from "~/ui/icons/maximize.gen";
import { ZoomInIcon } from "~/ui/icons/zoom-in.gen";
import { ZoomOutIcon } from "~/ui/icons/zoom-out.gen";
import { Button } from "~/ui/primitives/button";

import type { NetworkChartLink, NetworkChartNode } from "./network-chart";

import "@xyflow/react/dist/style.css";

interface NetworkNodeData extends Record<string, unknown> {
  label: string;
  color: string;
  size: number;
  selected: boolean;
  interactive: boolean;
}

type NetworkFlowNode = Node<NetworkNodeData, "network">;

interface HoverContextValue {
  hoveredId?: string;
  activeIds: ReadonlySet<string>;
  dimOthers: boolean;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const NetworkHoverContext = createContext<HoverContextValue>({
  activeIds: EMPTY_SET,
  dimOthers: false,
});

const HANDLE_POSITIONS: readonly Position[] = [
  Position.Top,
  Position.Right,
  Position.Bottom,
  Position.Left,
];

const NetworkFlowNodeCard = memo(function NetworkFlowNodeCard({
  id,
  data,
}: NodeProps<NetworkFlowNode>) {
  const ctx = useContext(NetworkHoverContext);
  const dimmed = ctx.dimOthers && !ctx.activeIds.has(id) && !data.selected;
  const diameter = Math.max(20, Math.min(48, data.size));

  return (
    <div
      className={cn(
        "flex flex-col items-center gap-1.5 transition-opacity duration-150 select-none",
        dimmed && "opacity-25",
        data.interactive && "cursor-pointer",
      )}
    >
      {HANDLE_POSITIONS.map((pos) => (
        <Handle
          key={`t-${pos}`}
          id={`t-${pos}`}
          type="target"
          position={pos}
          isConnectable={false}
          className="!pointer-events-none !size-1 !border-0 !bg-transparent !opacity-0"
        />
      ))}
      {HANDLE_POSITIONS.map((pos) => (
        <Handle
          key={`s-${pos}`}
          id={`s-${pos}`}
          type="source"
          position={pos}
          isConnectable={false}
          className="!pointer-events-none !size-1 !border-0 !bg-transparent !opacity-0"
        />
      ))}
      <div
        className={cn(
          "rounded-full border-2 shadow-xs transition-transform duration-150 hover:scale-110",
          data.selected
            ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
            : "",
        )}
        style={{
          width: diameter,
          height: diameter,
          backgroundColor: data.color,
          borderColor: data.selected ? "var(--foreground)" : "var(--card)",
        }}
      />
      <span
        title={data.label}
        className="max-w-36 truncate rounded-md bg-card/90 px-1.5 py-0.5 text-center text-2xs font-medium text-foreground shadow-2xs ring-1 ring-border/70"
      >
        {data.label}
      </span>
    </div>
  );
});

const NODE_TYPES = { network: NetworkFlowNodeCard };

function ZoomReadout() {
  const zoom = useViewportStore((state) =>
    Math.round(state.transform[2] * 100),
  );
  return (
    <span className="min-w-10 text-center text-2xs font-medium text-muted-foreground tabular-nums">
      {zoom}%
    </span>
  );
}

/** Deterministic spring-force layout settled synchronously in O(iters * (N + E)). */
function layoutNetwork(
  nodes: readonly NetworkChartNode[],
  links: readonly NetworkChartLink[],
): Map<string, { x: number; y: number }> {
  const count = nodes.length;
  const positions = new Map<string, { x: number; y: number }>();
  if (count === 0) return positions;

  const radius = Math.max(120, count * 18);
  const coords = nodes.map((node, index) => {
    const angle = (index / count) * Math.PI * 2;
    return {
      id: node.id,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
      vx: 0,
      vy: 0,
    };
  });
  const byId = new Map(coords.map((item) => [item.id, item]));

  const iterations = Math.min(80, Math.max(30, count * 2));
  const idealDist = 140;
  for (let step = 0; step < iterations; step++) {
    const cooling = 1 - step / (iterations + 10);
    for (let i = 0; i < coords.length; i++) {
      const a = coords[i]!;
      for (let j = i + 1; j < coords.length; j++) {
        const b = coords[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        if (dist > idealDist * 3) continue;
        const force = ((idealDist * idealDist) / (dist * dist)) * 0.45;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    for (const link of links) {
      const a = byId.get(link.source);
      const b = byId.get(link.target);
      if (!a || !b || a === b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const force = (dist - idealDist) * 0.04;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
    for (const item of coords) {
      item.vx = (item.vx - item.x * 0.01) * 0.8;
      item.vy = (item.vy - item.y * 0.01) * 0.8;
      const maxStep = 28 * cooling + 2;
      const mag = Math.hypot(item.vx, item.vy);
      if (mag > maxStep) {
        item.vx = (item.vx / mag) * maxStep;
        item.vy = (item.vy / mag) * maxStep;
      }
      item.x += item.vx;
      item.y += item.vy;
    }
  }

  for (const item of coords) {
    positions.set(item.id, { x: Math.round(item.x), y: Math.round(item.y) });
  }
  return positions;
}

function chooseHandles(
  a?: { x: number; y: number },
  b?: { x: number; y: number },
) {
  const dx = (b?.x ?? 0) - (a?.x ?? 0);
  const dy = (b?.y ?? 0) - (a?.y ?? 0);
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? {
          sourceHandle: `s-${Position.Right}`,
          targetHandle: `t-${Position.Left}`,
        }
      : {
          sourceHandle: `s-${Position.Left}`,
          targetHandle: `t-${Position.Right}`,
        };
  }
  return dy >= 0
    ? {
        sourceHandle: `s-${Position.Bottom}`,
        targetHandle: `t-${Position.Top}`,
      }
    : {
        sourceHandle: `s-${Position.Top}`,
        targetHandle: `t-${Position.Bottom}`,
      };
}

/** Build a human-readable edge label from node labels, never exposing raw IDs. */
export function networkEdgeAriaLabel(
  link: Pick<NetworkChartLink, "source" | "target" | "ariaLabel">,
  nodeLabelById: ReadonlyMap<string, string>,
): string {
  const custom = link.ariaLabel?.trim();
  if (custom) return custom;
  const sourceLabel = nodeLabelById.get(link.source)?.trim();
  const targetLabel = nodeLabelById.get(link.target)?.trim();
  if (sourceLabel && targetLabel) {
    return `${sourceLabel} to ${targetLabel}`;
  }
  if (sourceLabel) return `Connection from ${sourceLabel}`;
  if (targetLabel) return `Connection to ${targetLabel}`;
  return "Connection";
}

export function NetworkFlowCanvas({
  data,
  summary,
  height = 400,
}: {
  data: { nodes: NetworkChartNode[]; links: NetworkChartLink[] };
  summary: string;
  height?: number;
}) {
  const colorScheme = useColorScheme();
  const flowRef = useRef<ReactFlowInstance<NetworkFlowNode, Edge> | null>(null);
  const [hoveredId, setHoveredId] = useState<string | undefined>();
  const reducedMotion = useMediaQuery(
    "(prefers-reduced-motion: reduce)",
    false,
  );

  const selectMap = useMemo(() => {
    const map = new Map<string, () => void>();
    for (const node of data.nodes) {
      if (node.onSelect) map.set(node.id, node.onSelect);
    }
    return map;
  }, [data.nodes]);

  const positions = useMemo(
    () => layoutNetwork(data.nodes, data.links),
    [data.nodes, data.links],
  );

  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const link of data.links) {
      let s = map.get(link.source);
      if (!s) {
        s = new Set();
        map.set(link.source, s);
      }
      s.add(link.target);
      let t = map.get(link.target);
      if (!t) {
        t = new Set();
        map.set(link.target, t);
      }
      t.add(link.source);
    }
    return map;
  }, [data.links]);

  const hoverContext = useMemo<HoverContextValue>(() => {
    const activeIds = new Set<string>();
    if (hoveredId) {
      activeIds.add(hoveredId);
      for (const neighbor of adjacency.get(hoveredId) ?? []) {
        activeIds.add(neighbor);
      }
    }
    return {
      hoveredId,
      activeIds,
      dimOthers: Boolean(hoveredId),
    };
  }, [hoveredId, adjacency]);

  const nodeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of data.nodes) {
      const label = node.label.trim();
      if (label) map.set(node.id, label);
    }
    return map;
  }, [data.nodes]);

  const flowNodes = useMemo<NetworkFlowNode[]>(
    () =>
      data.nodes.map((node) => {
        const pos = positions.get(node.id) ?? { x: 0, y: 0 };
        return {
          id: node.id,
          type: "network",
          position: pos,
          ariaLabel: node.label,
          data: {
            label: node.label,
            color: node.color,
            size: node.size,
            selected: Boolean(node.selected),
            interactive: Boolean(node.onSelect),
          },
        };
      }),
    [data.nodes, positions],
  );

  const flowEdges = useMemo<Edge[]>(
    () =>
      data.links.map((link, index) => {
        const handles = chooseHandles(
          positions.get(link.source),
          positions.get(link.target),
        );
        const isActive =
          hoveredId !== undefined &&
          (link.source === hoveredId || link.target === hoveredId);
        const dimmed = hoveredId !== undefined && !isActive;
        return {
          id: `${link.source}->${link.target}:${index}`,
          source: link.source,
          target: link.target,
          ariaLabel: networkEdgeAriaLabel(link, nodeLabelById),
          ...handles,
          selectable: false,
          focusable: false,
          style: {
            stroke: isActive ? "var(--primary)" : "var(--border)",
            strokeWidth: Math.min(5, Math.sqrt(link.weight ?? 1)),
            strokeDasharray: link.native ? "4 3" : undefined,
            opacity: dimmed ? 0.16 : isActive ? 0.95 : 0.7,
            transition: "opacity 150ms ease, stroke 150ms ease",
          },
        };
      }),
    [data.links, nodeLabelById, positions, hoveredId],
  );

  const fitAll = useCallback(() => {
    void flowRef.current?.fitView({
      padding: "6.9%",
      duration: reducedMotion ? 0 : 200,
    });
  }, [reducedMotion]);

  // React Flow fits after measuring its nodes. A different graph can have the
  // same node count, so reset the viewport on layout changes, never on hover.
  const layoutKey = useMemo(() => JSON.stringify([...positions]), [positions]);

  return (
    <section
      style={{ height }}
      className="relative overflow-hidden rounded-lg border border-border bg-muted/25"
      aria-label={summary}
    >
      <NetworkHoverContext.Provider value={hoverContext}>
        <ReactFlow<NetworkFlowNode, Edge>
          key={layoutKey}
          fitView
          fitViewOptions={{ padding: "6.9%" }}
          forceColorMode={colorScheme}
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={NODE_TYPES}
          onInit={(instance) => {
            flowRef.current = instance;
          }}
          onNodeClick={(_event, node) => {
            selectMap.get(node.id)?.();
          }}
          onNodeMouseEnter={(_event, node) => {
            setHoveredId(node.id);
          }}
          onNodeMouseLeave={() => {
            setHoveredId(undefined);
          }}
          nodesDraggable
          nodesConnectable={false}
          edgesReconnectable={false}
          deleteKeyCode={null}
          onlyRenderVisibleElements
          minZoom={0.2}
          maxZoom={2.5}
          zoomOnScroll
          zoomOnPinch
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.2} />
          <Panel position="bottom-left" className="m-2!">
            <div className="flex items-center gap-0.5 rounded-lg bg-card/95 p-1 shadow-xs ring-1 ring-border backdrop-blur-sm">
              <Button
                variant="ghost"
                size="icon-sm"
                mobileSize="compact"
                aria-label="Zoom out"
                onClick={() =>
                  void flowRef.current?.zoomOut({
                    duration: reducedMotion ? 0 : 150,
                  })
                }
              >
                <ZoomOutIcon className="size-3.5" aria-hidden />
              </Button>
              <ZoomReadout />
              <Button
                variant="ghost"
                size="icon-sm"
                mobileSize="compact"
                aria-label="Zoom in"
                onClick={() =>
                  void flowRef.current?.zoomIn({
                    duration: reducedMotion ? 0 : 150,
                  })
                }
              >
                <ZoomInIcon className="size-3.5" aria-hidden />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                mobileSize="compact"
                aria-label="Fit network"
                onClick={fitAll}
              >
                <MaximizeIcon className="size-3.5" aria-hidden />
              </Button>
            </div>
          </Panel>
        </ReactFlow>
      </NetworkHoverContext.Provider>
      <p className="sr-only">{summary}</p>
    </section>
  );
}
