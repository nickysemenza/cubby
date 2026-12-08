import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import {
  Background,
  BackgroundVariant,
  type Edge,
  getBezierPath,
  MiniMap,
  type MiniMapProps,
  type Node,
  type Position,
  ReactFlow,
  type ReactFlowProps,
  ReactFlowProvider,
  type ReactFlowState,
  SelectionMode,
  useStore,
} from "@xyflow/react";
import { cn } from "cn";
import {
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useState,
} from "react";

import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { Button } from "~/ui/primitives/button";
import { Overlay } from "~/ui/surfaces/overlay";

import "@xyflow/react/dist/style.css";
import "../graph-map.css";

export type FlowToolMode = "select" | "pan";

export type FlowZoomTier = "macro" | "standard" | "detail";

const selectZoomTier = (state: ReactFlowState): FlowZoomTier =>
  state.transform[2] < 0.45
    ? "macro"
    : state.transform[2] < 0.85
      ? "standard"
      : "detail";

/**
 * Subscribes only to discrete semantic zoom tier transitions (`0.45` and `0.85`),
 * so nodes never re-render on intermediate zoom frames.
 */
export function useFlowZoomTier(): FlowZoomTier {
  return useStore(selectZoomTier);
}

const selectShowEdgeLabels = (state: ReactFlowState): boolean =>
  state.transform[2] >= 0.72;

/** Subscribes only to the `0.72` zoom threshold for displaying edge pill labels. */
export function useFlowShowEdgeLabels(): boolean {
  return useStore(selectShowEdgeLabels);
}

const PARALLEL_OFFSET_PX = 28;

/**
 * Bezier path for a single edge, or a quadratic curve fanned perpendicular to
 * the endpoint axis when several edges share the same node pair.
 */
export function computeFlowEdgeGeometry({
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
  /** Offset slot centered on 0 (…, -1, 0, 1, …). */
  parallelIndex: number;
  parallelCount: number;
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

  const offset = parallelIndex * PARALLEL_OFFSET_PX;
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
 * Window-level studio shortcuts: `V` select, `H` pan, held `Space` temporary
 * pan, `F` fit view, `Esc` clear. Every other key (including modifier chords)
 * goes to `onShortcut`. Typing in inputs and editable content is ignored.
 */
export function useFlowStudioKeyboard({
  onFitView,
  onEscape,
  onShortcut,
}: {
  onFitView: () => void;
  onEscape?: () => void;
  onShortcut?: (event: KeyboardEvent) => void;
}): {
  toolMode: FlowToolMode;
  setToolMode: (mode: FlowToolMode) => void;
  /** True while the pan tool is active or `Space` is held. */
  panMode: boolean;
} {
  const [toolMode, setToolMode] = useState<FlowToolMode>("select");
  const [spacePanning, setSpacePanning] = useState(false);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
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
      onShortcut?.(event);
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "v") setToolMode("select");
    else if (key === "h") setToolMode("pan");
    else if (key === "f") onFitView();
    else if (event.key === "Escape") onEscape?.();
    else onShortcut?.(event);
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleKeyDown(event);
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, []);

  return {
    toolMode,
    setToolMode,
    panMode: toolMode === "pan" || spacePanning,
  };
}

export interface FlowStudioShellProps<
  N extends Node,
  E extends Edge,
> extends Omit<ReactFlowProps<N, E>, "children" | "className" | "colorMode"> {
  /** Accessible name of the canvas region. */
  canvasLabel: string;
  canvasRef?: Ref<HTMLElement>;
  /** Extra `data-*` attributes on the canvas region for CSS state hooks. */
  canvasAttributes?: Record<`data-${string}`, string | boolean | undefined>;
  /** Drop the canvas border and radius when it fills its container. */
  fullBleed?: boolean;
  /** Fades the canvas in once `true` (e.g. after the first layout lands). */
  ready?: boolean;
  /** Drag pans instead of marquee-selecting (see `useFlowStudioKeyboard`). */
  panMode?: boolean;
  showMiniMap?: boolean;
  miniMapNodeColor?: MiniMapProps<N>["nodeColor"];
  /** Polite live-region text announced by screen readers. */
  statusMessage?: string;
  /** Bar rendered above the canvas. */
  topSlot?: ReactNode;
  /** Rendered inside React Flow: `Panel`s, docks, and `Controls`. */
  children?: ReactNode;
  /** Right inspector: a 360px rail on desktop, a bottom `Sheet` on mobile. */
  inspectorContent?: ReactNode;
  inspectorOpen?: boolean;
  inspectorTitle?: string;
  onCloseInspector?: () => void;
  className?: string;
}

/**
 * Shared React Flow studio frame: themed canvas, dot background, optional
 * minimap, slots for a top bar and in-canvas docks, and a responsive inspector.
 * Wraps everything in a `ReactFlowProvider` so slots can call `useReactFlow`.
 */
export function FlowStudioShell<N extends Node, E extends Edge>({
  canvasLabel,
  canvasRef,
  canvasAttributes,
  fullBleed = false,
  ready = true,
  panMode = false,
  showMiniMap = false,
  miniMapNodeColor,
  statusMessage,
  topSlot,
  children,
  inspectorContent,
  inspectorOpen = false,
  inspectorTitle = "Inspector",
  onCloseInspector,
  className,
  ...flowProps
}: FlowStudioShellProps<N, E>) {
  const colorScheme = useColorScheme();

  return (
    <ReactFlowProvider>
      <div className={cn("flex min-h-0", className)}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {topSlot}
          <section
            ref={canvasRef}
            className="graph-map @container min-h-0 flex-1"
            data-full-bleed={fullBleed}
            {...canvasAttributes}
            aria-label={canvasLabel}
          >
            <ReactFlow<N, E>
              className="opacity-0 transition-opacity duration-200 ease-out data-[ready=true]:opacity-100 motion-reduce:transition-none"
              data-ready={ready}
              colorMode={colorScheme}
              edgesReconnectable={false}
              deleteKeyCode={null}
              onlyRenderVisibleElements
              panOnDrag={panMode ? true : [1, 2]}
              selectionOnDrag={!panMode}
              selectionMode={SelectionMode.Partial}
              zoomOnScroll
              zoomOnPinch
              zoomOnDoubleClick={false}
              fitView={false}
              proOptions={{ hideAttribution: true }}
              {...flowProps}
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={24}
                size={1.25}
              />
              {children}
              {showMiniMap ? (
                <MiniMap
                  pannable
                  zoomable
                  nodeColor={miniMapNodeColor}
                  className="hidden @min-[540px]:block"
                />
              ) : null}
            </ReactFlow>
            {statusMessage ? (
              <output className="sr-only">{statusMessage}</output>
            ) : null}
          </section>
        </div>
        {inspectorContent === undefined ? null : (
          <FlowStudioInspector
            open={inspectorOpen}
            title={inspectorTitle}
            onClose={onCloseInspector}
          >
            {inspectorContent}
          </FlowStudioInspector>
        )}
      </div>
    </ReactFlowProvider>
  );
}

function FlowStudioInspector({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return (
      <Overlay
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose?.();
        }}
        title={title}
        className="max-h-[80dvh]"
      >
        {children}
      </Overlay>
    );
  }

  return (
    <aside
      aria-label={title}
      aria-hidden={!open}
      inert={!open ? true : undefined}
      className={cn(
        "h-full shrink-0 overflow-hidden bg-card/95 backdrop-blur-sm transition-[width] duration-200 ease-linear motion-reduce:transition-none",
        open ? "w-[360px] border-l border-border" : "w-0",
      )}
    >
      <div className="flex h-full w-[360px] flex-col">
        <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <h2 className="min-w-0 truncate text-sm font-semibold">{title}</h2>
          {onClose ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Close ${title}`}
              onClick={onClose}
            >
              <XIcon aria-hidden />
            </Button>
          ) : null}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </aside>
  );
}
