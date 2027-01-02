import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import {
  escapeTooltipHtml,
  orchardBaseOption,
  useChartTokens,
  axisTooltip,
  categoryAxis,
  tooltipHeadingHtml,
  valueAxis,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatDecimal } from "~/lib/number-format";
import { selectSparseDateTicks } from "~/ui/data-ink/date-ticks";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import {
  buildWeightNiceBounds,
  formatWeightAxisTick,
} from "~/ui/data-ink/weight-chart-axis";

const BODY_MASS_TYPE = "HKQuantityTypeIdentifierBodyMass";

export function isBodyMassType(type: string): boolean {
  return type === BODY_MASS_TYPE;
}

export function formatWeightValue(value: number, unit?: string | null): string {
  return [formatDecimal(value, 1), unit].filter(Boolean).join(" ");
}

export function WeightSeriesChart({
  dates,
  scaleValues,
  unit,
  ariaLabel,
  initialDate,
  connectSparseLine = false,
}: {
  dates: readonly string[];
  scaleValues: readonly (number | null)[];
  unit?: string | null;
  ariaLabel: string;
  initialDate?: string;
  /** Connect sparse scale readings with a subtle trend line when no smoothed trend exists. */
  connectSparseLine?: boolean;
}) {
  const tokens = useChartTokens();

  const option = useMemo((): EChartsCoreOption => {
    const trendColor = tokens.resolveColor("var(--chart-1)");
    const scaleColor = tokens.resolveColor("var(--chart-4)");
    const allNumeric = scaleValues.filter(
      (v): v is number => v != null && Number.isFinite(v),
    );
    const yBounds = buildWeightNiceBounds(allNumeric);
    const tickSet = new Set(selectSparseDateTicks(dates, 4));

    const series: unknown[] = [];

    if (connectSparseLine) {
      series.push({
        id: "weight-trend-guide",
        name: "Measured weight",
        type: "line",
        smooth: 0,
        connectNulls: false,
        showSymbol: false,
        lineStyle: { color: trendColor, width: 1.75 },
        data: [...scaleValues],
      });
    }

    series.push({
      id: "weight-scale",
      name: "Measured weight",
      type: "scatter",
      z: 6,
      symbol: "circle",
      symbolSize: 7,
      itemStyle: {
        color: scaleColor,
        borderColor: tokens.card,
        borderWidth: 1.5,
      },
      data: [...scaleValues],
    });

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 16, right: 20, bottom: 32, left: 50 },
      tooltip: axisTooltip(tokens, (idx) => {
        const rawDate = dates[idx];
        if (!rawDate) return "";
        const scale = scaleValues[idx];
        if (scale == null) return "";
        return [
          tooltipHeadingHtml(formatCalendarDay(rawDate, "dateShort")),
          `<div>Measured <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatWeightValue(scale, unit))}</strong></div>`,
        ].join("");
      }),
      xAxis: categoryAxis(
        tokens,
        dates,
        {
          interval: (_index: number, value: string) => tickSet.has(value),
          formatter: (value: string) => formatCalendarDay(value, "monthDay"),
        },
        { boundaryGap: false },
      ),
      yAxis: valueAxis(
        tokens,
        (value: number) => formatWeightAxisTick(value, yBounds.interval),
        yBounds,
      ),
      series,
    };
  }, [connectSparseLine, dates, scaleValues, tokens, unit]);

  return (
    <PeriodChart
      option={option}
      ariaLabel={ariaLabel}
      periods={dates}
      formatPeriod={(date) => formatCalendarDay(date, "dateShort")}
      initial={initialDate}
      describe={(i) => {
        const scale = scaleValues[i];
        return scale == null
          ? "No reading"
          : `Measured ${formatWeightValue(scale, unit)}`;
      }}
    />
  );
}
