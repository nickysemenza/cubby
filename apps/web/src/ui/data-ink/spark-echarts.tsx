import { cn } from "cn";
import { useMemo, type CSSProperties, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";

import { EChart, type EChartsCoreOption } from "./echarts";
import {
  cursorIndex,
  seriesControls,
  useSeriesCursor,
  type SeriesCursor,
} from "./series-cursor";
import type { ValuePolarity } from "./spark-bars";
import {
  bulletBarOption,
  outsideBand,
  rangePillOption,
  sparkBarsOption,
  sparkLineOption,
} from "./spark-options";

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

/** Wrap a micro-chart in the shared cursor's scrub button, or leave it
 * decorative when it has no period axis. */
function ScrubFrame({
  periods,
  selection,
  values,
  label,
  describe,
  formatValue = String,
  partial,
  spacing,
  style,
  className,
  children,
}: ScrubProps & {
  selection: SeriesCursor;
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
        "inline-flex shrink-0 cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      style={style}
    >
      <span aria-hidden="true" className="pointer-events-none size-full">
        {children}
      </span>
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
      values={values}
      label={label}
      describe={describe}
      formatValue={formatValue}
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
      values={values}
      label={label}
      describe={describe}
      formatValue={formatValue}
      partial={partial}
      spacing="bars"
      style={box(width, height)}
      className={className}
    >
      <EChart
        renderer="svg"
        option={option}
        ariaLabel={label}
        activeBucketIndex={active ?? values.length - 1}
      />
    </ScrubFrame>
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
