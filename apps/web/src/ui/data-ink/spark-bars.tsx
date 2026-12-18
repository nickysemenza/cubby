import { cn } from "cn";

import { useChartTokens } from "~/lib/chart-theme";

import { EChart } from "./echarts";
import { seriesControls, useSeriesCursor } from "./series-cursor";
import { sparkBarsOption } from "./spark-options";

/**
 * Which way a negative value reads. `expense` (spend series) treats a negative
 * as a credit — good news, green. `cashflow` (net/income series) treats it as
 * money leaving — crimson.
 */
export type ValuePolarity = "expense" | "cashflow";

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
  return (
    <span
      data-slot="spark-bars"
      aria-hidden="true"
      className={cn("pointer-events-none inline-block h-5 w-12", className)}
    >
      <EChart
        renderer="svg"
        activeBucketIndex={activeIndex ?? values.length - 1}
        option={sparkBarsOption({ values, tokens, polarity })}
      />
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
