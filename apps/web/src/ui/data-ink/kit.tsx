import type { EChartsCoreOption } from "echarts/core";
import type { ReactNode } from "react";
import { useCallback, useMemo } from "react";

import {
  CHART_PALETTE_VARS,
  escapeTooltipHtml,
  formatCurrencyAxisTick,
  orchardAxisStyle,
  orchardBaseOption,
  patternedItemStyle,
  type SunroomPattern,
  tooltipSwatchHtml,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import {
  ChartCard,
  type ChartRowsDatum,
  negativeChartColor,
} from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import type { ValuePolarity } from "~/ui/data-ink/spark-options";
import { Visualization } from "~/ui/data-ink/visualization";
import type { Icon } from "~/ui/icon";
import { Button } from "~/ui/primitives/button";

// Shared building blocks behind Orchard charts: a "top-N by absolute value,
// signed color" horizontal bar breakdown and a currency line/area trend. Every
// chart sits in a `ChartCard`, so every one flips to its exact rows (the
// Rows/Chart toggle) and draws hatched/dotted decals for amounts that are not
// settled fact.

// ── RankedBarBreakdown ───────────────────────────────────────────────────────

export type RankedBarRow = Record<string, unknown>;

export interface RankedBarBreakdownProps<T extends RankedBarRow> {
  data: T[];
  /** Numeric field driving sort order, default color, and the value shown. */
  valueKey: keyof T & string;
  /** String field used as the tooltip identity and (unless `idKey` is given) key. */
  labelKey: keyof T & string;
  /** Stable id field when distinct from `labelKey`. */
  idKey?: keyof T & string;
  /** Rows kept, ranked by `Math.abs(value)` desc. */
  topN?: number;
  /** Fixed chart height for dense dashboards; otherwise height grows per row. */
  height?: number;
  minHeight?: number;
  /** Per-row chart height; count-based charts are intentionally denser. */
  rowHeight?: number;
  heightPadding?: number;
  margin?: { top: number; right: number; bottom: number; left: number };
  /** Bar color per row; defaults to `value < 0 ? polarity color : chart-1`. */
  color?: (row: T) => string;
  /** How a negative row reads: a credit (`expense`, default, green) or an outflow (`cashflow`, crimson). */
  polarity?: ValuePolarity;
  /** Hatch a row that is projected, committed or unreconciled rather than settled. */
  pattern?: (row: T) => SunroomPattern | undefined;
  /** Card heading and meta, when the chart is not already under a section title. */
  title?: ReactNode;
  meta?: ReactNode;
  /** Extra controls in the card header (e.g. Open in Explore). */
  controls?: ReactNode;
  /** Draw the value as an inline label at the bar's end. Off by default. */
  showValueLabel?: boolean;
  labelSkipWidth?: number;
  /** Formats the value for the axis, inline label, and default tooltip. Defaults to whole-dollar currency. */
  formatValue?: (value: number) => string;
  /** Inline bar-label formatter when its compact form differs from the tooltip. */
  formatLabel?: (value: number) => string;
  /** Axis tick formatter; defaults to compact currency. */
  axisBottomFormat?: (value: number) => string;
  /** Plain-text label for canvas Y-axis ticks (e.g. emoji + name). */
  formatAxisLabel?: (row: T) => string;
  /** Tooltip / Rows identity content; defaults to the plain `labelKey` string. */
  renderLabel?: (row: T) => ReactNode;
  /** Plain-text tooltip detail line under the label/value. */
  tooltipDetail?: (row: T) => string | null;
  onClick?: (row: T) => void;
  /** Compact bars pair each label with its exact value and keyboard action. */
  layout?: "chart" | "compact";
  selectedKey?: string;
  /** Screen-reader summary for the chart. */
  summary?: string;
  emptyIcon?: Icon;
  emptyTitle: string;
}

export function RankedBarBreakdown<T extends RankedBarRow>({
  data,
  valueKey,
  labelKey,
  idKey,
  topN = 12,
  height,
  minHeight = 240,
  rowHeight = 32,
  heightPadding = 56,
  margin = { top: 10, right: 32, bottom: 32, left: 160 },
  color,
  polarity = "expense",
  pattern,
  title,
  meta,
  controls,
  showValueLabel = false,
  formatValue = (v) => formatCurrency(v),
  formatLabel,
  axisBottomFormat = formatCurrencyAxisTick,
  formatAxisLabel,
  renderLabel,
  tooltipDetail,
  onClick,
  layout = "chart",
  selectedKey,
  summary,
  emptyIcon,
  emptyTitle,
}: RankedBarBreakdownProps<T>) {
  const tokens = useChartTokens();
  const rankedDesc = useMemo(
    () =>
      [...data]
        .sort(
          (a, b) =>
            Math.abs(Number(b[valueKey])) - Math.abs(Number(a[valueKey])),
        )
        .slice(0, topN),
    [data, valueKey, topN],
  );

  // ECharts category yAxis draws index 0 at the bottom, so reverse for top-down rank.
  const rowsBottomUp = useMemo(() => [...rankedDesc].reverse(), [rankedDesc]);

  const colorFor = useCallback(
    (row: T) =>
      color
        ? color(row)
        : Number(row[valueKey]) < 0
          ? negativeChartColor(polarity)
          : "var(--chart-1)",
    [color, valueKey, polarity],
  );
  const indexBy = idKey ?? labelKey;

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const categories = rowsBottomUp.map((row) => {
      const raw = formatAxisLabel
        ? formatAxisLabel(row)
        : String(row[labelKey] ?? "");
      return raw.length > 26 ? `${raw.slice(0, 25)}…` : raw;
    });

    return {
      ...orchardBaseOption(tokens),
      grid: {
        top: margin.top,
        right: showValueLabel ? Math.max(margin.right, 48) : margin.right,
        bottom: margin.bottom,
        left: margin.left,
        containLabel: false,
      },
      xAxis: {
        type: "value",
        ...axis,
        splitNumber: 5,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (val: number) => axisBottomFormat(val),
        },
      },
      yAxis: {
        type: "category",
        data: categories,
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 11,
          width: Math.max(80, margin.left - 14),
          overflow: "truncate",
        },
      },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const index =
            typeof params === "object" &&
            params !== null &&
            "dataIndex" in params &&
            typeof params.dataIndex === "number"
              ? params.dataIndex
              : -1;
          const row = rowsBottomUp[index];
          if (!row) return "";
          const label = formatAxisLabel
            ? formatAxisLabel(row)
            : String(row[labelKey] ?? "");
          const val = Number(row[valueKey]);
          const rowColor = tokens.resolveColor(colorFor(row));
          const detail = tooltipDetail?.(row);
          return [
            `<div style="display:flex;align-items:center;gap:8px;">`,
            tooltipSwatchHtml(rowColor, pattern?.(row)),
            `<span style="font-weight:500;">${escapeTooltipHtml(label)}</span>`,
            `<strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatValue(val))}</strong>`,
            `</div>`,
            detail
              ? `<div style="margin-top:3px;color:${tokens.mutedForeground};font-size:11px;">${escapeTooltipHtml(detail)}</div>`
              : "",
          ].join("");
        },
      },
      series: [
        {
          type: "bar",
          barMaxWidth: 22,
          data: rowsBottomUp.map((row) => {
            const val = Number(row[valueKey]);
            return {
              value: val,
              itemStyle: {
                ...patternedItemStyle(colorFor(row), pattern?.(row), tokens),
                borderRadius: val < 0 ? [4, 0, 0, 4] : [0, 4, 4, 0],
              },
            };
          }),
          label: showValueLabel
            ? {
                show: true,
                position: "right",
                color: tokens.mutedForeground,
                fontFamily: tokens.fontMono,
                fontSize: 11,
                formatter: (params: unknown) => {
                  const val =
                    typeof params === "object" &&
                    params !== null &&
                    "value" in params
                      ? Number(params.value)
                      : 0;
                  return val > 0 ? (formatLabel ?? formatValue)(val) : "";
                },
              }
            : { show: false },
        },
      ],
    };
  }, [
    tokens,
    rowsBottomUp,
    margin,
    showValueLabel,
    axisBottomFormat,
    formatAxisLabel,
    labelKey,
    valueKey,
    colorFor,
    pattern,
    formatValue,
    formatLabel,
    tooltipDetail,
  ]);

  if (rankedDesc.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={emptyIcon}
        message={emptyTitle}
      />
    );
  }

  if (layout === "compact") {
    const maximum = Math.max(
      1,
      Math.abs(Number(rankedDesc[0]?.[valueKey] ?? 0)),
    );
    const displayRows = rankedDesc.map((row) => ({
      row,
      display: formatValue(Number(row[valueKey])),
    }));
    const valueWidth = Math.max(
      ...displayRows.map(({ display }) => display.length),
    );
    const columns = {
      gridTemplateColumns: `minmax(0, 2fr) minmax(0, 1fr) ${valueWidth}ch`,
    };
    return (
      <ul aria-label={summary}>
        {displayRows.map(({ row, display }) => {
          const key = String(row[indexBy]);
          const value = Number(row[valueKey]);
          const selected = key === selectedKey;
          const contents = (
            <>
              <span className="min-w-0 text-left leading-snug">
                {renderLabel ? renderLabel(row) : String(row[labelKey])}
              </span>
              <span aria-hidden="true" className="h-1.5 rounded-sm bg-muted">
                <span
                  className="block h-full rounded-sm"
                  style={{
                    backgroundColor: colorFor(row),
                    width: `${(Math.abs(value) / maximum) * 100}%`,
                  }}
                />
              </span>
              <span className="text-right font-mono tabular-nums">
                {display}
              </span>
            </>
          );
          return (
            <li key={key}>
              {onClick ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={selected}
                  onClick={() => onClick(row)}
                  className="grid h-auto min-h-(--control-height-sm) w-full gap-2 py-1 whitespace-normal aria-pressed:bg-muted"
                  style={columns}
                >
                  {contents}
                </Button>
              ) : (
                <div
                  className="grid items-center gap-2 px-2 py-1"
                  style={columns}
                >
                  {contents}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  const chartRows: ChartRowsDatum[] = rankedDesc.map((row) => ({
    key: String(row[indexBy]),
    label: renderLabel ? renderLabel(row) : String(row[labelKey]),
    value: Number(row[valueKey]),
    color: colorFor(row),
    pattern: pattern?.(row),
    onSelect: onClick ? () => onClick(row) : undefined,
  }));

  const chartHeight =
    height ??
    Math.max(minHeight, rowsBottomUp.length * rowHeight + heightPadding);

  const chart = (
    <div style={{ height: chartHeight }}>
      <EChart
        option={option}
        ariaLabel={summary}
        interactive={Boolean(onClick)}
        onClick={
          onClick
            ? (event) => {
                const row = rowsBottomUp[event.dataIndex];
                if (row) onClick(row);
              }
            : undefined
        }
      />
    </div>
  );

  return (
    <ChartCard
      title={title}
      meta={meta}
      controls={controls}
      rows={chartRows}
      rowsLabel={summary ?? "Breakdown rows"}
      formatValue={formatValue}
      polarity={polarity}
      totalLabel={
        data.length > rankedDesc.length
          ? `Top ${rankedDesc.length} of ${data.length}`
          : "Total"
      }
    >
      {summary ? (
        <figure aria-label={summary} className="m-0">
          <figcaption className="sr-only">{summary}.</figcaption>
          {chart}
        </figure>
      ) : (
        chart
      )}
    </ChartCard>
  );
}

// ── SpendTrend ───────────────────────────────────────────────────────────────

interface SpendTrendSeries {
  id: string;
  color?: string;
  dashed?: boolean;
  data: ReadonlyArray<{ x: string; y: number | null }>;
}

export interface SpendTrendProps {
  data: readonly SpendTrendSeries[];
  colors?: readonly string[];
  areaOpacity?: number;
  height?: number;
  yMin?: number;
  yMax?: number;
  rotateXLabels?: number;
  /** Skip zero-value points in the per-series tooltip. */
  filterZeroValues?: boolean;
  formatValue?: (value: number) => string;
  /** The exact breakdown the Rows/Chart toggle shows. */
  rows: ChartRowsDatum[];
  rowsLabel: string;
  /** Defaults to the sum of the rows; null for a running total. */
  total?: number | null;
  title?: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  legend?: ReactNode;
}

/** Shared Orchard line/area trend with axis crosshair tooltip and Rows toggle. */
export function SpendTrend({
  data,
  colors,
  areaOpacity = 0.12,
  height = 300,
  yMin,
  yMax,
  rotateXLabels = -45,
  filterZeroValues = false,
  formatValue = (value) => formatCurrency(value),
  rows,
  rowsLabel,
  total,
  title,
  meta,
  controls,
  legend,
}: SpendTrendProps) {
  const tokens = useChartTokens();

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    const categories = data[0]?.data.map((pt) => pt.x) ?? [];
    const stride = Math.max(1, Math.ceil(categories.length / 12));

    return {
      ...orchardBaseOption(tokens),
      grid: {
        top: 18,
        right: 20,
        bottom: rotateXLabels !== 0 ? 52 : 30,
        left: 64,
      },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: {
          type: "line",
          lineStyle: { color: tokens.mutedForeground, opacity: 0.6 },
        },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { axisValueLabel?: string } | undefined;
          const header = first?.axisValueLabel
            ? `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(first.axisValueLabel)}</div>`
            : "";
          const lines = items
            .map((raw) => {
              const item = raw as {
                seriesName?: string;
                value?: number | null;
                color?: string;
              };
              if (item.value == null || !Number.isFinite(Number(item.value))) {
                return "";
              }
              const val = Number(item.value);
              if (filterZeroValues && val <= 0) return "";
              return `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${tooltipSwatchHtml(String(item.color ?? tokens.palette[0]))}<span>${escapeTooltipHtml(String(item.seriesName ?? ""))}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatValue(val))}</strong></div>`;
            })
            .filter(Boolean);
          return header + lines.join("");
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: categories,
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          rotate: rotateXLabels,
          interval: (index: number) =>
            index % stride === 0 || index === categories.length - 1,
        },
      },
      yAxis: {
        type: "value",
        min: yMin,
        max: yMax,
        ...axis,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (val: number) => formatCurrencyAxisTick(val),
        },
      },
      series: data.map((series, index) => {
        const rawColor =
          series.color ??
          colors?.[index] ??
          CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
          "var(--chart-1)";
        const resolved = tokens.resolveColor(rawColor);
        return {
          name: series.id,
          type: "line",
          data: series.data.map((pt) => pt.y),
          showSymbol: categories.length <= 36,
          symbol: "circle",
          symbolSize: 5,
          itemStyle: {
            color: tokens.card,
            borderColor: resolved,
            borderWidth: 2,
          },
          lineStyle: {
            color: resolved,
            width: 2,
            type: series.dashed ? "dashed" : "solid",
          },
          areaStyle:
            areaOpacity > 0 && !series.dashed
              ? { color: resolved, opacity: areaOpacity }
              : undefined,
        };
      }),
    };
  }, [
    tokens,
    data,
    colors,
    areaOpacity,
    yMin,
    yMax,
    rotateXLabels,
    filterZeroValues,
    formatValue,
  ]);

  return (
    <ChartCard
      title={title}
      meta={meta}
      controls={controls}
      legend={legend}
      rows={rows}
      rowsLabel={rowsLabel}
      formatValue={formatValue}
      total={total}
    >
      <div style={{ height }}>
        <EChart option={option} ariaLabel={rowsLabel} />
      </div>
    </ChartCard>
  );
}
