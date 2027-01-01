import { useMemo, type ReactNode } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { cursorIndex, useSeriesCursor } from "~/ui/data-ink/series-cursor";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";

/** `yyyy-MM` after `month`. */
function nextMonth(month: string): string {
  const [year, index] = month.split("-").map(Number) as [number, number];
  return index === 12
    ? `${year + 1}-01`
    : `${year}-${String(index + 1).padStart(2, "0")}`;
}

/**
 * Consecutive `yyyy-MM` keys from the first row's month through `through`
 * (the current household month), each paired with its row or null. A month
 * with no row added nothing to the current collection.
 */
export function fillMonths<Row extends { month: string }>(
  rows: readonly Row[],
  through: string,
): { months: string[]; rows: (Row | null)[] } {
  const sorted = [...rows].sort((a, b) => a.month.localeCompare(b.month));
  const first = sorted[0]?.month;
  if (!first) return { months: [], rows: [] };
  const last = sorted.at(-1)!.month;
  const end = last > through ? last : through;
  const byMonth = new Map(sorted.map((row) => [row.month, row]));
  const months: string[] = [];
  for (let month = first; month <= end; month = nextMonth(month))
    months.push(month);
  return { months, rows: months.map((month) => byMonth.get(month) ?? null) };
}

function monthLabel(month: string): string {
  return formatCalendarDay(`${month}-01`, "monthYear");
}

/** Bind a dashboard's month axis to its KPI sparklines. */
export function monthAddedSpark(months: readonly string[], through: string) {
  return (
    values: readonly (number | null)[],
    label: string,
    format: (value: number) => string,
  ) => (
    <CohortSpark
      months={months}
      values={values}
      through={through}
      label={label + " by month added, last 12 months"}
      format={format}
    />
  );
}

/** A month-added spark for a KPI cell: the last twelve months. */
export function CohortSpark({
  months,
  values,
  through,
  label,
  format,
}: {
  months: readonly string[];
  values: readonly (number | null)[];
  through: string;
  label: string;
  format: (value: number) => string;
}) {
  const recentMonths = months.slice(-12);
  const recent = values.slice(-12);
  if (recent.length < 2) return null;
  return (
    <EChartSparkBars
      values={recent}
      periods={recentMonths}
      partialLast={recentMonths.at(-1) === through}
      width={64}
      height={20}
      label={label}
      describe={(i) =>
        monthLabel(recentMonths[i] ?? "") +
        ", " +
        (recent[i] == null ? "none" : format(recent[i])) +
        (recentMonths[i] === through ? " · so far" : "")
      }
      formatValue={format}
    />
  );
}

/**
 * Every month-added cohort inside a `ChartCard` with sparse month/value ticks,
 * shared-cursor readout, and a `Rows` tabular toggle.
 */
export function CohortBars({
  months,
  values,
  through,
  label,
  format,
  total,
  detail,
}: {
  months: readonly string[];
  values: readonly (number | null)[];
  through: string;
  label: string;
  format: (value: number) => string;
  /** Idle readout: the whole collection. */
  total: ReactNode;
  /** Extra text for one month, such as "3 unvalued". */
  detail?: (index: number) => string | null;
}) {
  const tokens = useChartTokens();
  const selection = useSeriesCursor((period) => months.includes(period));
  const at = cursorIndex(selection, months);
  const range = useMemo(
    () =>
      months.length
        ? `${monthLabel(months[0]!)}–${monthLabel(months.at(-1)!)}`
        : "",
    [months],
  );
  const option = useMemo(() => {
    const axis = orchardAxisStyle(tokens);
    const fill = tokens.resolveColor("var(--chart-1)");
    const stride = Math.max(1, Math.ceil(months.length / 6));
    return {
      ...orchardBaseOption(tokens),
      animation: false,
      grid: { top: 8, right: 12, bottom: 22, left: 44 },
      tooltip: { show: false },
      xAxis: {
        ...axis,
        type: "category",
        data: months,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (index: number) =>
            index % stride === 0 || index === months.length - 1,
          formatter: (month: string) =>
            formatCalendarDay(`${month}-01`, "monthYear"),
        },
      },
      yAxis: {
        ...axis,
        type: "value",
        min: 0,
        splitNumber: 2,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (value: number) => format(value),
        },
      },
      series: [
        {
          id: "cohorts",
          type: "bar",
          barMaxWidth: 24,
          data: values.map((value, index) => {
            if (value == null) return { value: null };
            const isPartial = months[index] === through;
            const isFocused = at < 0 || at === index;
            if (isPartial) {
              return {
                value,
                itemStyle: {
                  color: tokens.card,
                  borderColor: fill,
                  borderWidth: 1,
                  borderType: [2, 1.5],
                  opacity: isFocused ? 0.75 : 0.4,
                },
              };
            }
            return {
              value,
              itemStyle: {
                color: fill,
                opacity: isFocused ? 0.85 : 0.35,
              },
            };
          }),
        },
      ],
    };
  }, [at, format, months, through, tokens, values]);
  const rows = useMemo<ChartRowsDatum[]>(
    () =>
      months.map((month, i) => ({
        key: month,
        label: monthLabel(month),
        value: values[i] ?? null,
        color: "var(--chart-1)",
        detail:
          [detail?.(i), month === through ? "so far" : null]
            .filter(Boolean)
            .join(" · ") || undefined,
      })),
    [detail, months, through, values],
  );
  if (months.length === 0) return null;
  const extra = at < 0 ? null : (detail?.(at) ?? null);
  return (
    <ChartCard
      eyebrow={
        at < 0
          ? range
          : monthLabel(months[at] ?? "") +
            (months[at] === through ? " · so far" : "")
      }
      meta={
        <span aria-live="polite" className="font-mono tabular-nums">
          <span className="text-foreground">
            {at < 0 ? total : values[at] == null ? "none" : format(values[at])}
          </span>
          {extra ? ` · ${extra}` : ""}
        </span>
      }
      rows={rows}
      rowsLabel={label}
      formatValue={format}
      total={null}
    >
      <div
        className="h-24 min-w-0"
        onPointerLeave={selection.leave}
        onPointerCancel={selection.leave}
      >
        <EChart
          option={option}
          ariaLabel={label}
          interactive
          activeBucketIndex={at < 0 ? null : at}
          onBucketLeave={selection.leave}
          onBucketFocus={(i) => {
            const key = months[i];
            if (key) selection.preview(key);
          }}
          onClick={(event) => {
            const key = months[event.dataIndex];
            if (!key) return;
            if (selection.cursor?.locked && selection.cursor.period === key) {
              selection.clear();
            } else {
              selection.lock(key);
            }
          }}
        />
      </div>
    </ChartCard>
  );
}
