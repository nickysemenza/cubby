import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import { isolatedReadingMarks } from "~/domains/plot/ui/plot-scale";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { ChartCard } from "~/ui/data-ink/chart-card";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

import { displayValue, displayUnit } from "./measurement-units";
import {
  formatWeightValue,
  isBodyMassType,
  WeightSeriesChart,
} from "./weight-series-chart";

export function MeasurementChart({
  type,
  member,
  active,
}: {
  type: string;
  member?: LedgerPartyShortcode;
  active: boolean;
}) {
  const [days, setDays] = useState(30);
  const tokens = useChartTokens();
  const result = useQuery({
    ...health.series.queryOptions({ type, member, days }),
    gcTime: 0,
    retry: false,
    refetchInterval: active ? 15000 : false,
  });
  const rawUnit = result.data?.unit ?? null;
  const rawPoints = result.data?.points;
  const points = useMemo(
    () =>
      (rawPoints ?? []).map((p) => ({
        ...p,
        value: displayValue(p.value, rawUnit),
      })),
    [rawPoints, rawUnit],
  );
  const latest = points.at(-1);
  const isBodyMass = isBodyMassType(type);
  const unit = displayUnit(type, rawUnit);
  const format = useCallback(
    (v: number) =>
      isBodyMass
        ? formatWeightValue(v, unit)
        : [formatCount(v, 2), unit].filter(Boolean).join(" "),
    [isBodyMass, unit],
  );
  const today = householdLocalDate();
  const { data, periods, low, high, pad } = useMemo(() => {
    const byDay = new Map(points.map((p) => [p.day, p.value]));
    const rows = Array.from({ length: days }, (_, i) => {
      const x = shiftPlainDate(today, i - days + 1);
      return { x, y: byDay.get(x) ?? null };
    });
    const values = points.map((p) => p.value);
    const minVal = values.length ? Math.min(...values) : 0;
    const maxVal = values.length ? Math.max(...values) : 1;
    const padding = (maxVal - minVal) * 0.12 || Math.abs(minVal) * 0.02 || 1;
    return {
      data: rows,
      periods: rows.map((row) => row.x),
      low: minVal,
      high: maxVal,
      pad: padding,
    };
  }, [points, days, today]);
  const rows = useMemo(
    () =>
      points.map((p) => ({
        key: p.day,
        label: formatCalendarDay(p.day, "dateShort"),
        value: p.value,
        color: "var(--chart-1)",
      })),
    [points],
  );
  const chartLabel = result.data?.label
    ? `${result.data.label} daily measurements`
    : "Daily measurements";

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const primary = tokens.resolveColor("var(--chart-1)");
    const mid = Math.floor(days / 2);
    const seriesValues = data.map((p) => p.y);

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 14, right: 24, bottom: 32, left: 56 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: {
          type: "line",
          lineStyle: { color: tokens.mutedForeground, opacity: 0.6 },
        },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as
            | { dataIndex?: number; value?: number | null }
            | undefined;
          const pt =
            typeof first?.dataIndex === "number"
              ? data[first.dataIndex]
              : undefined;
          if (!pt || pt.y == null) return "";
          return `${escapeTooltipHtml(formatCalendarDay(pt.x, "dateShort"))} · <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(format(pt.y))}</strong>`;
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: data.map((p) => p.x),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (index: number) =>
            index === 0 || index === mid || index === data.length - 1,
          formatter: (v: string) => formatCalendarDay(v, "monthDay"),
        },
      },
      yAxis: {
        type: "value",
        min: low - pad,
        max: high + pad,
        splitNumber: 4,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (v: number) => formatCount(v, 2),
        },
      },
      series: [
        {
          name: "Daily reading",
          type: "line",
          smooth: 0,
          connectNulls: false,
          showSymbol: false,
          data: seriesValues,
          markPoint: isolatedReadingMarks(seriesValues, primary, {
            haloColor: tokens.card,
            symbolSize: 7,
            z: 10,
          }),
          symbol: "circle",
          symbolSize: 7,
          itemStyle: {
            color: primary,
            borderColor: tokens.card,
            borderWidth: 2,
          },
          lineStyle: {
            color: primary,
            width: 2,
          },
        },
      ],
    };
  }, [tokens, data, days, low, high, pad, format]);

  return (
    <ChartCard
      title={latest ? format(latest.value) : "Daily readings"}
      meta={
        latest
          ? formatCalendarDay(latest.day, "dateShort") +
            " · " +
            result.data?.label
          : undefined
      }
      controls={
        <Row gap="xs">
          {[7, 30, 90].map((n) => (
            <Button
              key={n}
              size="sm"
              variant={n === days ? "secondary" : "ghost"}
              aria-pressed={days === n}
              aria-label={n + " days"}
              onClick={() => setDays(n)}
            >
              {n}d
            </Button>
          ))}
        </Row>
      }
      rows={rows}
      rowsLabel={chartLabel}
      formatValue={format}
      total={null}
    >
      {result.isError && (
        <Button variant="outline" onClick={() => void result.refetch()}>
          {latest ? "Showing previous readings · Retry" : "Retry chart"}
        </Button>
      )}
      {!latest && result.isError ? null : !latest ? (
        <Description>
          {result.isPending ? "Loading chart…" : "No readings in this period."}
        </Description>
      ) : (
        <div className="h-64 min-w-0">
          {isBodyMass ? (
            <WeightSeriesChart
              key={JSON.stringify([type, member, days])}
              dates={periods}
              scaleValues={data.map((row) => row.y)}
              unit={unit}
              ariaLabel={chartLabel}
              initialDate={latest.day}
              connectSparseLine
            />
          ) : (
            <PeriodChart
              key={JSON.stringify([type, member, days])}
              option={option}
              ariaLabel={chartLabel}
              initial={latest.day}
              periods={periods}
              describe={(i) => {
                const value = data[i]?.y;
                return value == null ? "No reading" : format(value);
              }}
            />
          )}
        </div>
      )}
    </ChartCard>
  );
}
