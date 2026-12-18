import { useMemo, type ReactNode } from "react";

import { formatCalendarDay } from "~/lib/date-format";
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
        (recent[i] == null ? "none" : format(recent[i]!)) +
        (recentMonths[i] === through ? " · so far" : "")
      }
      formatValue={format}
    />
  );
}

/**
 * Every month-added cohort as one full-width bar strip with a readout line
 * that follows the shared cursor (pointer, touch drag and arrow keys).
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
  const selection = useSeriesCursor((period) => months.includes(period));
  const at = cursorIndex(selection, months);
  const range = useMemo(
    () =>
      months.length
        ? `${monthLabel(months[0]!)}–${monthLabel(months.at(-1)!)}`
        : "",
    [months],
  );
  if (months.length === 0) return null;
  const extra = at < 0 ? null : (detail?.(at) ?? null);
  return (
    <div className="grid grid-cols-1 gap-1.5">
      <p
        aria-live="polite"
        className="flex flex-wrap justify-between gap-x-3 font-mono text-xs text-muted-foreground tabular-nums"
      >
        <span>
          {at < 0
            ? range
            : monthLabel(months[at] ?? "") +
              (months[at] === through ? " · so far" : "")}
        </span>
        <span>
          <span className="text-foreground">
            {at < 0 ? total : values[at] == null ? "none" : format(values[at]!)}
          </span>
          {extra ? ` · ${extra}` : ""}
        </span>
      </p>
      <EChartSparkBars
        values={values}
        periods={months}
        partialLast={months.at(-1) === through}
        width="100%"
        height={56}
        className="w-full"
        label={label}
        describe={(i) =>
          monthLabel(months[i] ?? "") +
          ", " +
          (values[i] == null ? "none" : format(values[i]!)) +
          (detail?.(i) ? ", " + detail(i) : "") +
          (months[i] === through ? " · so far" : "")
        }
        formatValue={format}
      />
    </div>
  );
}
