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
  useSyncExternalStore,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
} from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { useColorScheme } from "~/lib/hooks/use-appearance";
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

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const media = window.matchMedia?.(REDUCED_MOTION);
  media?.addEventListener?.("change", onChange);
  return () => media?.removeEventListener?.("change", onChange);
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia?.(REDUCED_MOTION).matches ?? false),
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
    maxPoints !== undefined &&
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
  const d = new Date(time * 1_000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/**
 * Zero-rAF static SVG snapshot rendered whenever the stream is paused,
 * offscreen, or in a hidden tab so `liveline` consumes zero background CPU.
 */
function StaticLivelineFallback({
  data,
  value,
  color,
  referenceLine,
  formatValue,
  paused,
  loading,
  emptyText,
}: {
  data: readonly LivelinePoint[];
  value: number;
  color: string;
  referenceLine?: ReferenceLine;
  formatValue: (value: number) => string;
  paused: boolean;
  loading: boolean;
  emptyText?: string;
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
  if (data.length === 0) {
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

  let minVal = data[0]!.value;
  let maxVal = data[0]!.value;
  for (const pt of data) {
    if (pt.value < minVal) minVal = pt.value;
    if (pt.value > maxVal) maxVal = pt.value;
  }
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
  const refY =
    referenceLine && Number.isFinite(referenceLine.value)
      ? toY(referenceLine.value)
      : null;

  return (
    <div
      data-slot="liveline-static"
      data-state={paused ? "paused" : "deferred"}
      className="relative size-full select-none"
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        className="size-full"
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
        <circle cx={toX(last.time)} cy={toY(last.value)} r={2.5} fill={color} />
      </svg>
      <span className="pointer-events-none absolute top-1 right-1.5 rounded bg-background/80 px-1.5 py-0.5 font-mono text-2xs text-foreground tabular-nums">
        {formatValue(value)}
        {paused ? " · paused" : ""}
      </span>
    </div>
  );
}

export interface LivelineCardProps {
  data: LivelinePoint[];
  /** The latest value; Liveline eases the line toward it. */
  value: number;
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

/**
 * Real-time streaming telemetry (live context tokens, tool latency) on a
 * Liveline canvas in Orchard chrome: grid, minimal badge, scrub, reference
 * line. Unmounts the 60fps canvas when paused, offscreen, or in a hidden tab
 * so zero background rAF work runs; reduced motion turns off the pulse and
 * snaps instead of easing.
 */
export function LivelineCard({
  data,
  value,
  color,
  theme,
  window: windowSecs,
  paused = false,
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
  const reducedMotion = usePrefersReducedMotion();
  const documentHidden = useDocumentHidden();
  const summaryId = useId();
  const containerRef = useRef<HTMLElement>(null);

  const supportsIO = typeof IntersectionObserver !== "undefined";
  const shouldObserve = deferOffscreen && supportsIO;
  const [isIntersecting, setIsIntersecting] = useState(!shouldObserve);
  const [internalPaused, setInternalPaused] = useState(false);
  const effectivelyPaused = paused || internalPaused;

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
  }, [shouldObserve]);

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

  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const maxIndex = Math.max(0, displayedData.length - 1);
  const clampedFocus =
    focusedIndex !== null
      ? Math.min(Math.max(0, focusedIndex), maxIndex)
      : maxIndex;
  const focusedPoint = displayedData[clampedFocus];

  const summaryText = useMemo(() => {
    if (loading) return `${ariaLabel}: loading.`;
    if (displayedData.length === 0) {
      return `${ariaLabel}: ${emptyText ?? "no observations yet"}.`;
    }
    let minVal = displayedData[0]!.value;
    let maxVal = displayedData[0]!.value;
    for (const pt of displayedData) {
      if (pt.value < minVal) minVal = pt.value;
      if (pt.value > maxVal) maxVal = pt.value;
    }
    const status = effectivelyPaused ? "paused" : "live";
    return `${ariaLabel}, ${status}. Latest ${formatValue(displayedValue)}, range ${formatValue(minVal)} to ${formatValue(maxVal)} across ${displayedData.length} observations.`;
  }, [
    ariaLabel,
    displayedData,
    displayedValue,
    effectivelyPaused,
    emptyText,
    formatValue,
    loading,
  ]);

  const handleTogglePause = () => {
    const next = !effectivelyPaused;
    if (!paused) setInternalPaused(next);
    onPausedChange?.(next);
  };

  const emitHoverForIndex = (index: number | null) => {
    setFocusedIndex(index);
    if (index === null) {
      onHover?.(null);
      return;
    }
    const pt = displayedData[index];
    if (pt) {
      onHover?.({ time: pt.time, value: pt.value, x: 0, y: 0 });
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
      emitHoverForIndex(null);
    }
  };

  return (
    <section
      ref={containerRef}
      data-slot="liveline-card"
      data-streaming={shouldStream ? "active" : "idle"}
      aria-label={ariaLabel}
      aria-describedby={summaryId}
      className={cn(
        "relative min-w-0 rounded-sm has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring",
        className,
      )}
      style={{ height }}
    >
      <span id={summaryId} className="sr-only">
        {summaryText}
      </span>
      {displayedData.length > 0 ? (
        <ChartRange
          announce={effectivelyPaused}
          className="sr-only"
          min={0}
          max={maxIndex}
          step={1}
          value={clampedFocus}
          aria-label={`${ariaLabel} observations`}
          aria-valuetext={
            focusedPoint
              ? `${formatTime(focusedPoint.time)}: ${formatValue(focusedPoint.value)}`
              : undefined
          }
          aria-keyshortcuts="ArrowLeft ArrowRight Home End Escape"
          onChange={handleScrubChange}
          onKeyDown={handleScrubKeyDown}
          onFocus={() => emitHoverForIndex(clampedFocus)}
          onBlur={() => emitHoverForIndex(null)}
        />
      ) : null}
      {allowPauseToggle ? (
        <button
          type="button"
          onClick={handleTogglePause}
          aria-pressed={effectivelyPaused}
          className="absolute top-1 left-1.5 z-10 rounded bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {effectivelyPaused ? "Resume" : "Pause"}
        </button>
      ) : null}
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
          onHover={onHover}
          pulse={!reducedMotion}
          lerpSpeed={reducedMotion ? 1 : undefined}
          style={{ width: "100%", height: "100%" }}
        />
      ) : (
        <StaticLivelineFallback
          data={displayedData}
          value={displayedValue}
          color={resolvedColor}
          referenceLine={referenceLine}
          formatValue={formatValue}
          paused={effectivelyPaused}
          loading={loading}
          emptyText={emptyText}
        />
      )}
    </section>
  );
}
