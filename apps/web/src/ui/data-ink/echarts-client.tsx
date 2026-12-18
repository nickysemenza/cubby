import {
  BarChart,
  BoxplotChart,
  CustomChart,
  HeatmapChart,
  LineChart,
  PieChart,
  SankeyChart,
  ScatterChart,
  SunburstChart,
  TreeChart,
  TreemapChart,
} from "echarts/charts";
import {
  AriaComponent,
  AxisPointerComponent,
  BrushComponent,
  CalendarComponent,
  DataZoomComponent,
  GraphicComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
  VisualMapComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import type {
  ECElementEvent,
  EChartsCoreOption,
  EChartsType,
} from "echarts/core";
import { LabelLayout } from "echarts/features";
import { CanvasRenderer, SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";

import { useChartTokens, type ChartTokens } from "~/lib/chart-theme";

import { BucketSync, brushRange, normalizeBucket } from "./echarts-sync";

echarts.use([
  LabelLayout,
  BarChart,
  BoxplotChart,
  LineChart,
  PieChart,
  ScatterChart,
  SankeyChart,
  TreemapChart,
  SunburstChart,
  TreeChart,
  HeatmapChart,
  CustomChart,
  GridComponent,
  GraphicComponent,
  TooltipComponent,
  LegendComponent,
  AxisPointerComponent,
  BrushComponent,
  CalendarComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  VisualMapComponent,
  AriaComponent,
  CanvasRenderer,
  SVGRenderer,
]);

export type EChartClickEvent = ECElementEvent;

export interface EChartProps {
  option: EChartsCoreOption;
  className?: string;
  /** Accessible label for screen readers. */
  ariaLabel?: string;
  /** `canvas` (default) for full-size charts; `svg` for frameless micro-charts
   * so table rows never allocate Canvas backing stores. Fixed per mount. */
  renderer?: "canvas" | "svg";
  /**
   * @deprecated Ignored. Charts no longer use `echarts.connect`; wrap them in
   * a `SeriesCursorProvider` and pass `activeBucketIndex` instead.
   */
  group?: string;
  /** Invoked when a chart mark (bar, slice, node, link, point) is clicked. */
  onClick?: (event: EChartClickEvent) => void;
  /** Category under the pointer, including buckets without a visible mark. */
  onBucketFocus?: (index: number) => void;
  /** The pointer left the chart (ECharts `globalout`). */
  onBucketLeave?: () => void;
  /**
   * The bucket another surface selected. The chart follows with
   * `showTip`/`highlight`, and clears with `hideTip`/`downplay` on null.
   * Programmatic sync never echoes back through `onBucketFocus`.
   */
  activeBucketIndex?: number | null;
  /** Keep ECharts' own mouse listener from moving a locked crosshair. */
  cursorLocked?: boolean;
  /** A series mark under the pointer, or null when it leaves the mark. */
  onMarkHover?: (event: EChartClickEvent | null) => void;
  /** Invoked when a dataZoom window changes. */
  onDataZoom?: (event: {
    start?: number;
    end?: number;
    startValue?: unknown;
    endValue?: unknown;
  }) => void;
  /** Explore only: drag across the x axis to pick a bucket range. */
  brushSelect?: boolean;
  /** Inclusive category indexes of a finished brush drag. */
  onBrushRange?: (startIndex: number, endIndex: number) => void;
  /** Render pointer cursor over interactive marks. */
  interactive?: boolean;
}

const BRUSH_CURSOR = {
  type: "takeGlobalCursor",
  key: "brush",
  brushOption: { brushType: "lineX", brushMode: "single" },
} as const;

function withMotionAndBrush(
  option: EChartsCoreOption,
  tokens: ChartTokens,
  { reducedMotion, brush }: { reducedMotion: boolean; brush: boolean },
): EChartsCoreOption {
  let next = option;
  if (reducedMotion) {
    next = {
      ...next,
      animation: false,
      ...(Array.isArray(next.series)
        ? {
            series: next.series.map((s) =>
              s &&
              typeof s === "object" &&
              (s as { type?: unknown }).type === "pie"
                ? {
                    ...(s as Record<string, unknown>),
                    emphasis: {
                      ...(s as { emphasis?: Record<string, unknown> }).emphasis,
                      scale: false,
                    },
                  }
                : s,
            ),
          }
        : {}),
    };
  }
  if (brush) {
    next = {
      ...next,
      brush: {
        xAxisIndex: 0,
        brushType: "lineX",
        brushMode: "single",
        transformable: false,
        removeOnClick: true,
        throttleType: "debounce",
        outOfBrush: { colorAlpha: 1 },
        brushStyle: {
          borderWidth: 1,
          color: tokens.resolveColor(
            "color-mix(in srgb, var(--chart-1) 12%, transparent)",
          ),
          borderColor: tokens.palette[0],
        },
      },
    };
  }
  return next;
}

export default function EChartClient({
  option,
  className,
  ariaLabel,
  renderer = "canvas",
  onClick,
  onDataZoom,
  onBucketFocus,
  onBucketLeave,
  activeBucketIndex,
  cursorLocked = false,
  onMarkHover,
  brushSelect = false,
  onBrushRange,
  interactive,
}: EChartProps) {
  const tokens = useChartTokens();
  const containerRef = useRef<HTMLSpanElement>(null);
  const instanceRef = useRef<EChartsType | null>(null);
  const previousOption = useRef<EChartsCoreOption | null>(null);
  const focusRef = useRef(onBucketFocus);
  focusRef.current = onBucketFocus;
  const leaveRef = useRef(onBucketLeave);
  leaveRef.current = onBucketLeave;
  const onClickRef = useRef(onClick);
  onClickRef.current = onClick;
  const onDataZoomRef = useRef(onDataZoom);
  onDataZoomRef.current = onDataZoom;
  const hoverRef = useRef(onMarkHover);
  hoverRef.current = onMarkHover;
  const brushRef = useRef(onBrushRange);
  brushRef.current = onBrushRange;
  const syncRef = useRef<BucketSync | null>(null);
  syncRef.current ??= new BucketSync();
  const sync = syncRef.current;
  const optionPendingRef = useRef(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer });
    instanceRef.current = chart;

    const handleClick = (params: ECElementEvent) => {
      onClickRef.current?.(params);
    };
    const handleDataZoom = (params: unknown) => {
      if (typeof params === "object" && params !== null) {
        onDataZoomRef.current?.(params);
      }
    };
    const handleAxisPointer = (event: unknown) => {
      if (!focusRef.current) return;
      const index = sync.report(event);
      if (index !== undefined) focusRef.current(index);
    };
    const handleGlobalOut = () => {
      leaveRef.current?.();
    };
    const handleMouseOver = (params: ECElementEvent) => {
      hoverRef.current?.(params);
    };
    const handleMouseOut = () => {
      hoverRef.current?.(null);
    };
    const handleBrushEnd = (event: unknown) => {
      const range = brushRange(event);
      if (range) brushRef.current?.(range[0], range[1]);
      // The URL window owns the selection; drop the drawn rectangle.
      chart.dispatchAction({ type: "brush", areas: [] });
    };

    chart.on("updateAxisPointer", handleAxisPointer);
    chart.on("click", handleClick);
    chart.on("datazoom", handleDataZoom);
    chart.on("globalout", handleGlobalOut);
    chart.on("mouseover", handleMouseOver);
    chart.on("mouseout", handleMouseOut);
    chart.on("brushEnd", handleBrushEnd);

    let rafId = 0;
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const { width, height } = entry.contentRect;
            if (width <= 0 || height <= 0) return;
            if (rafId) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
              rafId = 0;
              if (!chart.isDisposed()) {
                chart.resize({ width, height });
              }
            });
          })
        : null;

    resizeObserver?.observe(el);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      chart.off("updateAxisPointer", handleAxisPointer);
      chart.off("click", handleClick);
      chart.off("datazoom", handleDataZoom);
      chart.off("globalout", handleGlobalOut);
      chart.off("mouseover", handleMouseOver);
      chart.off("mouseout", handleMouseOut);
      chart.off("brushEnd", handleBrushEnd);
      if (!chart.isDisposed()) {
        chart.dispose();
      }
      instanceRef.current = null;
      previousOption.current = null;
      sync.reset();
    };
  }, [renderer, sync]);

  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ??
        false);
    const next = withMotionAndBrush(option, tokens, {
      reducedMotion,
      brush: brushSelect,
    });
    chart.setOption(
      cursorLocked
        ? {
            ...next,
            axisPointer: {
              ...(typeof next.axisPointer === "object" ? next.axisPointer : {}),
              triggerOn: "none",
            },
          }
        : next,
      { notMerge: true, lazyUpdate: true },
    );
    // A fresh option drops the previous tip; the sync effect re-applies it.
    sync.reset();
    optionPendingRef.current = true;
    if (brushSelect) chart.dispatchAction(BRUSH_CURSOR);
    // If the container just became visible after initial mount (e.g. tab switch),
    // ensure dimensions match before painting.
    const el = containerRef.current;
    if (
      el &&
      el.clientWidth > 0 &&
      el.clientHeight > 0 &&
      (chart.getWidth() !== el.clientWidth ||
        chart.getHeight() !== el.clientHeight)
    ) {
      chart.resize({ width: el.clientWidth, height: el.clientHeight });
    }
    // Fade the new plot as one layer. Historical values are never tweened
    // and pointer events do not schedule a new animation.
    const previous = previousOption.current;
    previousOption.current = option;
    if (
      !el ||
      !previous ||
      renderer === "svg" ||
      previous.series === option.series ||
      reducedMotion ||
      !el.animate
    )
      return;
    const transition = el.animate([{ opacity: 0.72 }, { opacity: 1 }], {
      duration: 150,
      easing: "ease-out",
    });
    return () => transition.cancel();
  }, [option, brushSelect, renderer, sync, tokens, cursorLocked]);

  // Follow the React-owned cursor. Declared after the option effect so a new
  // option is applied before the tip is restored on it; a lazily applied
  // option is laid out on the next frame, so the dispatch waits for it.
  useEffect(() => {
    if (activeBucketIndex === undefined) return;
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    const next = normalizeBucket(activeBucketIndex);
    const apply = () => sync.apply(chart, next);
    if (
      !optionPendingRef.current ||
      typeof requestAnimationFrame === "undefined"
    ) {
      optionPendingRef.current = false;
      apply();
      return;
    }
    const frame = requestAnimationFrame(() => {
      optionPendingRef.current = false;
      apply();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    activeBucketIndex,
    option,
    renderer,
    sync,
    tokens,
    brushSelect,
    cursorLocked,
  ]);

  return (
    <span
      ref={containerRef}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      className={className}
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        cursor: interactive ? "pointer" : undefined,
      }}
    />
  );
}
