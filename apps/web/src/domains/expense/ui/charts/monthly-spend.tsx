import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import {
  crossesZero,
  escapeTooltipHtml,
  formatCurrencyAxisTick,
  orchardAxisStyle,
  orchardBaseOption,
  patternedItemStyle,
  useChartTokens,
  zeroLine,
} from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartCard, ChartInlineLegend } from "~/ui/data-ink/chart-card";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { Visualization } from "~/ui/data-ink/visualization";
import { CalendarIcon } from "~/ui/icons/calendar.gen";

import { postingMonths } from "./posting-months";

type MonthDatum = {
  month: string;
  label: string;
  /** Spent and credited: `actual - credits`. */
  settled: number;
  /** Planned (`future`) spend not yet made; drawn hatched. */
  committed: number;
  net: number | null;
};

const COMMITTED_COLOR = "var(--chart-6)";

/**
 * Net spend bucketed by calendar month — sourced from `expense.analytics`'s
 * server-side `monthly` aggregate. Each bar stacks settled (`actual - credits`)
 * with hatched committed (`future`) spend using `stackStrategy: "samesign"` so
 * negative net months hang cleanly below zero.
 */
export function MonthlySpend({
  monthly,
  compact = false,
}: {
  monthly: ExpenseMonthlyAggregate[];
  /** Home dashboards need the same honest aggregate in a shorter, quieter frame. */
  compact?: boolean;
}) {
  const tokens = useChartTokens();
  const data = useMemo(
    (): MonthDatum[] =>
      postingMonths(monthly).map(({ row, month }) => ({
        month,
        label: monthLabel(month),
        settled: row ? row.net - row.committed : 0,
        committed: row?.committed ?? 0,
        net: row?.net ?? null,
      })),
    [monthly],
  );

  const currentMonth = data.at(-1)?.month;
  const settledColor = useCallback(
    (d: MonthDatum) => {
      if (d.settled < 0) return "var(--positive)";
      if (!compact) return "var(--brand-domain-finance)";
      return d.month === currentMonth ? "var(--chart-1)" : "var(--chart-2)";
    },
    [compact, currentMonth],
  );
  const hasCommitted = data.some((d) => d.committed !== 0);

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const stride = Math.max(1, Math.ceil(data.length / 12));
    const committedStyle = patternedItemStyle(COMMITTED_COLOR, "hatch", tokens);

    return {
      ...orchardBaseOption(tokens),
      grid: compact
        ? { top: 8, right: 8, bottom: 26, left: 48 }
        : { top: 10, right: 16, bottom: 28, left: 64 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const d =
            typeof first?.dataIndex === "number"
              ? data[first.dataIndex]
              : undefined;
          if (!d) return "";
          if (d.net === null)
            return escapeTooltipHtml(d.label) + " · No entries";
          const netColor = tokens.resolveColor(
            d.net < 0 ? "var(--positive)" : "var(--chart-1)",
          );
          return [
            `<div style="margin-bottom:3px;font-weight:500;">${escapeTooltipHtml(d.label)}</div>`,
            `<div>Net <strong style="color:${netColor};font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(d.net))}</strong></div>`,
            d.committed !== 0
              ? `<div style="margin-top:2px;color:${tokens.mutedForeground};font-size:11px;">incl. <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(d.committed))}</strong> committed</div>`
              : "",
          ].join("");
        },
      },
      xAxis: {
        type: "category",
        data: data.map((d) => d.label),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          rotate: 0,
          hideOverlap: true,
          interval: (index: number) =>
            index % stride === 0 || index === data.length - 1,
        },
      },
      yAxis: {
        type: "value",
        ...axis,
        splitNumber: 5,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (val: number) => formatCurrencyAxisTick(val),
        },
      },
      series: [
        ...(crossesZero(data.map((d) => d.settled))
          ? [
              {
                id: "__zero__",
                type: "line",
                data: [],
                silent: true,
                tooltip: { show: false },
                markLine: zeroLine(tokens),
              },
            ]
          : []),
        {
          name: "Settled",
          type: "bar",
          stack: "monthly",
          stackStrategy: "samesign",
          barMaxWidth: 28,
          data: data.map((d) => ({
            value: d.net === null ? null : d.settled,
            itemStyle: {
              color: tokens.resolveColor(settledColor(d)),
              borderColor: tokens.card,
              borderWidth: hasCommitted ? 1.5 : 1,
              borderRadius: hasCommitted
                ? [4, 4, 4, 4]
                : d.settled < 0
                  ? [2, 2, 4, 4]
                  : [4, 4, 2, 2],
            },
          })),
        },
        ...(hasCommitted
          ? [
              {
                name: "Committed",
                type: "bar",
                stack: "monthly",
                stackStrategy: "samesign",
                barMaxWidth: 28,
                data: data.map((d) => ({
                  value: d.net === null ? null : d.committed,
                  itemStyle: {
                    ...committedStyle,
                    borderColor: tokens.card,
                    borderWidth: 1.5,
                    borderRadius: [4, 4, 4, 4],
                  },
                })),
              },
            ]
          : []),
      ],
    };
  }, [tokens, data, compact, hasCommitted, settledColor]);

  if (data.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={CalendarIcon}
        message="No dated expense data."
      />
    );
  }

  const totalNet = data.reduce((sum, d) => sum + (d.net ?? 0), 0);
  const totalSettled = data.reduce((sum, d) => sum + d.settled, 0);
  const totalCommitted = data.reduce((sum, d) => sum + d.committed, 0);
  const firstLabel = data[0]?.label;
  const lastLabel = data.at(-1)?.label;
  const rangeLabel =
    firstLabel && lastLabel && firstLabel !== lastLabel
      ? `${firstLabel} – ${lastLabel}`
      : firstLabel;

  return (
    <ChartCard
      eyebrow={rangeLabel ? `Net spend · ${rangeLabel}` : "Net spend"}
      hero={formatCurrency(totalNet)}
      rows={[...data].reverse().map((d) => ({
        key: d.month,
        label: d.label,
        value: d.net,
        color: settledColor(d),
        detail:
          d.committed !== 0
            ? `${formatCurrency(d.committed)} committed`
            : undefined,
      }))}
      rowsLabel="Net spend by month"
      legend={
        hasCommitted ? (
          <ChartInlineLegend
            items={[
              {
                key: "settled",
                label: "Settled",
                value: formatCurrency(totalSettled),
                color: compact
                  ? "var(--chart-1)"
                  : "var(--brand-domain-finance)",
              },
              {
                key: "committed",
                label: "Committed (planned)",
                value: formatCurrency(totalCommitted),
                color: COMMITTED_COLOR,
                pattern: "hatch",
              },
            ]}
          />
        ) : null
      }
    >
      <div className={compact ? "h-40" : "h-[232px]"}>
        <PeriodChart
          option={option}
          ariaLabel="Net spend by month"
          periods={data.map((row) => row.month)}
          describe={(i) => {
            const row = data[i];
            return row?.net != null
              ? formatCurrency(row.net) +
                  (row.committed
                    ? " · " + formatCurrency(row.committed) + " committed"
                    : "")
              : "No data";
          }}
        />
      </div>
    </ChartCard>
  );
}
