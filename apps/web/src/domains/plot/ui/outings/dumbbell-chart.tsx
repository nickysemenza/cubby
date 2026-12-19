import type { EChartsCoreOption } from "echarts/core";
import { useMemo, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatDecimal } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";

interface DumbbellItem {
  id: string;
  label: string;
  sublabel?: string;
  valueA: number | null;
  valueB: number | null;
  detail?: ReactNode;
}

export interface DumbbellChartProps {
  title: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  labelA: string;
  labelB: string;
  items: readonly DumbbellItem[];
  min?: number;
  max?: number;
  unitSuffix?: string;
  emptyMessage?: string;
  footer?: ReactNode;
  onSelectItem?: (item: DumbbellItem) => void;
}

/**
 * Reusable Orchard ECharts dumbbell chart for paired comparisons (e.g. Member A
 * vs Member B set ratings). Renders horizontal connecting bars plus distinct
 * endpoint marks, with an accessible Rows twin via `ChartCard`.
 */
export function DumbbellChart({
  title,
  meta,
  controls,
  labelA,
  labelB,
  items,
  min = 1,
  max = 10,
  unitSuffix = "",
  emptyMessage = "No paired items available for this view.",
  footer,
  onSelectItem,
}: DumbbellChartProps) {
  const tokens = useChartTokens();
  const visibleItems = useMemo(() => items.slice(0, 18), [items]);

  const option = useMemo<EChartsCoreOption>(() => {
    const reversed = [...visibleItems].reverse();
    const categories = reversed.map((item) => item.label);
    const colorA = tokens.palette[0] ?? tokens.foreground;
    const colorB = tokens.palette[1] ?? tokens.mutedForeground;
    const connectorColor = tokens.border;

    const connectorData = reversed.map((item, idx) => [
      idx,
      item.valueA,
      item.valueB,
    ]);
    const dataA = reversed
      .map((item, idx) =>
        item.valueA !== null
          ? { value: [item.valueA, idx], itemId: item.id }
          : null,
      )
      .filter(
        (d): d is { value: [number, number]; itemId: string } => d !== null,
      );
    const dataB = reversed
      .map((item, idx) =>
        item.valueB !== null
          ? { value: [item.valueB, idx], itemId: item.id }
          : null,
      )
      .filter(
        (d): d is { value: [number, number]; itemId: string } => d !== null,
      );

    return {
      animation: false,
      grid: { top: 12, right: 20, bottom: 26, left: 140, containLabel: false },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "value",
        min,
        max,
        axisLine: { lineStyle: { color: tokens.border } },
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "category",
        data: categories,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 11,
          width: 128,
          overflow: "truncate",
        },
      },
      series: [
        {
          name: "Gap",
          type: "custom",
          silent: true,
          renderItem: (
            _params: unknown,
            api: {
              value: (idx: number) => number | null;
              coord: (val: [number, number]) => [number, number];
            },
          ) => {
            const yIdx = api.value(0);
            const vA = api.value(1);
            const vB = api.value(2);
            if (yIdx === null || vA === null || vB === null) return null;
            const start = api.coord([Math.min(vA, vB), yIdx]);
            const end = api.coord([Math.max(vA, vB), yIdx]);
            return {
              type: "line",
              shape: { x1: start[0], y1: start[1], x2: end[0], y2: end[1] },
              style: { stroke: connectorColor, lineWidth: 2.5 },
            };
          },
          data: connectorData,
          z: 1,
        },
        {
          name: labelA,
          type: "scatter",
          symbolSize: 10,
          itemStyle: { color: colorA },
          data: dataA,
          z: 2,
        },
        {
          name: labelB,
          type: "scatter",
          symbolSize: 10,
          itemStyle: { color: colorB },
          data: dataB,
          z: 3,
        },
      ],
    };
  }, [visibleItems, tokens, min, max, labelA, labelB]);

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      items.map((item) => {
        const gap =
          item.valueA !== null && item.valueB !== null
            ? Math.round(Math.abs(item.valueA - item.valueB) * 10) / 10
            : null;
        return {
          key: item.id,
          label: item.label,
          value: gap,
          formatValue: () => {
            const aText =
              item.valueA !== null
                ? `${formatDecimal(item.valueA, 1)}${unitSuffix}`
                : "—";
            const bText =
              item.valueB !== null
                ? `${formatDecimal(item.valueB, 1)}${unitSuffix}`
                : "—";
            const gapText = gap !== null ? ` (Δ ${formatDecimal(gap, 1)})` : "";
            return `${aText} / ${bText}${gapText}`;
          },
          detail: item.detail ?? item.sublabel,
          color: tokens.palette[0],
          onSelect: onSelectItem ? () => onSelectItem(item) : undefined,
        };
      }),
    [items, unitSuffix, tokens.palette, onSelectItem],
  );

  const heightPx = Math.max(220, Math.min(520, visibleItems.length * 28 + 56));

  return (
    <ChartCard
      title={title}
      meta={meta}
      controls={controls}
      rows={rows}
      rowsLabel={`Paired comparison: ${labelA} vs ${labelB}`}
      total={null}
      hideRowsToggle={items.length === 0}
      legend={
        items.length > 0 ? (
          <ChartInlineLegend
            items={[
              {
                key: "a",
                label: labelA,
                color: tokens.palette[0] ?? "var(--chart-1)",
              },
              {
                key: "b",
                label: labelB,
                color: tokens.palette[1] ?? "var(--chart-2)",
              },
            ]}
          />
        ) : undefined
      }
      footer={footer}
    >
      {items.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </p>
      ) : (
        <div style={{ height: `${heightPx}px` }} className="w-full">
          <EChart
            option={option}
            ariaLabel={`Dumbbell chart comparing ${labelA} and ${labelB}`}
            interactive={Boolean(onSelectItem)}
            onClick={(event) => {
              if (!onSelectItem) return;
              const datum = event.data as { itemId?: string } | undefined;
              const picked = datum?.itemId
                ? visibleItems.find((item) => item.id === datum.itemId)
                : undefined;
              if (picked) onSelectItem(picked);
            }}
          />
        </div>
      )}
    </ChartCard>
  );
}
