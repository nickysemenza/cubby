import type { EChartsCoreOption } from "echarts/core";
import { useMemo, type ReactNode } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";

export interface MatrixHeatmapCell {
  xKey: string;
  yKey: string;
  value: number;
  detail?: string;
}

export interface MatrixHeatmapChartProps {
  title: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  xLabels: readonly { key: string; label: string }[];
  yLabels: readonly { key: string; label: string }[];
  cells: readonly MatrixHeatmapCell[];
  valueNoun?: string;
  emptyMessage?: string;
  footer?: ReactNode;
  onSelectCell?: (cell: MatrixHeatmapCell) => void;
}

/**
 * Reusable Orchard ECharts categorical matrix heatmap (e.g. Festival day × stage).
 * Uses the Orchard sequential token ramp and exposes an accessible Rows view.
 */
export function MatrixHeatmapChart({
  title,
  meta,
  controls,
  xLabels,
  yLabels,
  cells,
  valueNoun = "sets",
  emptyMessage = "No matrix observations recorded.",
  footer,
  onSelectCell,
}: MatrixHeatmapChartProps) {
  const tokens = useChartTokens();

  const maxValue = useMemo(
    () => Math.max(1, ...cells.map((c) => c.value)),
    [cells],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const xIdxByKey = new Map(xLabels.map((x, idx) => [x.key, idx]));
    const yIdxByKey = new Map(yLabels.map((y, idx) => [y.key, idx]));
    const data: [number, number, number][] = [];

    for (const cell of cells) {
      const xi = xIdxByKey.get(cell.xKey);
      const yi = yIdxByKey.get(cell.yKey);
      if (xi === undefined || yi === undefined) continue;
      data.push([xi, yi, cell.value]);
    }

    return {
      animation: false,
      grid: { top: 12, right: 16, bottom: 32, left: 132, containLabel: false },
      tooltip: {
        position: "top",
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: xLabels.map((x) => x.label),
        splitArea: { show: false },
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "category",
        data: yLabels.map((y) => y.label),
        splitArea: { show: false },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 11,
          width: 120,
          overflow: "truncate",
        },
      },
      visualMap: {
        min: 0,
        max: maxValue,
        show: false,
        inRange: {
          color: [...tokens.seq],
        },
      },
      series: [
        {
          name: valueNoun,
          type: "heatmap",
          data,
          label: {
            show: true,
            color: tokens.foregroundStrong,
            fontFamily: tokens.fontMono,
            fontSize: 11,
          },
          itemStyle: {
            borderColor: tokens.card,
            borderWidth: 2,
            borderRadius: 4,
          },
        },
      ],
    };
  }, [xLabels, yLabels, cells, maxValue, tokens, valueNoun]);

  const rows: ChartRowsDatum[] = useMemo(() => {
    const xLabelByKey = new Map(xLabels.map((x) => [x.key, x.label]));
    const yLabelByKey = new Map(yLabels.map((y) => [y.key, y.label]));
    return cells.map((cell) => ({
      key: `${cell.xKey}::${cell.yKey}`,
      label: `${yLabelByKey.get(cell.yKey) ?? cell.yKey} · ${xLabelByKey.get(cell.xKey) ?? cell.xKey}`,
      value: cell.value,
      detail: cell.detail,
      color: tokens.palette[0],
      onSelect: onSelectCell ? () => onSelectCell(cell) : undefined,
    }));
  }, [cells, xLabels, yLabels, tokens.palette, onSelectCell]);

  const heightPx = Math.max(180, Math.min(440, yLabels.length * 36 + 64));

  return (
    <ChartCard
      title={title}
      meta={meta}
      controls={controls}
      rows={rows}
      rowsLabel={`Matrix breakdown (${valueNoun})`}
      formatValue={(v) => `${formatCount(v)} ${valueNoun}`}
      hideRowsToggle={cells.length === 0}
      footer={footer}
    >
      {cells.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </p>
      ) : (
        <div style={{ height: `${heightPx}px` }} className="w-full">
          <EChart
            option={option}
            ariaLabel={`Heatmap of ${valueNoun} across ${xLabels.length} columns and ${yLabels.length} rows`}
            interactive={Boolean(onSelectCell)}
            onClick={(event) => {
              if (!onSelectCell) return;
              const val = event.value;
              if (!Array.isArray(val) || val.length < 2) return;
              const xItem = xLabels[Number(val[0])];
              const yItem = yLabels[Number(val[1])];
              if (!xItem || !yItem) return;
              const matched = cells.find(
                (c) => c.xKey === xItem.key && c.yKey === yItem.key,
              );
              if (matched) onSelectCell(matched);
            }}
          />
        </div>
      )}
    </ChartCard>
  );
}
