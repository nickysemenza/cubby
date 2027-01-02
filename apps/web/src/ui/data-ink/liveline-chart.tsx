import { cn } from "cn";
import type {
  HoverPoint,
  Liveline,
  LivelinePoint,
  ReferenceLine,
} from "liveline";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatInstant } from "~/lib/date-format";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { useDocumentHidden } from "~/lib/hooks/use-document-hidden";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { formatDecimal } from "~/lib/number-format";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

import { ChartRange } from "./chart-range";

const DEFAULT_MAX_POINTS = 600;

function LiveBox() {
  return <div style={{ width: "100%", height: "100%" }} />;
}

/** Client-only: Liveline paints a 60fps canvas the server never sees. */
const LazyLiveline = browserOnlyLazy<ComponentProps<typeof Liveline>>(
  import.meta.env.SSR
    ? null
    : () => import("liveline").then((module) => ({ default: module.Liveline })),
  LiveBox,
);

/**
 * Bound streaming point retention to the visible window (with a 1.5× lookback
 * plus one left-edge anchor) and a hard point cap so long-running telemetry
 * never grows memory or canvas work unbounded. Never mutates `data`.
 */
export function retainLivelinePoints(
  data: readonly LivelinePoint[],
  {
    windowSecs,
    maxPoints = DEFAULT_MAX_POINTS,
  }: { windowSecs?: number; maxPoints?: number } = {},
): LivelinePoint[] {
  const valid: LivelinePoint[] = [];
  for (const point of data) {
    if (Number.isFinite(point.time) && Number.isFinite(point.value)) {
      valid.push(point);
    }
  }
  if (valid.length === 0) return [];

  let sliced = valid;
  if (
    windowSecs !== undefined &&
    Number.isFinite(windowSecs) &&
    windowSecs > 0 &&
    sliced.length > 2
  ) {
    const latest = sliced[sliced.length - 1]!.time;
    const cutoff = latest - windowSecs * 1.5;
    let firstInWindow = sliced.length - 1;
    for (let i = 0; i < sliced.length; i++) {
      if (sliced[i]!.time >= cutoff) {
        firstInWindow = i;
        break;
      }
    }
    const startIndex = Math.max(0, firstInWindow - 1);
    if (startIndex > 0) {
      sliced = sliced.slice(startIndex);
    }
  }

  if (
    Number.isFinite(maxPoints) &&
    maxPoints > 0 &&
    sliced.length > maxPoints
  ) {
    sliced = sliced.slice(sliced.length - Math.floor(maxPoints));
  }

  return sliced;
}

function defaultFormatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : formatDecimal(value, 2);
}

function defaultFormatTime(time: number): string {
  return formatInstant(new Date(time * 1_000), "clock");
}

/** Find the point index nearest to a horizontal fraction `[0..1]` along the series. */
function nearestPointIndex(
  data: readonly LivelinePoint[],
  fraction: number,
): number {
  const clamped = Math.min(1, Math.max(0, fraction));
  if (data.length <= 1) return 0;
  const minTime = data[0]!.time;
  const maxTime = data[data.length - 1]!.time;
  const span = maxTime - minTime;
  if (span <= 1e-6) {
    return Math.min(data.length - 1, Math.round(clamped * (data.length - 1)));
  }
  const targetTime = minTime + clamped * span;
  let bestIndex = 0;
  let bestDistance = Math.abs(data[0]!.time - targetTime);
  for (let i = 1; i < data.length; i += 1) {
    const distance = Math.abs(data[i]!.time - targetTime);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/**
 * Zero-rAF static SVG snapshot rendered whenever the stream is paused,
 * offscreen, or in a hidden tab so `liveline` consumes zero background CPU.
 * Supports pointer hover, click-to-lock, and explicit Y/X axis bounds.
 */
function StaticLivelineFallback({
  data,
  range,
  color,
  referenceLine,
  formatValue,
  formatTime,
  ariaLabel,
  paused,
  loading,
  emptyText,
  activeIndex,
  locked,
  showAxisLabels,
  onInspect,
  onToggleLock,
  onClearLock,
}: {
  data: readonly LivelinePoint[];
  range: { min: number; max: number } | null;
  color: string;
  referenceLine?: ReferenceLine;
  formatValue: (value: number) => string;
  formatTime: (time: number) => string;
  ariaLabel: string;
  paused: boolean;
  loading: boolean;
  emptyText?: string;
  activeIndex: number | null;
  locked: boolean;
  showAxisLabels: boolean;
  onInspect: (index: number | null) => void;
  onToggleLock: (index: number) => void;
  onClearLock: () => void;
}) {
  if (loading) {
    return (
      <div
        data-slot="liveline-static"
        data-state="loading"
        className="flex size-full items-center justify-center text-xs text-muted-foreground"
      >
        Loading…
      </div>
    );
  }
  if (!range) {
    return (
      <div
        data-slot="liveline-static"
        data-state={paused ? "paused" : "empty"}
        className="flex size-full items-center justify-center text-xs text-muted-foreground"
      >
        {emptyText ?? "No observations yet"}
      </div>
    );
  }

  const width = 320;
  const height = 80;
  const padX = 6;
  const padY = 8;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const minTime = data[0]!.time;
  const maxTime = data[data.length - 1]!.time;
  const timeSpan = Math.max(1e-6, maxTime - minTime);

  let { min: minVal, max: maxVal } = range;
  if (referenceLine && Number.isFinite(referenceLine.value)) {
    minVal = Math.min(minVal, referenceLine.value);
    maxVal = Math.max(maxVal, referenceLine.value);
  }
  const valSpan = maxVal - minVal;
  const toX = (t: number) =>
    data.length === 1
      ? padX + innerW
      : padX + ((t - minTime) / timeSpan) * innerW;
  const toY = (v: number) =>
    valSpan <= 1e-9
      ? padY + innerH / 2
      : padY + innerH - ((v - minVal) / valSpan) * innerH;

  const pointsAttr = data
    // oxlint-disable-next-line cubby/no-raw-to-fixed -- SVG polyline geometry coordinates
    .map((pt) => `${toX(pt.time).toFixed(1)},${toY(pt.value).toFixed(1)}`)
    .join(" ");
  const last = data[data.length - 1]!;
  const inspected =
    activeIndex !== null && activeIndex >= 0 && activeIndex < data.length
      ? data[activeIndex]!
      : null;
  const refY =
    referenceLine && Number.isFinite(referenceLine.value)
      ? toY(referenceLine.value)
      : null;

  const indexFromPointer = (
    event: PointerEvent<HTMLButtonElement> | MouseEvent<HTMLButtonElement>,
  ) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - rect.left) / (rect.width || 1);
    return nearestPointIndex(data, fraction);
  };

  const handlePlotKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClearLock();
      return;
    }
    const lastIdx = data.length - 1;
    const current = activeIndex ?? lastIdx;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? lastIdx
          : event.key === "ArrowLeft"
            ? Math.max(0, current - 1)
            : event.key === "ArrowRight"
              ? Math.min(lastIdx, current + 1)
              : null;
    if (next !== null) {
      event.preventDefault();
      if (locked) onToggleLock(next);
      else onInspect(next);
    }
  };

  return (
    <div
      data-slot="liveline-static"
      data-state={paused ? "paused" : "deferred"}
      className="flex size-full flex-col gap-1 select-none"
    >
      <div className="flex min-h-0 flex-1 items-stretch gap-2">
        {showAxisLabels ? (
          <div
            data-slot="liveline-y-axis"
            aria-hidden="true"
            className="flex shrink-0 flex-col justify-between py-1 text-right font-mono text-2xs leading-none text-muted-foreground tabular-nums"
          >
            <span>{formatValue(maxVal)}</span>
            <span>{formatValue(minVal)}</span>
          </div>
        ) : null}
        <button
          type="button"
          aria-label={
            inspected
              ? `${ariaLabel}, ${formatTime(inspected.time)}: ${formatValue(inspected.value)}`
              : `${ariaLabel}, inspect snapshot`
          }
          aria-pressed={locked}
          className="relative block min-w-0 flex-1 cursor-crosshair rounded-sm border-0 bg-transparent p-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onPointerMove={(event) => onInspect(indexFromPointer(event))}
          onPointerLeave={() => onInspect(null)}
          onClick={(event) =>
            onToggleLock(
              event.detail === 0
                ? (activeIndex ?? data.length - 1)
                : indexFromPointer(event),
            )
          }
          onKeyDown={handlePlotKeyDown}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            className="pointer-events-none size-full"
          >
            {refY !== null ? (
              <line
                x1={padX}
                x2={width - padX}
                y1={refY}
                y2={refY}
                stroke="var(--border)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
            ) : null}
            {inspected ? (
              <line
                data-slot="liveline-cursor-line"
                x1={toX(inspected.time)}
                x2={toX(inspected.time)}
                y1={0}
                y2={height}
                stroke="var(--foreground)"
                strokeOpacity={0.28}
                strokeWidth={1}
              />
            ) : null}
            {data.length >= 2 ? (
              <polyline
                fill="none"
                stroke={color}
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={pointsAttr}
              />
            ) : null}
            <circle
              cx={toX(last.time)}
              cy={toY(last.value)}
              r={2.5}
              fill={color}
            />
            {inspected ? (
              <circle
                data-slot="liveline-cursor-dot"
                cx={toX(inspected.time)}
                cy={toY(inspected.value)}
                r={3.5}
                fill={color}
                stroke="var(--card)"
                strokeWidth={1.5}
              />
            ) : null}
          </svg>
        </button>
      </div>
      {showAxisLabels && data.length >= 2 ? (
        <div
          data-slot="liveline-x-axis"
          aria-hidden="true"
          className="flex items-center justify-between gap-2 font-mono text-2xs leading-none text-muted-foreground tabular-nums"
        >
          <span>{formatTime(minTime)}</span>
          <span>{formatTime(maxTime)}</span>
        </div>
      ) : null}
    </div>
  );
}

function LivelineHeader({
  title,
  activePoint,
  displayedValue,
  rangeLabel,
  loading,
  hasRange,
  effectivelyPaused,
  staticLocked,
  allowPauseToggle,
  formatTime,
  formatValue,
  onClearLock,
  onTogglePause,
}: {
  title?: ReactNode;
  activePoint: { time: number; value: number } | null;
  displayedValue: number;
  rangeLabel: string | null;
  loading: boolean;
  hasRange: boolean;
  effectivelyPaused: boolean;
  staticLocked: boolean;
  allowPauseToggle: boolean;
  formatTime: (time: number) => string;
  formatValue: (value: number) => string;
  onClearLock: () => void;
  onTogglePause: () => void;
}) {
  return (
    <div
      data-slot="liveline-header"
      className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs"
    >
      <div
        aria-live="polite"
        className="flex min-w-0 flex-wrap items-baseline gap-x-2"
      >
        {title != null ? (
          <span className="text-muted-foreground">{title}</span>
        ) : null}
        {activePoint ? (
          <>
            {title != null ? (
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
            ) : null}
            <span
              data-slot="liveline-readout"
              className="font-mono font-medium text-foreground tabular-nums"
            >
              {formatTime(activePoint.time)}: {formatValue(activePoint.value)}
            </span>
            {staticLocked ? (
              <button
                type="button"
                onClick={onClearLock}
                className="relative inline-flex items-center rounded-chip bg-info-surface px-1 py-0.5 font-mono text-2xs leading-none text-info hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
              >
                Locked · Esc
              </button>
            ) : null}
          </>
        ) : !loading && hasRange ? (
          <>
            {title != null ? (
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
            ) : null}
            <span
              data-slot="liveline-readout"
              className="font-mono text-foreground tabular-nums"
            >
              {formatValue(displayedValue)}
              {effectivelyPaused ? " · paused" : ""}
            </span>
          </>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {rangeLabel && !loading ? (
          <span
            data-slot="liveline-range"
            className="font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
          >
            {rangeLabel}
          </span>
        ) : null}
        {allowPauseToggle ? (
          <button
            type="button"
            onClick={onTogglePause}
            aria-pressed={effectivelyPaused}
            className="relative rounded-chip bg-well px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
          >
            {effectivelyPaused ? "Resume" : "Pause"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

interface LivelineCardProps {
  data: LivelinePoint[];
  /** The latest value; Liveline eases the line toward it. */
  value: number;
  /** Optional caption shown in the inline readout header. */
  title?: ReactNode;
  /** Optional secondary detail shown beneath the header. */
  detail?: ReactNode;
  /** Show the inline readout and range header above the plot (default true). */
  showHeader?: boolean;
  /** Show Y-axis min/max and X-axis time bounds in the static view (default true). */
  showAxisLabels?: boolean;
  /** CSS color; defaults to `--chart-1`. */
  color?: string;
  /** Override the ambient color scheme when the host has its own theme. */
  theme?: "light" | "dark";
  /** Visible window in seconds. */
  window?: number;
  /** Pause live animation and freeze the displayed snapshot with zero rAF CPU. */
  paused?: boolean;
  /** Optional callback when the built-in pause toggle is used. */
  onPausedChange?: (paused: boolean) => void;
  /** Render a compact inline Pause/Resume button inside the card (default false). */
  allowPauseToggle?: boolean;
  loading?: boolean;
  emptyText?: string;
  referenceLine?: ReferenceLine;
  formatValue?: (value: number) => string;
  formatTime?: (time: number) => string;
  onHover?: (point: HoverPoint | null) => void;
  /** Accessible summary of what streams, such as "Context tokens, live". */
  ariaLabel: string;
  /** Maximum retained points passed to the renderer (default 600). */
  maxPoints?: number;
  /** Pause live canvas rendering while scrolled offscreen (default true). */
  deferOffscreen?: boolean;
  /** Plot height in px. */
  height?: number;
  className?: string;
}

function useElementIntersecting(
  containerRef: RefObject<HTMLElement | null>,
  deferOffscreen: boolean,
): boolean {
  const supportsIO = typeof IntersectionObserver !== "undefined";
  const shouldObserve = deferOffscreen && supportsIO;
  const [isIntersecting, setIsIntersecting] = useState(!shouldObserve);

  useEffect(() => {
    if (!shouldObserve) {
      setIsIntersecting(true);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setIsIntersecting(entry.isIntersecting);
      },
      { rootMargin: "100px 0px", threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef, shouldObserve]);

  return isIntersecting;
}

function computeLivelineRange(
  data: readonly LivelinePoint[],
): { min: number; max: number } | null {
  const first = data[0];
  if (!first) return null;
  let min = first.value;
  let max = first.value;
  for (const point of data) {
    if (point.value < min) min = point.value;
    if (point.value > max) max = point.value;
  }
  return { min, max };
}

function formatLivelineSummary(args: {
  ariaLabel: string;
  loading: boolean;
  displayedRange: { min: number; max: number } | null;
  emptyText: string | undefined;
  effectivelyPaused: boolean;
  displayedValue: number;
  count: number;
  formatValue: (value: number) => string;
}): string {
  if (args.loading) return `${args.ariaLabel}: loading.`;
  if (!args.displayedRange) {
    return `${args.ariaLabel}: ${args.emptyText ?? "no observations yet"}.`;
  }
  const status = args.effectivelyPaused ? "paused" : "live";
  return `${args.ariaLabel}, ${status}. Latest ${args.formatValue(args.displayedValue)}, range ${args.formatValue(args.displayedRange.min)} to ${args.formatValue(args.displayedRange.max)} across ${args.count} observations.`;
}

function clampOptionalIndex(
  index: number | null,
  length: number,
): number | null {
  if (index === null || length === 0) return null;
  return Math.min(Math.max(0, index), length - 1);
}

function useLivelineInspection({
  displayedData,
  shouldStream,
  onHover,
}: {
  displayedData: readonly LivelinePoint[];
  shouldStream: boolean;
  onHover: ((point: HoverPoint | null) => void) | undefined;
}) {
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [liveHover, setLiveHover] = useState<HoverPoint | null>(null);
  const [staticHoverIndex, setStaticHoverIndex] = useState<number | null>(null);
  const [staticLockedIndex, setStaticLockedIndex] = useState<number | null>(
    null,
  );

  const maxIndex = Math.max(0, displayedData.length - 1);
  const clampedFocus =
    focusedIndex !== null
      ? Math.min(Math.max(0, focusedIndex), maxIndex)
      : maxIndex;
  const clampedStaticLock = clampOptionalIndex(
    staticLockedIndex,
    displayedData.length,
  );
  const clampedStaticHover = clampOptionalIndex(
    staticHoverIndex,
    displayedData.length,
  );
  const staticActiveIndex =
    clampedStaticLock ??
    clampedStaticHover ??
    (focusedIndex !== null && displayedData.length > 0 ? clampedFocus : null);

  const activePoint: { time: number; value: number } | null = shouldStream
    ? (liveHover ??
      (focusedIndex !== null ? (displayedData[clampedFocus] ?? null) : null))
    : staticActiveIndex !== null
      ? (displayedData[staticActiveIndex] ?? null)
      : null;

  const notifyPoint = (index: number | null) => {
    if (index === null) {
      onHover?.(null);
      return;
    }
    const pt = displayedData[index];
    if (pt) onHover?.({ time: pt.time, value: pt.value, x: 0, y: 0 });
  };

  const emitHoverForIndex = (index: number | null) => {
    setFocusedIndex(index);
    notifyPoint(index);
  };

  const handleLiveHover = (point: HoverPoint | null) => {
    setLiveHover(point);
    onHover?.(point);
  };

  const handleStaticInspect = (index: number | null) => {
    if (clampedStaticLock !== null) return;
    setStaticHoverIndex(index);
    notifyPoint(index);
  };

  const handleStaticToggleLock = (index: number) => {
    if (clampedStaticLock === index) {
      setStaticLockedIndex(null);
      setStaticHoverIndex(null);
      onHover?.(null);
      return;
    }
    setStaticLockedIndex(index);
    setStaticHoverIndex(index);
    notifyPoint(index);
  };

  const clearStaticLock = () => {
    setStaticLockedIndex(null);
    setStaticHoverIndex(null);
    setFocusedIndex(null);
    onHover?.(null);
  };

  const resetForPauseToggle = (nextPaused: boolean) => {
    if (!nextPaused) {
      setStaticLockedIndex(null);
      setStaticHoverIndex(null);
    } else {
      setLiveHover(null);
    }
  };

  const handleScrubChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.currentTarget.valueAsNumber;
    if (Number.isInteger(next) && next >= 0 && next < displayedData.length) {
      emitHoverForIndex(next);
    }
  };

  const handleScrubKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setStaticLockedIndex(null);
      setStaticHoverIndex(null);
      emitHoverForIndex(null);
    }
  };

  return {
    maxIndex,
    clampedFocus,
    focusedPoint: displayedData[clampedFocus],
    clampedStaticLock,
    staticActiveIndex,
    activePoint,
    emitHoverForIndex,
    handleLiveHover,
    handleStaticInspect,
    handleStaticToggleLock,
    clearStaticLock,
    resetForPauseToggle,
    handleScrubChange,
    handleScrubKeyDown,
  };
}

/**
 * Real-time streaming telemetry (live context tokens, tool latency) on a
 * Liveline canvas in Orchard chrome: inline readout header, range bounds,
 * grid, minimal badge, scrub, reference line. Unmounts the 60fps canvas when
 * paused, offscreen, or in a hidden tab so zero background rAF work runs while
 * preserving pointer hover, click-to-lock, and axis bounds on the static SVG.
 */
export function LivelineCard({
  data,
  value,
  title,
  detail,
  showHeader = true,
  showAxisLabels = true,
  color,
  theme,
  window: windowSecs,
  paused,
  onPausedChange,
  allowPauseToggle = false,
  loading = false,
  emptyText,
  referenceLine,
  formatValue = defaultFormatValue,
  formatTime = defaultFormatTime,
  onHover,
  ariaLabel,
  maxPoints = DEFAULT_MAX_POINTS,
  deferOffscreen = true,
  height = 120,
  className,
}: LivelineCardProps) {
  const tokens = useChartTokens();
  const scheme = useColorScheme();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const documentHidden = useDocumentHidden();
  const summaryId = useId();
  const containerRef = useRef<HTMLElement>(null);
  const isIntersecting = useElementIntersecting(containerRef, deferOffscreen);

  const [internalPaused, setInternalPaused] = useState(false);
  const effectivelyPaused = paused ?? internalPaused;

  const retained = useMemo(
    () => retainLivelinePoints(data, { windowSecs, maxPoints }),
    [data, windowSecs, maxPoints],
  );

  // Freeze a snapshot at the instant of pausing so incoming ticks do not shift
  // the paused view until resumed.
  const frozenRef = useRef<{ data: LivelinePoint[]; value: number } | null>(
    null,
  );
  if (effectivelyPaused) {
    frozenRef.current ??= { data: retained, value };
  } else {
    frozenRef.current = null;
  }
  const displayedData = frozenRef.current?.data ?? retained;
  const displayedValue = frozenRef.current?.value ?? value;
  const shouldStream =
    !effectivelyPaused && !documentHidden && isIntersecting && !loading;
  const resolvedColor = tokens.resolveColor(color ?? "var(--chart-1)");

  const inspection = useLivelineInspection({
    displayedData,
    shouldStream,
    onHover,
  });

  const displayedRange = useMemo(
    () => computeLivelineRange(displayedData),
    [displayedData],
  );
  const summaryText = useMemo(
    () =>
      formatLivelineSummary({
        ariaLabel,
        loading,
        displayedRange,
        emptyText,
        effectivelyPaused,
        displayedValue,
        count: displayedData.length,
        formatValue,
      }),
    [
      ariaLabel,
      displayedData.length,
      displayedRange,
      displayedValue,
      effectivelyPaused,
      emptyText,
      formatValue,
      loading,
    ],
  );

  const handleTogglePause = () => {
    const next = !effectivelyPaused;
    if (paused === undefined) setInternalPaused(next);
    inspection.resetForPauseToggle(next);
    onPausedChange?.(next);
  };

  const rangeLabel = displayedRange
    ? displayedRange.min === displayedRange.max
      ? formatValue(displayedRange.max)
      : `${formatValue(displayedRange.min)}–${formatValue(displayedRange.max)}`
    : null;

  return (
    <section
      ref={containerRef}
      data-slot="liveline-card"
      data-streaming={shouldStream ? "active" : "idle"}
      aria-label={ariaLabel}
      aria-describedby={summaryId}
      className={cn(
        "relative flex min-w-0 flex-col gap-1 rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring",
        className,
      )}
    >
      <span id={summaryId} className="sr-only">
        {summaryText}
      </span>
      {displayedData.length > 0 ? (
        <ChartRange
          announce={effectivelyPaused}
          className="sr-only"
          min={0}
          max={inspection.maxIndex}
          step={1}
          value={inspection.clampedFocus}
          aria-label={`${ariaLabel} observations`}
          aria-valuetext={
            inspection.focusedPoint
              ? `${formatTime(inspection.focusedPoint.time)}: ${formatValue(inspection.focusedPoint.value)}`
              : undefined
          }
          aria-keyshortcuts="ArrowLeft ArrowRight Home End Escape"
          onChange={inspection.handleScrubChange}
          onKeyDown={inspection.handleScrubKeyDown}
          onFocus={() => inspection.emitHoverForIndex(inspection.clampedFocus)}
          onBlur={() => inspection.emitHoverForIndex(null)}
        />
      ) : null}
      {showHeader ? (
        <LivelineHeader
          title={title}
          activePoint={inspection.activePoint}
          displayedValue={displayedValue}
          rangeLabel={rangeLabel}
          loading={loading}
          hasRange={displayedRange !== null}
          effectivelyPaused={effectivelyPaused}
          staticLocked={!shouldStream && inspection.clampedStaticLock !== null}
          allowPauseToggle={allowPauseToggle}
          formatTime={formatTime}
          formatValue={formatValue}
          onClearLock={inspection.clearStaticLock}
          onTogglePause={handleTogglePause}
        />
      ) : allowPauseToggle ? (
        <button
          type="button"
          onClick={handleTogglePause}
          aria-pressed={effectivelyPaused}
          className="absolute top-1 left-1.5 z-10 rounded bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
        >
          {effectivelyPaused ? "Resume" : "Pause"}
        </button>
      ) : null}
      {detail ? (
        <div className="text-xs text-muted-foreground">{detail}</div>
      ) : null}
      <div className="relative min-w-0" style={{ height }}>
        {shouldStream ? (
          <LazyLiveline
            data={displayedData}
            value={displayedValue}
            theme={theme ?? scheme}
            color={resolvedColor}
            window={windowSecs}
            grid
            badge
            badgeVariant="minimal"
            momentum={false}
            scrub
            paused={false}
            loading={false}
            emptyText={emptyText}
            referenceLine={referenceLine}
            formatValue={formatValue}
            formatTime={formatTime}
            onHover={inspection.handleLiveHover}
            pulse={!reducedMotion}
            lerpSpeed={reducedMotion ? 1 : undefined}
            style={{ width: "100%", height: "100%" }}
          />
        ) : (
          <StaticLivelineFallback
            data={displayedData}
            range={displayedRange}
            color={resolvedColor}
            referenceLine={referenceLine}
            formatValue={formatValue}
            formatTime={formatTime}
            ariaLabel={ariaLabel}
            paused={effectivelyPaused}
            loading={loading}
            emptyText={emptyText}
            activeIndex={inspection.staticActiveIndex}
            locked={inspection.clampedStaticLock !== null}
            showAxisLabels={showAxisLabels}
            onInspect={inspection.handleStaticInspect}
            onToggleLock={inspection.handleStaticToggleLock}
            onClearLock={inspection.clearStaticLock}
          />
        )}
      </div>
    </section>
  );
}
