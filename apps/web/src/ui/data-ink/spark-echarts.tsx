import { cn } from "cn";
import { useMemo, type CSSProperties, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCount, formatDecimal } from "~/lib/number-format";

import { EChart, type EChartsCoreOption } from "./echarts";
import {
  SeriesCursorProvider,
  cursorIndex,
  seriesControls,
  useHasSeriesCursor,
  useSeriesCursor,
  type SeriesCursor,
} from "./series-cursor";
import {
  bulletBarOption,
  outsideBand,
  rangePillOption,
  sparkBarsOption,
  sparkLineOption,
  sparseSparkLineOption,
  type ValuePolarity,
} from "./spark-options";

export type { ValuePolarity };

type Size = number | string;

function box(width: Size, height: Size): CSSProperties {
  return { width, height };
}

/**
 * Suppress ECharts' auto-generated chart description ("This is a chart...")
 * so micro-charts keep the caller's label on the ECharts host without
 * duplicating the outer scrub button or sr-only MicroFigure text.
 */
function withDisabledAutoAria(option: EChartsCoreOption): EChartsCoreOption {
  return {
    ...option,
    aria: { enabled: false },
  };
}

function partialAt(
  values: readonly unknown[],
  partialIndex: number | null | undefined,
  partialLast: boolean | undefined,
) {
  if (partialIndex != null) return partialIndex;
  return partialLast && values.length > 0 ? values.length - 1 : null;
}

interface ScrubProps {
  /** Bucket keys aligned with `values`. With them the spark joins the nearest
   * `SeriesCursorProvider` and scrubs by pointer, touch drag and keyboard. */
  periods?: readonly string[];
  /** Accessible name, such as "Groceries, 12 months". */
  label: string;
  /** Spoken text for one bucket; defaults to "<period>, <value>". */
  describe?: (index: number) => string;
  formatValue?: (value: number) => string;
  /** Floating hover/lock readout pill: `"auto"` (default) shows it whenever the
   * spark is standalone (not inside a `SeriesCursorProvider` that owns a header
   * readout); `"popover"` always shows it; `"none"` suppresses it. */
  readout?: "auto" | "popover" | "none";
}

/** The bucket description a scrub button announces. */
function bucketText(
  index: number,
  {
    periods,
    values,
    formatValue,
    partial,
  }: {
    periods: readonly string[];
    values: readonly (number | null)[];
    formatValue: (value: number) => string;
    partial: number | null;
  },
) {
  const value = values[index];
  const shown = value == null ? "no observation" : formatValue(value);
  return (
    (periods[index] ?? "") +
    ", " +
    shown +
    (index === partial ? " · partial" : "")
  );
}

const NO_PERIODS: readonly string[] = [];

/** The shared cursor as seen by one spark: its bucket index, or null. */
function useSparkCursor(periods: readonly string[] | undefined) {
  const axis = periods ?? NO_PERIODS;
  const selection = useSeriesCursor((period) => axis.includes(period));
  const index = periods ? cursorIndex(selection, periods) : -1;
  return { selection, active: index < 0 ? null : index };
}

function bucketFraction(
  index: number,
  count: number,
  spacing: "bars" | "points",
) {
  if (count <= 0) return 0.5;
  if (spacing === "bars") return (index + 0.5) / count;
  return count <= 1 ? 0.5 : index / (count - 1);
}

function popoverPlacementStyle(fraction: number): CSSProperties {
  if (fraction < 0.2) return { left: 0 };
  if (fraction > 0.8) return { right: 0 };
  return { left: `${fraction * 100}%`, transform: "translateX(-50%)" };
}

/** Wrap a micro-chart in the shared cursor's scrub button, or leave it
 * decorative when it has no period axis. */
function ScrubFrame({
  periods,
  selection,
  active,
  values,
  label,
  describe,
  formatValue = String,
  readout = "auto",
  partial,
  spacing,
  style,
  className,
  children,
}: ScrubProps & {
  selection: SeriesCursor;
  active: number | null;
  values: readonly (number | null)[];
  partial: number | null;
  spacing: "bars" | "points";
  style: CSSProperties;
  className?: string;
  children: ReactNode;
}) {
  if (!periods) {
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block shrink-0", className)}
        style={style}
      >
        {children}
      </span>
    );
  }
  const last = Math.max(0, periods.length - 1);
  const format =
    describe ??
    ((index: number) =>
      bucketText(index, { periods, values, formatValue, partial }));
  const showPopover =
    active !== null &&
    (readout === "popover" || (readout === "auto" && !selection.shared));
  const fraction =
    active !== null ? bucketFraction(active, periods.length, spacing) : null;
  const locked = Boolean(selection.cursor?.locked);
  return (
    <button
      {...seriesControls({
        periods,
        label,
        format,
        selection,
        spacing:
          spacing === "bars"
            ? "bars"
            : (fraction) => Math.round(fraction * last),
      })}
      type="button"
      data-slot="spark-scrub"
      className={cn(
        "relative inline-flex shrink-0 cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      style={style}
    >
      <span aria-hidden="true" className="pointer-events-none size-full">
        {children}
      </span>
      {spacing === "bars" && fraction !== null ? (
        <span
          aria-hidden="true"
          data-slot="spark-cursor-line"
          className="pointer-events-none absolute inset-y-0 w-px bg-foreground/25"
          style={{ left: `${fraction * 100}%` }}
        />
      ) : null}
      {showPopover && fraction !== null ? (
        <span
          aria-hidden="true"
          data-slot="spark-popover"
          data-locked={locked ? "" : undefined}
          className="pointer-events-none absolute bottom-full z-20 mb-1 inline-flex items-center gap-1 rounded-control border border-hairline-strong bg-popover px-2 py-1 font-mono text-2xs leading-none whitespace-nowrap text-foreground tabular-nums shadow-overlay"
          style={popoverPlacementStyle(fraction)}
        >
          {locked ? (
            <span className="size-1 shrink-0 rounded-full bg-info" />
          ) : null}
          <span>{format(active)}</span>
        </span>
      ) : null}
    </button>
  );
}

export interface EChartSparkLineProps extends ScrubProps {
  values: readonly (number | null)[];
  /** 64×20 in KPI cells, 96×24 in table rows (default), "100%"×64 for pace. */
  width?: Size;
  height?: Size;
  color?: string;
  area?: boolean;
  partialIndex?: number | null;
  /** Shorthand for a partial trailing bucket. */
  partialLast?: boolean;
  /** Ghost reference: a flat value (average pace) or a series. */
  reference?: number | readonly (number | null)[] | null;
  polarity?: ValuePolarity;
  className?: string;
}

/** A library-rendered (ECharts SVG) sparkline that follows the shared cursor. */
export function EChartSparkLine({
  values,
  periods,
  label,
  describe,
  formatValue,
  readout,
  width = 96,
  height = 24,
  color,
  area,
  partialIndex,
  partialLast,
  reference,
  polarity,
  className,
}: EChartSparkLineProps) {
  const tokens = useChartTokens();
  const partial = partialAt(values, partialIndex, partialLast);
  const { selection, active } = useSparkCursor(periods);
  const scrubbable = Boolean(periods);
  const option = useMemo(
    () =>
      withDisabledAutoAria(
        sparkLineOption({
          values,
          tokens,
          color,
          area,
          partialIndex: partial,
          reference,
          polarity,
          scrubbable,
        }),
      ),
    [values, tokens, color, area, partial, reference, polarity, scrubbable],
  );
  return (
    <ScrubFrame
      periods={periods}
      selection={selection}
      active={active}
      values={values}
      label={label}
      describe={describe}
      formatValue={formatValue}
      readout={readout}
      partial={partial}
      spacing="points"
      style={box(width, height)}
      className={className}
    >
      <EChart
        renderer="svg"
        option={option}
        ariaLabel={label}
        activeBucketIndex={active}
      />
    </ScrubFrame>
  );
}

export interface EChartSparkBarsProps extends ScrubProps {
  values: readonly (number | null)[];
  width?: Size;
  height?: Size;
  polarity?: ValuePolarity;
  partialIndex?: number | null;
  partialLast?: boolean;
  /** Optional median tick across the bars. */
  p50?: number | null;
  color?: string;
  className?: string;
}

/** A library-rendered (ECharts SVG) bar sparkline that follows the shared
 * cursor: zero line, polarity negatives, faded dashed partial bucket. */
export function EChartSparkBars({
  values,
  periods,
  label,
  describe,
  formatValue,
  readout,
  width = 96,
  height = 24,
  polarity,
  partialIndex,
  partialLast,
  p50,
  color,
  className,
}: EChartSparkBarsProps) {
  const tokens = useChartTokens();
  const partial = partialAt(values, partialIndex, partialLast);
  const { selection, active } = useSparkCursor(periods);
  const option = useMemo(
    () =>
      withDisabledAutoAria(
        sparkBarsOption({
          values,
          tokens,
          polarity,
          partialIndex: partial,
          p50,
          color,
        }),
      ),
    [values, tokens, polarity, partial, p50, color],
  );
  return (
    <ScrubFrame
      periods={periods}
      selection={selection}
      active={active}
      values={values}
      label={label}
      describe={describe}
      formatValue={formatValue}
      readout={readout}
      partial={partial}
      spacing="bars"
      style={box(width, height)}
      className={className}
    >
      <EChart
        renderer="svg"
        option={option}
        ariaLabel={label}
        activeBucketIndex={selection.cursor ? active : values.length - 1}
      />
    </ScrubFrame>
  );
}

export interface SparkStripProps {
  /** Short caption shown at the left of the inline header (e.g. "Syncs a day"). */
  caption: ReactNode;
  /** Bucket values aligned with `periods`. */
  values: readonly (number | null)[];
  /** Bucket keys aligned with `values`. */
  periods: readonly string[];
  /** Bar strip (default) or line strip. */
  kind?: "bars" | "line";
  /** Accessible name for the interactive scrubber. */
  label: string;
  /** Spoken and hovered readout for one bucket; defaults to `<period>, <value>`. */
  describe?: (index: number) => string;
  /** Format a numeric value for peak/average stats and default bucket text. */
  formatValue?: (value: number) => string;
  /** Override formatting for the settled average stat (e.g. 1-decimal counts). */
  formatAverage?: (value: number) => string;
  /** Idle summary shown beside `caption` when not scrubbing. */
  summary?: ReactNode;
  /** Right-aligned scale hint in the header (`peak · avg`). Pass `false` to hide. */
  meta?: ReactNode | false;
  /** Suffix appended to the auto average (e.g. `"/d"` -> `"avg 6/d"`). */
  averageSuffix?: string;
  /** Format a period key for the bottom edge axis ticks (`start`, `mid`, `end`).
   * Pass `false` to hide bottom axis labels. */
  formatAxisLabel?: ((period: string, index: number) => string) | false;
  /** Replacement label for the trailing edge tick when the last bucket is partial. */
  partialEndLabel?: string;
  height?: number;
  color?: string;
  area?: boolean;
  polarity?: ValuePolarity;
  partialIndex?: number | null;
  partialLast?: boolean;
  p50?: number | null;
  reference?: number | readonly (number | null)[] | null;
  className?: string;
}

function defaultAverageText(
  average: number,
  formatValue?: (value: number) => string,
): string {
  if (formatValue && formatValue !== formatCount) return formatValue(average);
  if (average === 0) return "0";
  if (Math.abs(average) >= 10) return formatCount(Math.round(average));
  const text = formatDecimal(average, 1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

function SparkStripBody({
  caption,
  values,
  periods,
  kind = "bars",
  label,
  describe,
  formatValue,
  formatAverage,
  summary,
  meta,
  averageSuffix = "",
  formatAxisLabel,
  partialEndLabel,
  height,
  color,
  area,
  polarity,
  partialIndex,
  partialLast,
  p50,
  reference,
  className,
}: SparkStripProps) {
  const partial = partialAt(values, partialIndex, partialLast);
  const { selection, active } = useSparkCursor(periods);
  const locked = Boolean(selection.cursor?.locked);
  const resolvedFormatValue = formatValue ?? formatCount;

  const stats = useMemo(() => {
    const finite: number[] = [];
    const settled: number[] = [];
    let latest: number | null = null;
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      if (value == null || !Number.isFinite(value)) continue;
      finite.push(value);
      latest = value;
      if (i !== partial) settled.push(value);
    }
    if (finite.length === 0) return null;
    const min = Math.min(...finite);
    const peak = Math.max(...finite);
    const total = finite.reduce((sum, v) => sum + v, 0);
    const basis = settled.length > 0 ? settled : finite;
    const avg = basis.reduce((sum, v) => sum + v, 0) / basis.length;
    return { min, peak, total, avg, latest };
  }, [values, partial]);

  const activeText =
    active !== null
      ? (describe?.(active) ??
        bucketText(active, {
          periods,
          values,
          formatValue: resolvedFormatValue,
          partial,
        }))
      : null;

  const idleSummary =
    summary !== undefined
      ? summary
      : stats
        ? kind === "line" && stats.latest !== null
          ? `latest ${resolvedFormatValue(stats.latest)}`
          : `${resolvedFormatValue(stats.total)} · ${periods.length} buckets`
        : null;

  const resolvedMeta =
    meta === false
      ? null
      : meta !== undefined
        ? meta
        : stats
          ? kind === "line"
            ? stats.min === stats.peak
              ? resolvedFormatValue(stats.peak)
              : `${resolvedFormatValue(stats.min)}–${resolvedFormatValue(stats.peak)}`
            : `peak ${resolvedFormatValue(stats.peak)} · avg ${formatAverage ? formatAverage(stats.avg) : defaultAverageText(stats.avg, formatValue)}${averageSuffix}`
          : null;

  const axisFormatter =
    formatAxisLabel === false
      ? null
      : (formatAxisLabel ?? ((period: string) => period));
  const lastIndex = periods.length - 1;
  const midIndex = Math.floor(lastIndex / 2);
  const showMid = periods.length >= 7 && midIndex > 0 && midIndex < lastIndex;
  const startAxis =
    axisFormatter && periods[0] !== undefined
      ? axisFormatter(periods[0], 0)
      : null;
  const midAxis =
    axisFormatter && showMid && periods[midIndex] !== undefined
      ? axisFormatter(periods[midIndex], midIndex)
      : null;
  const endAxis =
    axisFormatter && lastIndex > 0 && periods[lastIndex] !== undefined
      ? partial === lastIndex && partialEndLabel
        ? partialEndLabel
        : axisFormatter(periods[lastIndex], lastIndex)
      : null;

  return (
    <div
      data-slot="spark-strip"
      className={cn("flex min-w-0 flex-col gap-1", className)}
    >
      <div
        data-slot="spark-strip-header"
        className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs"
      >
        <div
          aria-live="polite"
          className="flex min-w-0 flex-wrap items-baseline gap-x-2"
        >
          <span className="text-muted-foreground">{caption}</span>
          {activeText !== null ? (
            <>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <span
                data-slot="spark-strip-readout"
                className="font-mono font-medium text-foreground tabular-nums"
              >
                {activeText}
              </span>
              {locked ? (
                <button
                  type="button"
                  onClick={selection.clear}
                  className="inline-flex items-center rounded-chip bg-info-surface px-1 py-0.5 font-mono text-2xs leading-none text-info hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  Locked · Esc
                </button>
              ) : null}
            </>
          ) : idleSummary != null ? (
            <>
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <span
                data-slot="spark-strip-summary"
                className="font-mono text-foreground-secondary tabular-nums"
              >
                {idleSummary}
              </span>
            </>
          ) : null}
        </div>
        {resolvedMeta != null ? (
          <span
            data-slot="spark-strip-meta"
            className="font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
          >
            {resolvedMeta}
          </span>
        ) : null}
      </div>

      {kind === "line" ? (
        <EChartSparkLine
          values={values}
          periods={periods}
          label={label}
          describe={describe}
          formatValue={resolvedFormatValue}
          readout="none"
          width="100%"
          height={height ?? 52}
          color={color}
          area={area}
          polarity={polarity}
          partialIndex={partial}
          reference={reference}
        />
      ) : (
        <EChartSparkBars
          values={values}
          periods={periods}
          label={label}
          describe={describe}
          formatValue={resolvedFormatValue}
          readout="none"
          width="100%"
          height={height ?? 32}
          color={color}
          polarity={polarity}
          partialIndex={partial}
          p50={p50}
        />
      )}

      {startAxis != null && endAxis != null ? (
        <div
          data-slot="spark-strip-axis"
          aria-hidden="true"
          className="flex items-center justify-between gap-2 font-mono text-2xs leading-none text-muted-foreground tabular-nums"
        >
          <span>{startAxis}</span>
          {midAxis != null ? (
            <span className="text-center">{midAxis}</span>
          ) : null}
          <span>{endAxis}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Full-width sparkbar or sparkline strip with an inline readout header
 * (idle summary -> live hovered/locked bucket), scale metadata, and edge
 * axis ticks. Automatically joins an enclosing `SeriesCursorProvider` when
 * present or provides its own local cursor when rendered standalone.
 */
export function SparkStrip(props: SparkStripProps) {
  const hasProvider = useHasSeriesCursor();
  if (hasProvider) return <SparkStripBody {...props} />;
  return (
    <SeriesCursorProvider periods={props.periods}>
      <SparkStripBody {...props} />
    </SeriesCursorProvider>
  );
}

/** A labelled, non-interactive micro-chart figure. */
function MicroFigure({
  label,
  style,
  className,
  slot,
  children,
}: {
  label: string;
  style: CSSProperties;
  className?: string;
  slot: string;
  children: ReactNode;
}) {
  return (
    <span
      data-slot={slot}
      className={cn("inline-block shrink-0", className)}
      style={style}
    >
      <span className="sr-only">{label}</span>
      <span aria-hidden="true" className="pointer-events-none block size-full">
        {children}
      </span>
    </span>
  );
}

export interface EChartBulletBarProps {
  actual: number;
  committed?: number | null;
  pace?: number | null;
  target?: number | null;
  max?: number | null;
  /** Spoken summary, such as "$2,740 settled, $440 committed, pace $3,390". */
  label: string;
  width?: Size;
  /** 14–18px. */
  height?: Size;
  color?: string;
  className?: string;
}

/** Settled actual, hatched committed, expected-pace tick and optional target. */
export function EChartBulletBar({
  actual,
  committed,
  pace,
  target,
  max,
  label,
  width = "100%",
  height = 14,
  color,
  className,
}: EChartBulletBarProps) {
  const tokens = useChartTokens();
  const option = useMemo(
    () =>
      withDisabledAutoAria(
        bulletBarOption({
          actual,
          committed,
          pace,
          target,
          max,
          tokens,
          color,
        }),
      ),
    [actual, committed, pace, target, max, tokens, color],
  );
  return (
    <MicroFigure
      label={label}
      slot="bullet-bar"
      style={box(width, height)}
      className={cn("block", className)}
    >
      <EChart renderer="svg" option={option} ariaLabel={label} />
    </MicroFigure>
  );
}

export interface EChartRangePillProps {
  min: number;
  max: number;
  low?: number | null;
  high?: number | null;
  p50?: number | null;
  value?: number | null;
  /** Spoken summary, such as "$42, normal $30–$50, median $38". */
  label: string;
  width?: Size;
  height?: Size;
  color?: string;
  className?: string;
}

/** Min–max track, normal band, median tick and the current value's dot
 * (destructive when outside the band). */
export function EChartRangePill({
  min,
  max,
  low,
  high,
  p50,
  value,
  label,
  width = 96,
  height = 18,
  color,
  className,
}: EChartRangePillProps) {
  const tokens = useChartTokens();
  const option = useMemo(
    () =>
      withDisabledAutoAria(
        rangePillOption({ min, max, low, high, p50, value, tokens, color }),
      ),
    [min, max, low, high, p50, value, tokens, color],
  );
  return (
    <MicroFigure
      label={label}
      slot="range-pill"
      style={box(width, height)}
      className={className}
    >
      <span
        className="block size-full"
        data-outside={outsideBand(value, low, high) ? "" : undefined}
      >
        <EChart renderer="svg" option={option} ariaLabel={label} />
      </span>
    </MicroFigure>
  );
}

/**
 * A row of bare bars: a trend at a glance beside its figure. Negative values
 * hang below the zero line; the last bar is the current period; a true zero is
 * a neutral tick on the zero line. Decorative: the owner states the figure in
 * text and hides this from assistive tech.
 */
export function SparkBars({
  values,
  className,
  polarity = "expense",
  activeIndex,
}: {
  values: readonly number[];
  className?: string;
  /** How a negative period reads; defaults to a spend series (negative = credit). */
  polarity?: ValuePolarity;
  activeIndex?: number;
}) {
  const tokens = useChartTokens();
  const option = useMemo(
    () => withDisabledAutoAria(sparkBarsOption({ values, tokens, polarity })),
    [values, tokens, polarity],
  );
  return (
    <span
      data-slot="spark-bars"
      aria-hidden="true"
      className={cn("pointer-events-none inline-block h-5 w-12", className)}
    >
      <EChart
        renderer="svg"
        activeBucketIndex={activeIndex ?? values.length - 1}
        option={option}
      />
    </span>
  );
}

/** Interactive bar sparkline tied to the nearest `SeriesCursorProvider`. */
export function PeriodBars({
  points,
  label,
}: {
  points: readonly { period: string; value: number; description: string }[];
  label: string;
}) {
  const periods = points.map(({ period }) => period);
  const selection = useSeriesCursor((period) => periods.includes(period));
  const active = selection.cursor
    ? periods.indexOf(selection.cursor.period)
    : -1;
  const describe = (index: number) => {
    const point = points[index];
    return point ? point.description : "";
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs">
      <button
        type="button"
        {...seriesControls({
          periods,
          label,
          format: describe,
          selection,
          spacing: "bars",
        })}
        className="inline-flex min-h-7 cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SparkBars
          className="h-6 w-24"
          values={points.map(({ value }) => value)}
          activeIndex={active < 0 ? undefined : active}
        />
      </button>
      {active >= 0 && (
        <span className="font-mono tabular-nums" aria-live="polite">
          {describe(active)}
        </span>
      )}
    </span>
  );
}

/** Sparse observations on a shared calendar axis (`0..100` positions).
 * The dashed line connects observations visually, while only recorded points
 * can receive the cursor. */
export function SparkLine({
  points,
  selection,
  positions,
  date,
  label,
  describe,
  periods,
}: {
  points: readonly { date: string; x: number; value: number }[];
  selection: SeriesCursor;
  positions: ReadonlyMap<string, number>;
  periods: readonly string[];
  date: string;
  label: string;
  describe: (index: number) => string;
}) {
  const tokens = useChartTokens();
  const cursorX = selection.cursor ? positions.get(date) : undefined;
  // Snap to an actual observation in the active row. Other rows share its
  // calendar position but never borrow a value from a different day.
  const nearest = (fraction: number) => {
    const x = 100 * fraction;
    const next = points.findIndex((p) => p.x >= x);
    if (next < 0) return points.length - 1;
    const left = points[next - 1],
      right = points[next];
    return left && right && x - left.x < right.x - x ? next - 1 : next;
  };
  const option = useMemo(
    () =>
      withDisabledAutoAria(
        sparseSparkLineOption({ points, date, cursorX, tokens }),
      ),
    [points, date, cursorX, tokens],
  );
  return (
    <button
      type="button"
      {...seriesControls({
        selection,
        periods,
        spacing: nearest,
        label,
        format: describe,
      })}
      className="flex h-6 w-11 shrink-0 cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm text-chart-1 focus-visible:ring-2 focus-visible:ring-ring md:w-16 pointer-coarse:min-h-10"
    >
      <span className="pointer-events-none block h-6 w-full" aria-hidden="true">
        <EChart renderer="svg" option={option} />
      </span>
    </button>
  );
}
