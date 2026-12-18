import { cn } from "cn";

import { seriesControls, useSeriesCursor } from "./series-cursor";

/**
 * Which way a negative value reads. `expense` (spend series) treats a negative
 * as a credit — good news, green. `cashflow` (net/income series) treats it as
 * money leaving — crimson.
 */
export type ValuePolarity = "expense" | "cashflow";

/** Fill class for a signed value under a polarity. */
function negativeFillClass(polarity: ValuePolarity): string {
  return polarity === "cashflow" ? "bg-destructive" : "bg-positive";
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
  const finite = values.filter((value) => Number.isFinite(value));
  const peak = Math.max(0, ...finite);
  const trough = Math.max(0, ...finite.map((value) => -value));
  const range = peak + trough || 1;
  // Zero line as a distance from the top. An all-zero run sits on the floor.
  const zero = peak + trough === 0 ? 100 : (peak / range) * 100;
  // Bars have no identity beyond their period's place in the run.
  const bars = values.map((value, at) => ({
    value: Number.isFinite(value) ? value : null,
    key: `period-${at}`,
    current: at === values.length - 1,
  }));
  return (
    <span
      data-slot="spark-bars"
      className={cn("relative flex h-5 w-12 gap-px overflow-hidden", className)}
    >
      {bars.length === 0 ? (
        <span
          data-slot="spark-bars-baseline"
          className="absolute inset-x-0 bottom-0 h-px bg-hairline-strong"
        />
      ) : null}
      {bars.map(({ value, key, current }, index) => (
        <span
          key={key}
          className={cn(
            "relative h-full min-w-0 flex-1 motion-safe:transition-opacity",
            activeIndex !== undefined && activeIndex !== index && "opacity-45",
            activeIndex === index && "bg-foreground/10",
          )}
        >
          {value === null ? null : value === 0 ? (
            <span
              data-zero=""
              className="absolute inset-x-0 h-px bg-hairline-strong"
              style={{ top: `calc(${zero}% - ${zero > 0 ? 1 : 0}px)` }}
            />
          ) : (
            <span
              className={cn(
                "absolute inset-x-0 rounded-[1px]",
                value < 0
                  ? negativeFillClass(polarity)
                  : current || activeIndex === index
                    ? "bg-chart-1"
                    : "bg-chart-1/45",
              )}
              style={{
                bottom: value > 0 ? `${100 - zero}%` : undefined,
                top: value < 0 ? `${zero}%` : undefined,
                // A tiny period stays visible as a sliver; never spills the frame.
                height: `${Math.min(100, Math.max(6, (Math.abs(value) / range) * 100))}%`,
              }}
            />
          )}
        </span>
      ))}
    </span>
  );
}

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
