import type { ReactNode } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  type ChartTokens,
} from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import type { EChartsCoreOption } from "~/ui/data-ink/echarts";
import { LiveReadout } from "~/ui/data-ink/live-readout";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import {
  SeriesCursorProvider,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";

type TelemetryProps = {
  title: string;
  periods: readonly string[];
  option: EChartsCoreOption;
  summary: ReactNode;
  describe: (index: number, period: string) => string;
  formatPeriod?: (period: string) => string;
  partialIndexes?: readonly number[];
  caption?: ReactNode;
  legend?: ReactNode;
  sharedCursor?: boolean;
  delta?: (index: number) => string | undefined;
};

function TelemetryReadout({
  title,
  periods,
  summary,
  describe,
  formatPeriod,
  partialIndexes,
  delta,
}: TelemetryProps) {
  const { cursor } = useSeriesCursor((period) => periods.includes(period));
  const index = cursor ? periods.indexOf(cursor.period) : -1;
  return (
    <LiveReadout
      title={title}
      size="compact"
      state={index < 0 ? "idle" : cursor?.locked ? "locked" : "scrub"}
      value={index < 0 ? summary : describe(index, periods[index]!)}
      delta={index < 0 ? undefined : delta?.(index)}
      context={
        index < 0
          ? undefined
          : (formatPeriod?.(periods[index]!) ?? periods[index]) +
            (partialIndexes?.includes(index) ? " · partial" : "")
      }
    />
  );
}

export function TelemetryPeriodChart(props: TelemetryProps) {
  const {
    title,
    periods,
    option,
    describe,
    formatPeriod,
    partialIndexes,
    legend,
    caption,
  } = props;
  const content = (
    <>
      <TelemetryReadout {...props} />
      <div className="h-52 min-w-0">
        <PeriodChart
          ariaLabel={title}
          periods={periods}
          option={option}
          formatPeriod={formatPeriod}
          describe={(index, period) =>
            describe(index, period) +
            (partialIndexes?.includes(index) ? " · partial" : "")
          }
        />
      </div>
      {legend ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {legend}
        </div>
      ) : null}
      {caption ? (
        <p className="text-xs text-muted-foreground">{caption}</p>
      ) : null}
    </>
  );
  return (
    <section
      aria-label={title}
      className="grid min-w-0 gap-2 rounded-sheet border border-border bg-card p-3"
    >
      {props.sharedCursor ? (
        content
      ) : (
        <SeriesCursorProvider periods={periods}>{content}</SeriesCursorProvider>
      )}
    </section>
  );
}

export function telemetryDelta(
  current: number | null | undefined,
  prior: number | null | undefined,
  label: string,
) {
  if (current == null || prior == null) return undefined;
  const delta = current - prior;
  return `${delta > 0 ? "+" : ""}${formatCount(delta)} ${label}`;
}

export function telemetryAxes(
  tokens: ChartTokens,
  periods: readonly string[],
  label: (period: string) => string,
) {
  const axis = orchardAxisStyle(tokens);
  return {
    ...orchardBaseOption(tokens),
    grid: { top: 12, right: 12, bottom: 26, left: 48 },
    xAxis: {
      ...axis,
      type: "category",
      data: periods,
      splitLine: { show: false },
      axisLabel: { ...axis.axisLabel, hideOverlap: true, formatter: label },
    },
    yAxis: { ...axis, type: "value", min: 0, splitNumber: 3 },
  };
}

export function TelemetryKey({
  color,
  children,
}: {
  color: string;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden
        className="size-2 rounded-[2px]"
        style={{ background: color }}
      />
      {children}
    </span>
  );
}
