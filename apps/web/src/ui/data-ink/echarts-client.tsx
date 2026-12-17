import {
  BarChart,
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
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";

echarts.use([
  BarChart,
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
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  VisualMapComponent,
  AriaComponent,
  CanvasRenderer,
]);

export type EChartClickEvent = ECElementEvent;

export interface EChartProps {
  option: EChartsCoreOption;
  className?: string;
  /** Accessible label for screen readers. */
  ariaLabel?: string;
  /** Optional ECharts group id to synchronize crosshair/zoom across panels. */
  group?: string;
  /** Invoked when a chart mark (bar, slice, node, link, point) is clicked. */
  onClick?: (event: EChartClickEvent) => void;
  /** Category under the pointer, including buckets without a visible mark. */
  onBucketFocus?: (index: number) => void;
  /** Invoked when a dataZoom window changes. */
  onDataZoom?: (event: {
    start?: number;
    end?: number;
    startValue?: unknown;
    endValue?: unknown;
  }) => void;
  /** Render pointer cursor over interactive marks. */
  interactive?: boolean;
}

export default function EChartClient({
  option,
  className,
  ariaLabel,
  group,
  onClick,
  onDataZoom,
  onBucketFocus,
  interactive,
}: EChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<EChartsType | null>(null);
  const previousOption = useRef<EChartsCoreOption | null>(null);
  const focusRef = useRef(onBucketFocus);
  focusRef.current = onBucketFocus;
  const onClickRef = useRef(onClick);
  const onDataZoomRef = useRef(onDataZoom);
  onClickRef.current = onClick;
  onDataZoomRef.current = onDataZoom;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    instanceRef.current = chart;

    const handleClick = (params: ECElementEvent) => {
      onClickRef.current?.(params);
    };
    const handleDataZoom = (params: unknown) => {
      if (typeof params === "object" && params !== null) {
        onDataZoomRef.current?.(
          params as {
            start?: number;
            end?: number;
            startValue?: unknown;
            endValue?: unknown;
          },
        );
      }
    };

    chart.on("updateAxisPointer", (event: unknown) => {
      if (!focusRef.current) return;
      const { axesInfo } = event as {
        axesInfo?: { axisDim: string; value: unknown }[];
      };
      const index = axesInfo?.find((axis) => axis.axisDim === "x")?.value;
      if (typeof index === "number" && Number.isInteger(index))
        focusRef.current(index);
    });
    chart.on("click", handleClick);
    chart.on("datazoom", handleDataZoom);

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
      chart.off("click", handleClick);
      chart.off("datazoom", handleDataZoom);
      if (!chart.isDisposed()) {
        chart.dispose();
      }
      instanceRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    if (group) {
      chart.group = group;
      echarts.connect(group);
    } else {
      chart.group = "";
    }
  }, [group]);

  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const effectiveOption: EChartsCoreOption = reducedMotion
      ? {
          ...option,
          animation: false,
          ...(Array.isArray(option.series)
            ? {
                series: option.series.map((s) =>
                  s &&
                  typeof s === "object" &&
                  (s as { type?: unknown }).type === "pie"
                    ? {
                        ...(s as Record<string, unknown>),
                        emphasis: {
                          ...(s as { emphasis?: Record<string, unknown> })
                            .emphasis,
                          scale: false,
                        },
                      }
                    : s,
                ),
              }
            : {}),
        }
      : option;
    chart.setOption(effectiveOption, { notMerge: true, lazyUpdate: true });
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
  }, [option]);

  return (
    <div
      ref={containerRef}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      className={className}
      style={{
        width: "100%",
        height: "100%",
        cursor: interactive ? "pointer" : undefined,
      }}
    />
  );
}
