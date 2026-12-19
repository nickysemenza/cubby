import { BarChart, LineChart, ScatterChart } from "echarts/charts";
import {
  AriaComponent,
  AxisPointerComponent,
  BrushComponent,
  ToolboxComponent,
  DataZoomComponent,
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import type {
  ECElementEvent,
  EChartsCoreOption,
  EChartsType,
} from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";

import { useChartTokens, type ChartTokens } from "~/lib/chart-theme";

import { ChartRange } from "./chart-range";
import {
  defaultEChartSpecialistLoader,
  detectEChartSpecialists,
  snapshotLoadedSpecialists,
  type EChartSpecialistKey,
  type EChartSpecialistLoader,
} from "./echarts-specialists";
import {
  BucketSync,
  brushRange,
  extractAxisPointerTriggerOn,
  normalizeBucket,
  stepBucketIndex,
} from "./echarts-sync";

echarts.use([
  BarChart,
  LineChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  AxisPointerComponent,
  BrushComponent,
  ToolboxComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  AriaComponent,
  CanvasRenderer,
]);

export type EChartClickEvent = ECElementEvent;

/** Declarative ECharts `dispatchAction({ type: "highlight" | "downplay" })` target. */
export interface EChartHighlightTarget {
  seriesId?: string;
  seriesIndex?: number;
  dataIndex?: number;
  name?: string;
}

function highlightTargetsKey(
  targets: readonly EChartHighlightTarget[] | null | undefined,
): string {
  if (!targets || targets.length === 0) return "";
  return targets
    .map(
      (t) =>
        `${t.seriesId ?? ""}|${t.seriesIndex ?? ""}|${t.dataIndex ?? ""}|${t.name ?? ""}`,
    )
    .join(";");
}

function dispatchHighlightTargets(
  chart: EChartsType,
  type: "highlight" | "downplay",
  targets: readonly EChartHighlightTarget[],
) {
  if (chart.isDisposed() || targets.length === 0) return;
  if (targets.length === 1) {
    chart.dispatchAction({ type, ...targets[0] });
    return;
  }
  chart.dispatchAction({
    type,
    batch: targets.map((t) => ({ ...t })),
  });
}

export interface EChartKeyboardNavigation {
  /** Total selectable buckets along the primary axis. */
  bucketCount: number;
  /** Accessible label for the keyboard scrubber; defaults to `ariaLabel`. */
  label?: string;
  /** Screen-reader text for the focused bucket index. */
  describeBucket?: (index: number) => string;
  /** Invoked on Enter/Space for the focused bucket. */
  onSelectBucket?: (index: number) => void;
  /** Invoked on Escape; falls back to `onBucketLeave`. */
  onClear?: () => void;
}

export interface EChartProps {
  option: EChartsCoreOption;
  className?: string;
  /** Accessible label for screen readers. */
  ariaLabel?: string;
  /** Accessible summary/description linked via `aria-describedby`. */
  ariaDescription?: string;
  /** Opt-in ECharts aria decal patterns for color-independent differentiation. */
  decal?: boolean;
  /** `canvas` (default) for full-size charts; `svg` for frameless micro-charts
   * so table rows never allocate Canvas backing stores. Fixed per mount. */
  renderer?: "canvas" | "svg";
  /**
   * Enable ZRender dirty-rectangle rendering for canvas charts (default true
   * for `canvas`, ignored for `svg`). Fixed per mount.
   */
  useDirtyRect?: boolean;
  /**
   * Defer initialization until the chart approaches the viewport and pause
   * option/resize updates while offscreen or in a hidden tab (default true).
   * Safely reactivates without reinitializing once visible again.
   */
  deferOffscreen?: boolean;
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
  /**
   * Programmatic linked-highlight targets driven via ECharts `dispatchAction`
   * (`highlight` / `downplay`) without reinitializing the chart or replacing
   * its option. Cleared when null or empty.
   */
  highlightTargets?: readonly EChartHighlightTarget[] | null;
  /** Optional built-in keyboard navigation for charts without an external ScrubRange. */
  keyboardNavigation?: EChartKeyboardNavigation;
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
  /** Optional chart initializer override for testing or custom ZRender hooks. */
  initChart?: typeof echarts.init;
  /** Optional specialist module loader override for testing on-demand loading. */
  specialistLoader?: EChartSpecialistLoader;
}

const BRUSH_CURSOR = {
  type: "takeGlobalCursor",
  key: "brush",
  brushOption: { brushType: "lineX", brushMode: "single" },
} as const;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const media = window.matchMedia?.(REDUCED_MOTION_QUERY);
  media?.addEventListener?.("change", onChange);
  return () => media?.removeEventListener?.("change", onChange);
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false),
    () => false,
  );
}

function subscribeDocumentHidden(onChange: () => void) {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

function useDocumentHidden() {
  return useSyncExternalStore(
    subscribeDocumentHidden,
    () =>
      typeof document !== "undefined" && document.visibilityState === "hidden",
    () => false,
  );
}

function withMotionBrushAndAria(
  option: EChartsCoreOption,
  tokens: ChartTokens,
  {
    reducedMotion,
    brush,
    cursorLocked,
    decal,
    enableAutoAriaLabel,
  }: {
    reducedMotion: boolean;
    brush: boolean;
    cursorLocked: boolean;
    decal: boolean;
    enableAutoAriaLabel: boolean;
  },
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
      toolbox: { show: false },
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
  if (cursorLocked) {
    next = {
      ...next,
      axisPointer: {
        ...(typeof next.axisPointer === "object" && next.axisPointer !== null
          ? next.axisPointer
          : {}),
        triggerOn: "none",
      },
    };
  }
  if (decal || (enableAutoAriaLabel && next.aria === undefined)) {
    const existingAria =
      typeof next.aria === "object" && next.aria !== null
        ? (next.aria as Record<string, unknown>)
        : {};
    const existingLabel =
      typeof existingAria.label === "object" && existingAria.label !== null
        ? (existingAria.label as Record<string, unknown>)
        : {};
    const existingDecal =
      typeof existingAria.decal === "object" && existingAria.decal !== null
        ? (existingAria.decal as Record<string, unknown>)
        : {};
    next = {
      ...next,
      aria: {
        ...existingAria,
        enabled: true,
        label: {
          enabled: enableAutoAriaLabel,
          ...existingLabel,
        },
        ...(decal
          ? {
              decal: {
                ...existingDecal,
                show: true,
              },
            }
          : {}),
      },
    };
  }
  return next;
}

interface AppliedStructuralInputs {
  option: EChartsCoreOption;
  brushSelect: boolean;
  tokens: ChartTokens;
  reducedMotion: boolean;
  decal: boolean;
  enableAutoAriaLabel: boolean;
}

export default function EChartClient({
  option,
  className,
  ariaLabel,
  ariaDescription,
  decal = false,
  renderer = "canvas",
  useDirtyRect,
  deferOffscreen = true,
  onClick,
  onDataZoom,
  onBucketFocus,
  onBucketLeave,
  activeBucketIndex,
  cursorLocked = false,
  highlightTargets,
  keyboardNavigation,
  onMarkHover,
  brushSelect = false,
  onBrushRange,
  interactive,
  initChart = echarts.init,
  specialistLoader = defaultEChartSpecialistLoader,
}: EChartProps) {
  const tokens = useChartTokens();
  const reducedMotion = usePrefersReducedMotion();
  const documentHidden = useDocumentHidden();
  const descriptionId = useId();
  const dirtyRect = useDirtyRect ?? renderer === "canvas";

  const supportsIO = typeof IntersectionObserver !== "undefined";
  const shouldObserve = deferOffscreen && supportsIO;
  const [isIntersecting, setIsIntersecting] = useState(!shouldObserve);
  const [hasEnteredViewport, setHasEnteredViewport] = useState(!shouldObserve);
  const [specialistError, setSpecialistError] = useState(false);
  const isActive = hasEnteredViewport && isIntersecting && !documentHidden;

  const containerRef = useRef<HTMLSpanElement>(null);
  const instanceRef = useRef<EChartsType | null>(null);
  const instanceSpecialistsRef = useRef<ReadonlySet<EChartSpecialistKey>>(
    new Set(),
  );
  const cleanupChartRef = useRef<(() => void) | null>(null);
  const previousOption = useRef<EChartsCoreOption | null>(null);
  const appliedInputsRef = useRef<AppliedStructuralInputs | null>(null);
  const appliedCursorLockedRef = useRef<boolean | null>(null);
  const appliedHighlightRef = useRef<readonly EChartHighlightTarget[]>([]);
  const pendingResizeRef = useRef<{ width: number; height: number } | null>(
    null,
  );
  const optionLoadSeqRef = useRef(0);
  const optionRef = useRef(option);
  optionRef.current = option;
  const cursorLockedRef = useRef(cursorLocked);
  cursorLockedRef.current = cursorLocked;
  const activeBucketRef = useRef(activeBucketIndex);
  activeBucketRef.current = activeBucketIndex;
  const highlightTargetsRef = useRef(highlightTargets);
  highlightTargetsRef.current = highlightTargets;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const highlightKey = highlightTargetsKey(highlightTargets);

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

  useEffect(() => {
    if (!shouldObserve) {
      setIsIntersecting(true);
      setHasEnteredViewport(true);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const visible = entry.isIntersecting;
        setIsIntersecting(visible);
        if (visible) setHasEnteredViewport(true);
      },
      { rootMargin: "200px 0px", threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [shouldObserve]);

  // Dispose the active ECharts instance on unmount or when mount-scoped
  // renderer/initializer inputs change.
  useEffect(() => {
    return () => {
      cleanupChartRef.current?.();
      cleanupChartRef.current = null;
    };
  }, [renderer, dirtyRect, sync, initChart, specialistLoader]);

  // Structural option updates and on-demand specialist mounting:
  // - Keeps common Canvas charts synchronous on mount with zero reinit.
  // - Loads required specialists BEFORE `initChart()` so ECharts' `Scheduler`
  //   snapshots every specialist's layout/visual/processor handler at init time.
  // - Recreates an existing instance only when switching to a specialist that
  //   was not yet registered when that instance was initialized.
  // - Never re-runs on cursor/pin/highlight changes and defers while offscreen
  //   or hidden.
  useEffect(() => {
    if (!isActive) return;
    const el = containerRef.current;
    if (!el) return;

    const flushResize = (chart: EChartsType, targetEl: HTMLSpanElement) => {
      const pending = pendingResizeRef.current;
      pendingResizeRef.current = null;
      if (pending && pending.width > 0 && pending.height > 0) {
        chart.resize(pending);
      } else if (
        targetEl.clientWidth > 0 &&
        targetEl.clientHeight > 0 &&
        (chart.getWidth() !== targetEl.clientWidth ||
          chart.getHeight() !== targetEl.clientHeight)
      ) {
        chart.resize({
          width: targetEl.clientWidth,
          height: targetEl.clientHeight,
        });
      }
    };

    const mountChart = (targetEl: HTMLSpanElement): EChartsType => {
      cleanupChartRef.current?.();
      cleanupChartRef.current = null;

      const loadedAtInit = snapshotLoadedSpecialists(specialistLoader);
      const chart = initChart(targetEl, undefined, {
        renderer,
        useDirtyRect: dirtyRect,
      });
      instanceRef.current = chart;
      instanceSpecialistsRef.current = loadedAtInit;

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
        if (
          appliedHighlightRef.current.length > 0 &&
          normalizeBucket(activeBucketRef.current) === null
        ) {
          dispatchHighlightTargets(
            chart,
            "highlight",
            appliedHighlightRef.current,
          );
        }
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
        if (!chart.isDisposed()) {
          chart.dispatchAction({ type: "brush", areas: [] });
        }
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
              if (!isActiveRef.current) {
                pendingResizeRef.current = { width, height };
                return;
              }
              pendingResizeRef.current = null;
              if (rafId) cancelAnimationFrame(rafId);
              rafId = requestAnimationFrame(() => {
                rafId = 0;
                if (instanceRef.current !== chart || chart.isDisposed()) {
                  return;
                }
                if (!isActiveRef.current || !appliedInputsRef.current) {
                  pendingResizeRef.current = { width, height };
                  return;
                }
                chart.resize({ width, height });
              });
            })
          : null;

      resizeObserver?.observe(targetEl);

      cleanupChartRef.current = () => {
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
        if (instanceRef.current === chart) {
          instanceRef.current = null;
          instanceSpecialistsRef.current = new Set();
          previousOption.current = null;
          appliedInputsRef.current = null;
          appliedCursorLockedRef.current = null;
          appliedHighlightRef.current = [];
          pendingResizeRef.current = null;
          sync.reset();
        }
      };

      return chart;
    };

    const enableAutoAriaLabel = !ariaLabel;
    const existingChart = instanceRef.current;
    const hasLiveChart = existingChart !== null && !existingChart.isDisposed();
    const prevApplied = appliedInputsRef.current;
    const structuralChanged =
      !hasLiveChart ||
      !prevApplied ||
      prevApplied.option !== option ||
      prevApplied.brushSelect !== brushSelect ||
      prevApplied.tokens !== tokens ||
      prevApplied.reducedMotion !== reducedMotion ||
      prevApplied.decal !== decal ||
      prevApplied.enableAutoAriaLabel !== enableAutoAriaLabel;

    if (!structuralChanged) {
      // Invalidate any superseded specialist load and clear error fallback if
      // we returned to an already-applied option reference.
      optionLoadSeqRef.current += 1;
      setSpecialistError(false);
      // Reactivated with no structural change: flush any deferred resize only.
      flushResize(existingChart, el);
      return;
    }

    const requiredSpecialists = detectEChartSpecialists(option, { renderer });
    const seq = ++optionLoadSeqRef.current;

    const applyOption = (): Animation | undefined => {
      const currentEl = containerRef.current;
      if (!currentEl) return undefined;

      const current = instanceRef.current;
      const chart =
        !current ||
        current.isDisposed() ||
        requiredSpecialists.some(
          (key) => !instanceSpecialistsRef.current.has(key),
        )
          ? mountChart(currentEl)
          : current;

      const currentCursorLocked = cursorLockedRef.current;
      const next = withMotionBrushAndAria(option, tokens, {
        reducedMotion,
        brush: brushSelect,
        cursorLocked: currentCursorLocked,
        decal,
        enableAutoAriaLabel,
      });

      chart.setOption(
        next,
        // A lazy replacement leaves the previous marks mounted while their data
        // is gone. Opening an inspector then throws on the outgoing mouseout.
        { notMerge: true },
      );
      appliedInputsRef.current = {
        option,
        brushSelect,
        tokens,
        reducedMotion,
        decal,
        enableAutoAriaLabel,
      };
      appliedCursorLockedRef.current = currentCursorLocked;
      // A fresh option drops the previous tip; restore immediately if pinned/active.
      sync.reset();
      if (brushSelect) chart.dispatchAction(BRUSH_CURSOR);
      // If the container just became visible after initial mount (e.g. tab switch),
      // ensure dimensions match before painting.
      flushResize(chart, currentEl);
      if (activeBucketRef.current !== undefined) {
        sync.apply(chart, normalizeBucket(activeBucketRef.current));
      }
      appliedHighlightRef.current = [];
      const currentHighlights = highlightTargetsRef.current ?? [];
      if (currentHighlights.length > 0) {
        dispatchHighlightTargets(chart, "highlight", currentHighlights);
        appliedHighlightRef.current = currentHighlights;
      }
      // Fade the new plot as one layer. Historical values are never tweened
      // and pointer events do not schedule a new animation.
      const previous = previousOption.current;
      previousOption.current = option;
      if (
        !previous ||
        renderer === "svg" ||
        previous.series === option.series ||
        reducedMotion ||
        !currentEl.animate
      ) {
        return undefined;
      }
      return currentEl.animate([{ opacity: 0.72 }, { opacity: 1 }], {
        duration: 150,
        easing: "ease-out",
      });
    };

    if (
      requiredSpecialists.length === 0 ||
      specialistLoader.hasLoaded(requiredSpecialists)
    ) {
      setSpecialistError(false);
      const transition = applyOption();
      return transition ? () => transition.cancel() : undefined;
    }

    let cancelled = false;
    let activeTransition: Animation | undefined;
    setSpecialistError(false);

    void specialistLoader.load(requiredSpecialists).then(
      () => {
        if (cancelled || seq !== optionLoadSeqRef.current) return;
        if (!isActiveRef.current) return;
        activeTransition = applyOption();
      },
      () => {
        if (cancelled || seq !== optionLoadSeqRef.current) return;
        setSpecialistError(true);
      },
    );

    return () => {
      cancelled = true;
      activeTransition?.cancel();
    };
  }, [
    option,
    brushSelect,
    renderer,
    dirtyRect,
    sync,
    tokens,
    reducedMotion,
    decal,
    ariaLabel,
    isActive,
    initChart,
    specialistLoader,
  ]);

  // Pin / unpin updates ONLY `axisPointer.triggerOn` via a lightweight merge,
  // avoiding full option replacement or chart reinitialization.
  useEffect(() => {
    if (!isActive) return;
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    if (!appliedInputsRef.current) return;
    if (appliedCursorLockedRef.current === cursorLocked) return;
    const unlockedTriggerOn =
      extractAxisPointerTriggerOn(optionRef.current) ?? "mousemove|click";
    chart.setOption({
      axisPointer: {
        triggerOn: cursorLocked ? "none" : unlockedTriggerOn,
      },
    });
    appliedCursorLockedRef.current = cursorLocked;
  }, [cursorLocked, isActive]);

  // Sync programmatic bucket selection without touching the chart option.
  useEffect(() => {
    if (!isActive || activeBucketIndex === undefined) return;
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    if (!appliedInputsRef.current) return;
    const normalized = normalizeBucket(activeBucketIndex);
    sync.apply(chart, normalized);
    if (normalized === null && appliedHighlightRef.current.length > 0) {
      dispatchHighlightTargets(chart, "highlight", appliedHighlightRef.current);
    }
  }, [activeBucketIndex, isActive, sync]);

  // Apply or clear linked-highlight targets via dispatchAction without option replacement.
  useEffect(() => {
    if (!isActive) return;
    const chart = instanceRef.current;
    if (!chart || chart.isDisposed()) return;
    if (!appliedInputsRef.current) return;
    if (highlightTargetsKey(appliedHighlightRef.current) === highlightKey) {
      return;
    }
    if (appliedHighlightRef.current.length > 0) {
      dispatchHighlightTargets(chart, "downplay", appliedHighlightRef.current);
    }
    const nextTargets = highlightTargetsRef.current ?? [];
    if (nextTargets.length > 0) {
      dispatchHighlightTargets(chart, "highlight", nextTargets);
      appliedHighlightRef.current = nextTargets;
    } else {
      appliedHighlightRef.current = [];
    }
  }, [highlightKey, isActive]);

  const normalizedActive = normalizeBucket(activeBucketIndex);
  const keyboardBucketCount = keyboardNavigation?.bucketCount ?? 0;
  const keyboardValue =
    normalizedActive !== null
      ? Math.min(
          Math.max(0, normalizedActive),
          Math.max(0, keyboardBucketCount - 1),
        )
      : Math.max(0, keyboardBucketCount - 1);
  const keyboardValueText =
    keyboardNavigation && keyboardBucketCount > 0
      ? (keyboardNavigation.describeBucket?.(keyboardValue) ??
        `Point ${keyboardValue + 1} of ${keyboardBucketCount}`)
      : undefined;

  const handleKeyboardKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!keyboardNavigation || keyboardBucketCount <= 0) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      keyboardNavigation.onSelectBucket?.(keyboardValue);
      return;
    }
    const next = stepBucketIndex(
      normalizedActive,
      keyboardBucketCount,
      event.key,
    );
    if (next === undefined) return;
    event.preventDefault();
    if (next === null) {
      if (keyboardNavigation.onClear) keyboardNavigation.onClear();
      else leaveRef.current?.();
    } else {
      focusRef.current?.(next);
    }
  };

  const handleKeyboardChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.currentTarget.valueAsNumber;
    if (Number.isInteger(next) && next >= 0 && next < keyboardBucketCount) {
      focusRef.current?.(next);
    }
  };

  return (
    <>
      {ariaDescription ? (
        <span id={descriptionId} className="sr-only">
          {ariaDescription}
        </span>
      ) : null}
      {keyboardNavigation && keyboardBucketCount > 0 ? (
        <ChartRange
          className="sr-only"
          min={0}
          max={keyboardBucketCount - 1}
          step={1}
          value={keyboardValue}
          aria-label={keyboardNavigation.label ?? ariaLabel ?? "Chart"}
          aria-valuetext={keyboardValueText}
          aria-keyshortcuts="ArrowLeft ArrowRight Home End Enter Escape"
          onKeyDown={handleKeyboardKeyDown}
          onChange={handleKeyboardChange}
          onBlur={() => leaveRef.current?.()}
        />
      ) : null}
      {specialistError ? (
        <output
          data-echart-fallback="specialist-error"
          className={className}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            height: "100%",
          }}
        >
          <span className="px-3 text-center text-xs text-muted-foreground">
            {ariaLabel
              ? `${ariaLabel} is currently unavailable.`
              : "Chart view is currently unavailable."}
          </span>
        </output>
      ) : null}
      <span
        ref={containerRef}
        role={ariaLabel && !specialistError ? "img" : undefined}
        aria-label={specialistError ? undefined : ariaLabel}
        aria-describedby={
          ariaDescription && !specialistError ? descriptionId : undefined
        }
        aria-hidden={specialistError ? true : undefined}
        data-echart-deferred={!hasEnteredViewport ? "true" : undefined}
        className={specialistError ? undefined : className}
        style={{
          display: "block",
          width: "100%",
          height: specialistError ? 0 : "100%",
          overflow: specialistError ? "hidden" : undefined,
          cursor: interactive ? "pointer" : undefined,
        }}
      />
    </>
  );
}
