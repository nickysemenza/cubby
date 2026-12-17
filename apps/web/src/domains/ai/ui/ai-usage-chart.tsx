import type { AiUsageSummaryRow } from "@cubby/schemas/ai";
import { AI_USAGE_TRANSPORT_LABELS as transportLabels } from "@cubby/schemas/telemetry";
import { recordKeys } from "@cubby/schemas/values/record";
import { cn } from "cn";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo } from "react";

import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  tooltipSwatchHtml,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatAiCost } from "~/lib/number-format";
import { PeriodChart } from "~/ui/data-ink/period-chart";
import { Visualization } from "~/ui/data-ink/visualization";
import { Picker } from "~/ui/forms/picker";
import { BreakdownIcon } from "~/ui/icons/breakdown.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";

export const usageChartDimensions = {
  feature: "Feature",
  model: "Model",
  provider: "Provider",
  transport: "Transport",
} as const;
export type UsageChartDimension = keyof typeof usageChartDimensions;
export type UsageChartMeasure = "charged" | "standard";
export interface UsageChartSelection {
  dimension: UsageChartDimension;
  value: string;
}

const OTHER = "Other";
const CHART_HEIGHT = 280;
const LEGEND_HEIGHT = 20;
const LEGEND_GAP = 12;
const MAX_SERIES = 7;
const SERIES_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
];

const STANDARD_PARTS = [
  { key: "Charged", color: "var(--chart-1)" },
  { key: "Plan covered", color: "var(--chart-2)" },
  { key: "Subscriber credits", color: "var(--chart-3)" },
  { key: "Cache", color: "var(--chart-4)" },
  { key: "Discount", color: "var(--chart-5)" },
] as const;

type DayDatum = { day: string } & Record<string, number | string>;

function seriesLabel(dimension: UsageChartDimension, value: string) {
  if (dimension !== "transport") return value;
  return (
    Object.entries(transportLabels).find(([key]) => key === value)?.[1] ?? value
  );
}

function dayRange(rows: readonly AiUsageSummaryRow[], days: number): string[] {
  const last = householdLocalDate();
  const windowStart = shiftPlainDate(last, 1 - days);
  const first = rows.reduce(
    (earliest, row) => (row.day < earliest ? row.day : earliest),
    windowStart,
  );
  const range: string[] = [];
  for (let day = first; day <= last; day = shiftPlainDate(day, 1))
    range.push(day);
  return range;
}

function chartData(
  rows: readonly AiUsageSummaryRow[],
  windowDays: number,
  dimension: UsageChartDimension,
  measure: UsageChartMeasure,
) {
  const days = dayRange(rows, windowDays);
  const byDay = new Map(days.map((day): [string, DayDatum] => [day, { day }]));
  const add = (day: string, key: string, amount: number) => {
    const datum = byDay.get(day);
    if (datum && amount !== 0) datum[key] = Number(datum[key] ?? 0) + amount;
  };

  if (measure === "standard") {
    for (const row of rows) {
      const { plan, subscriberCredit, cache, discount } = row.savingsByReason;
      add(row.day, "Charged", row.chargedCost);
      add(row.day, "Plan covered", plan);
      add(row.day, "Subscriber credits", subscriberCredit);
      add(row.day, "Cache", cache);
      add(row.day, "Discount", discount);
    }
    const keys = STANDARD_PARTS.map((part) => part.key).filter((key) =>
      [...byDay.values()].some((datum) => datum[key] !== undefined),
    );
    return {
      data: [...byDay.values()],
      keys,
      colors: Object.fromEntries(
        STANDARD_PARTS.map((part) => [part.key, part.color]),
      ),
    };
  }

  const totals = new Map<string, number>();
  for (const row of rows)
    totals.set(
      row[dimension],
      (totals.get(row[dimension]) ?? 0) + row.chargedCost,
    );
  const ranked = [...totals]
    .filter(([, total]) => total > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([value]) => value);
  const shown = new Set(
    ranked.length > MAX_SERIES + 1 ? ranked.slice(0, MAX_SERIES) : ranked,
  );
  for (const row of rows)
    add(
      row.day,
      shown.has(row[dimension]) ? row[dimension] : OTHER,
      row.chargedCost,
    );
  const keys = [...shown, ...(shown.size < ranked.length ? [OTHER] : [])];
  return {
    data: [...byDay.values()],
    keys,
    colors: Object.fromEntries(
      keys.map((key, index) => [
        key,
        key === OTHER ? "var(--chart-neutral)" : SERIES_COLORS[index]!,
      ]),
    ),
  };
}

export function AiUsageChartPlaceholder() {
  return (
    <div aria-hidden className="flex flex-col gap-3">
      <Skeleton className="h-7 w-44" />
      <Skeleton
        className="w-full"
        style={{ height: CHART_HEIGHT + LEGEND_GAP + LEGEND_HEIGHT }}
      />
    </div>
  );
}

export function AiUsageChart({
  rows,
  days,
  dimension,
  onDimensionChange,
  measure,
  onMeasureChange,
  selection,
  onSelect,
}: {
  rows: readonly AiUsageSummaryRow[];
  days: number;
  dimension: UsageChartDimension;
  onDimensionChange: (dimension: UsageChartDimension) => void;
  measure: UsageChartMeasure;
  onMeasureChange: (measure: UsageChartMeasure) => void;
  selection: UsageChartSelection | null;
  onSelect: (selection: UsageChartSelection | null) => void;
}) {
  const tokens = useChartTokens();
  const { data, keys, colors } = useMemo(
    () => chartData(rows, days, dimension, measure),
    [rows, days, dimension, measure],
  );
  const selectable = measure === "charged";
  const select = (key: string) => {
    if (!selectable || key === OTHER) return;
    onSelect(
      selection?.dimension === dimension && selection.value === key
        ? null
        : { dimension, value: key },
    );
  };
  const label = useCallback(
    (key: string) => (selectable ? seriesLabel(dimension, key) : key),
    [selectable, dimension],
  );
  const dimmed = useCallback(
    (key: string) =>
      selectable &&
      selection?.dimension === dimension &&
      selection.value !== key,
    [selectable, selection, dimension],
  );

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const stride = Math.max(1, Math.ceil(data.length / 7));

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 10, right: 16, bottom: 32, left: 64 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const datum =
            typeof first?.dataIndex === "number"
              ? data[first.dataIndex]
              : undefined;
          if (!datum) return "";
          const total = keys.reduce(
            (sum, key) => sum + Number(datum[key] ?? 0),
            0,
          );
          const lines = items
            .map((raw) => {
              const item = raw as {
                seriesId?: string;
                value?: number;
                color?: string;
              };
              const val = Number(item.value ?? 0);
              if (!val) return "";
              const key = item.seriesId ?? "";
              return `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${tooltipSwatchHtml(String(item.color ?? tokens.palette[0]))}<span>${escapeTooltipHtml(label(key))}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatAiCost(val))}</strong></div>`;
            })
            .filter(Boolean);
          return [
            `<div style="font-weight:600;margin-bottom:3px;">${escapeTooltipHtml(datum.day)}</div>`,
            ...lines,
            `<div style="margin-top:4px;padding-top:3px;border-top:1px solid ${tokens.border};color:${tokens.mutedForeground};font-size:11px;">Day total <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatAiCost(total))}</strong></div>`,
          ].join("");
        },
      },
      xAxis: {
        type: "category",
        data: data.map((datum) => datum.day),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          interval: (index: number) =>
            index % stride === 0 || index === data.length - 1,
          formatter: (value: string) => formatCalendarDay(value, "dateShort"),
        },
      },
      yAxis: {
        type: "value",
        splitNumber: 5,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (value: number) => formatAiCost(value),
        },
      },
      series: keys.map((key) => {
        const cssColor = colors[key] ?? "var(--chart-neutral)";
        return {
          id: key,
          name: label(key),
          type: "bar",
          stack: "ai-usage",
          barMaxWidth: 28,
          itemStyle: {
            color: tokens.resolveColor(cssColor),
            opacity: dimmed(key) ? 0.25 : 1,
            borderColor: tokens.card,
            borderWidth: 1,
            borderRadius: 1,
          },
          data: data.map((datum) => Number(datum[key] ?? 0)),
        };
      }),
    };
  }, [tokens, data, keys, colors, dimmed, label]);

  return (
    <div className="flex flex-col gap-3">
      <Row justify="between" align="center" gap="sm" wrap>
        <Picker
          mode="segmented"
          label="Measure"
          options={[
            { value: "charged", label: "Charged" },
            { value: "standard", label: "Standard" },
          ]}
          value={measure}
          onValueChange={(value) => {
            if (value === "charged" || value === "standard")
              onMeasureChange(value);
          }}
        />
        {selectable ? (
          <Row gap="xs" align="center" wrap>
            <span className="text-sm text-muted-foreground">Group by</span>
            <Picker
              mode="segmented"
              label="Group by"
              options={recordKeys(usageChartDimensions).map((value) => ({
                value,
                label: usageChartDimensions[value],
              }))}
              value={dimension}
              onValueChange={(value) => {
                const next = recordKeys(usageChartDimensions).find(
                  (key) => key === value,
                );
                if (next) onDimensionChange(next);
              }}
            />
          </Row>
        ) : null}
      </Row>
      {keys.length === 0 ? (
        <Visualization
          state={{ status: "empty" }}
          height={CHART_HEIGHT + LEGEND_GAP + LEGEND_HEIGHT}
          icon={BreakdownIcon}
          message={
            measure === "charged"
              ? "No charged cost in this window."
              : "No priced comparison in this window."
          }
        />
      ) : (
        <>
          <div style={{ height: CHART_HEIGHT }}>
            <PeriodChart
              option={option}
              periods={data.map((datum) => datum.day)}
              describe={(index) => {
                const datum = data[index];
                return datum
                  ? formatAiCost(
                      keys.reduce(
                        (sum, key) => sum + Number(datum[key] ?? 0),
                        0,
                      ),
                    ) +
                      " " +
                      measure
                  : "No data";
              }}
              source={(_, series) =>
                selectable &&
                series &&
                series !== OTHER &&
                keys.includes(series) ? (
                  <button
                    type="button"
                    className="text-link hover:underline pointer-coarse:min-h-11"
                    onClick={() => select(series)}
                  >
                    {selection?.dimension === dimension &&
                    selection.value === series
                      ? "Clear"
                      : "Filter"}{" "}
                    {label(series)}
                  </button>
                ) : null
              }
              ariaLabel={`Daily ${measure} AI cost${
                selectable
                  ? ` by ${usageChartDimensions[dimension].toLowerCase()}`
                  : ""
              }`}
            />
          </div>
          <ul
            className="flex flex-wrap gap-x-4 gap-y-1 text-sm"
            style={{ minHeight: LEGEND_HEIGHT }}
          >
            {keys.map((key) => {
              const swatch = (
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-[2px]"
                  style={{ background: colors[key] }}
                />
              );
              return (
                <li key={key}>
                  {selectable && key !== OTHER ? (
                    <button
                      type="button"
                      aria-pressed={
                        selection?.dimension === dimension &&
                        selection.value === key
                      }
                      onClick={() => select(key)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        dimmed(key) && "text-muted-foreground",
                      )}
                    >
                      {swatch}
                      {label(key)}
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      {swatch}
                      {label(key)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
