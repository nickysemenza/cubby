import { useMemo, useState, type ReactNode } from "react";

import { silentAxisTooltip, useChartTokens } from "~/lib/chart-theme";

import { ChartRange } from "./chart-range";
import { EChart, type EChartProps } from "./echarts";
import { useSeriesCursor } from "./series-cursor";

/** One calendar axis. A missing bucket keeps its date and never borrows its neighbour's value. */
export function PeriodChart({
  option,
  ariaLabel,
  periods,
  describe,
  formatPeriod = (period) => period,
  source,
  initial,
}: Pick<EChartProps, "option" | "ariaLabel"> & {
  periods: readonly string[];
  describe: (index: number, period: string) => string;
  formatPeriod?: (period: string) => string;
  source?: (period: string, series?: string) => ReactNode;
  initial?: string;
}) {
  const tokens = useChartTokens();
  const periodOption = useMemo(
    () => ({ ...option, tooltip: silentAxisTooltip(tokens) }),
    [option, tokens],
  );
  const selection = useSeriesCursor((period) => periods.includes(period));
  const [mark, setMark] = useState<{ period: string; series?: string }>();
  const selected = selection.cursor
    ? periods.indexOf(selection.cursor.period)
    : -1;
  const index =
    selected >= 0
      ? selected
      : Math.max(0, initial ? periods.indexOf(initial) : periods.length - 1);
  const period = periods[index];
  if (period === undefined) return null;
  const locked = selection.cursor?.locked && selected >= 0;
  const text = formatPeriod(period) + " · " + describe(index, period);
  const toggle = (key: string) =>
    locked && period === key ? selection.clear() : selection.lock(key);
  return (
    <div className="flex h-full min-w-0 flex-col gap-1">
      <div
        className="min-h-0 flex-1"
        onPointerLeave={selection.leave}
        onPointerCancel={selection.leave}
      >
        <EChart
          option={periodOption}
          cursorLocked={locked}
          activeBucketIndex={selected < 0 ? null : selected}
          onBucketLeave={selection.leave}
          ariaLabel={ariaLabel}
          interactive
          onBucketFocus={(i) => {
            const key = periods[i];
            if (key) selection.preview(key);
          }}
          onClick={(event) => {
            const key = periods[event.dataIndex];
            if (key) {
              setMark({ period: key, series: event.seriesId });
              toggle(key);
            }
          }}
        />
      </div>
      <div className="relative flex flex-wrap items-center gap-x-2 text-xs tabular-nums">
        <ChartRange
          min={0}
          max={periods.length - 1}
          value={index}
          aria-label={ariaLabel + " period"}
          aria-valuetext={locked ? `${text}, locked` : text}
          className="min-h-6 w-20 shrink-0 cursor-pointer accent-current pointer-coarse:min-h-11"
          onChange={(event) => {
            const key = periods[event.currentTarget.valueAsNumber];
            if (key) {
              setMark(undefined);
              selection.lock(key);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              toggle(period);
            }
            if (event.key === "Escape" && selection.cursor) {
              event.stopPropagation();
              selection.clear();
            }
          }}
        />
        <span className="min-w-0 flex-1">{text}</span>
        {locked &&
          source?.(period, mark?.period === period ? mark.series : undefined)}
        <button
          type="button"
          className="min-h-6 text-link hover:underline pointer-coarse:min-h-11"
          onClick={() => {
            setMark(undefined);
            toggle(period);
          }}
        >
          {locked ? "Unlock" : "Lock"}
        </button>
      </div>
    </div>
  );
}
