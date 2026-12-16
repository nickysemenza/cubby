import type { ExpenseMonthlyAggregate } from "@cubby/schemas/project";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import {
  escapeTooltipHtml,
  formatCurrencyAxisTick,
  orchardAxisStyle,
  orchardBaseOption,
  patternedItemStyle,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartCard, ChartSwatch } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization } from "~/ui/data-ink/visualization";
import { CalendarIcon } from "~/ui/icons/calendar.gen";

type MonthDatum = {
  month: string;
  label: string;
  /** Spent and credited: `actual - credits`. */
  settled: number;
  /** Planned (`future`) spend not yet made; drawn hatched. */
  committed: number;
  net: number;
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
      monthly.map((row) => ({
        month: row.month,
        label: monthLabel(row.month),
        settled: row.net - row.committed,
        committed: row.committed,
        net: row.net,
      })),
    [monthly],
  );

  const currentMonth = data.at(-1)?.month;
  const settledColor = useCallback(
    (d: MonthDatum) => {
      if (d.settled < 0) return "var(--chart-negative)";
      if (!compact) return "var(--chart-1)";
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
        : { top: 10, right: 16, bottom: 48, left: 64 },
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
          const netColor = tokens.resolveColor(
            d.net < 0 ? "var(--chart-negative)" : "var(--chart-1)",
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
          rotate: compact ? 0 : -45,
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
        {
          name: "Settled",
          type: "bar",
          stack: "monthly",
          stackStrategy: "samesign",
          barMaxWidth: 28,
          data: data.map((d) => ({
            value: d.settled,
            itemStyle: {
              color: tokens.resolveColor(settledColor(d)),
              borderColor: tokens.card,
              borderWidth: 1,
              borderRadius: d.settled < 0 ? [0, 0, 2, 2] : [2, 2, 0, 0],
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
                  value: d.committed,
                  itemStyle: {
                    ...committedStyle,
                    borderRadius: [2, 2, 0, 0],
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

  return (
    <ChartCard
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
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color="var(--chart-1)" />
              Settled
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ChartSwatch color={COMMITTED_COLOR} pattern="hatch" />
              Committed (planned)
            </span>
          </p>
        ) : null
      }
    >
      <div className={compact ? "h-40" : "h-[300px]"}>
        <EChart option={option} ariaLabel="Net spend by month" />
      </div>
    </ChartCard>
  );
}
