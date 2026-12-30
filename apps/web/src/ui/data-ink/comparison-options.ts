import type { EChartsCoreOption } from "echarts/core";

import {
  orchardAxisStyle,
  orchardBaseOption,
  silentAxisTooltip,
  zeroLine,
  type ChartTokens,
} from "~/lib/chart-theme";

import type { ValuePolarity } from "./spark-options";

/** Prefix a figure with + or a true minus sign. Zero stays unsigned. */
export function signed(value: number, format: (value: number) => string) {
  if (value > 0) return "+" + format(value);
  if (value < 0) return "\u2212" + format(Math.abs(value));
  return format(0);
}

export interface WaterfallStep {
  key: string;
  label: string;
  /** Signed change (income positive, spend negative). Ignored on totals. */
  value: number;
  /** A subtotal or net bar drawn from zero to the running total. */
  total?: boolean;
}

export interface WaterfallBar {
  key: string;
  label: string;
  kind: "up" | "down" | "total";
  /** The signed change, or the running total for a total bar. */
  change: number;
  start: number;
  end: number;
  low: number;
  high: number;
}

/** Running-total geometry of a bridge: each step floats from the previous
 * total; a total bar stands on zero. */
export function waterfallBars(steps: readonly WaterfallStep[]): WaterfallBar[] {
  let running = 0;
  return steps.map((step) => {
    if (step.total) {
      return {
        key: step.key,
        label: step.label,
        kind: "total",
        change: running,
        start: 0,
        end: running,
        low: Math.min(0, running),
        high: Math.max(0, running),
      };
    }
    const start = running;
    const end = running + step.value;
    running = end;
    return {
      key: step.key,
      label: step.label,
      kind: step.value < 0 ? "down" : "up",
      change: step.value,
      start,
      end,
      low: Math.min(start, end),
      high: Math.max(start, end),
    };
  });
}

/**
 * A bridge (cash flow, budget variance): transparent stacked base, positive
 * steps in `--chart-positive`, negative in `--chart-negative`, totals in
 * `--chart-1`, dotted connectors at each running total, and a solid zero line.
 */
export function waterfallOption({
  steps,
  tokens,
  formatValue,
  formatAxis = formatValue,
}: {
  steps: readonly WaterfallStep[];
  tokens: ChartTokens;
  formatValue: (value: number) => string;
  formatAxis?: (value: number) => string;
}): EChartsCoreOption {
  const bars = waterfallBars(steps);
  const axis = orchardAxisStyle(tokens);
  const total = tokens.resolveColor("var(--chart-1)");
  const colorOf = (bar: WaterfallBar) =>
    bar.kind === "total"
      ? total
      : bar.kind === "up"
        ? tokens.positive
        : tokens.destructive;
  const connectors = bars
    .slice(0, -1)
    .map((bar, index) => [
      { coord: [index, bar.end] },
      { coord: [index + 1, bar.end] },
    ]);
  return {
    ...orchardBaseOption(tokens),
    tooltip: silentAxisTooltip(tokens),
    grid: { left: 8, right: 8, top: 22, bottom: 4, containLabel: true },
    xAxis: {
      type: "category",
      data: bars.map((bar) => bar.label),
      ...axis,
      axisLabel: { ...axis.axisLabel, fontFamily: tokens.fontSans },
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      ...axis,
      axisLabel: { ...axis.axisLabel, formatter: formatAxis },
    },
    series: [
      {
        id: "base",
        type: "bar",
        stack: "waterfall",
        stackStrategy: "all",
        silent: true,
        data: bars.map((bar) => bar.low),
        itemStyle: { color: "transparent" },
        emphasis: { disabled: true },
        z: 1,
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: {
            color: tokens.mutedForeground,
            width: 1,
            type: [2, 2],
          },
          emphasis: { disabled: true },
          data: connectors,
        },
      },
      {
        id: "step",
        type: "bar",
        stack: "waterfall",
        stackStrategy: "all",
        barMaxWidth: 40,
        barMinHeight: 2,
        data: bars.map((bar) => ({
          value: bar.high - bar.low,
          itemStyle: {
            color: colorOf(bar),
            opacity: bar.kind === "total" ? 0.95 : 0.85,
            borderRadius: 2,
          },
        })),
        label: {
          show: true,
          position: "top",
          color: tokens.foreground,
          fontFamily: tokens.fontMono,
          fontSize: 10,
          formatter: (params: { dataIndex: number }) => {
            const bar = bars[params.dataIndex];
            return bar ? signed(bar.change, formatValue) : "";
          },
        },
        emphasis: { focus: "self", itemStyle: { opacity: 1 } },
        blur: { itemStyle: { opacity: 0.35 } },
        z: 2,
        markLine: zeroLine(tokens),
      },
    ],
  };
}

export interface SlopeItem {
  key: string;
  label: string;
  prior: number;
  current: number;
  /** CSS color; defaults to the direction tone under the polarity. */
  color?: string;
}

/** Percent change prior → current, or null for a nonzero change from zero. */
export function slopeDeltaPct(item: Pick<SlopeItem, "prior" | "current">) {
  if (item.prior === 0) return item.current === 0 ? 0 : null;
  return ((item.current - item.prior) / Math.abs(item.prior)) * 100;
}

function formatPct(pct: number | null) {
  if (pct === null) return "new";
  const rounded = Math.round(pct);
  return (
    (rounded > 0 ? "+" : rounded < 0 ? "\u2212" : "") + Math.abs(rounded) + "%"
  );
}

/** The spoken and readout text for one mover. */
export function slopeText(
  item: SlopeItem,
  formatValue: (value: number) => string,
) {
  return (
    item.label +
    ": " +
    formatValue(item.prior) +
    " \u2192 " +
    formatValue(item.current) +
    " (" +
    formatPct(slopeDeltaPct(item)) +
    ")"
  );
}

/** Movers ranked by absolute change, steepest first. */
export function rankMovers(items: readonly SlopeItem[]) {
  return [...items].sort(
    (a, b) => Math.abs(b.current - b.prior) - Math.abs(a.current - a.prior),
  );
}

/**
 * Period-over-period movers on a two-category axis (prior → current): one
 * line per item, value labels at both ends, `%` change at the right. The
 * steepest movers draw heavier; hover focuses one line and blurs the rest.
 */
export function slopeOption({
  items,
  tokens,
  priorLabel,
  currentLabel,
  formatValue,
  polarity = "expense",
  activeKey,
}: {
  items: readonly SlopeItem[];
  tokens: ChartTokens;
  priorLabel: string;
  currentLabel: string;
  formatValue: (value: number) => string;
  polarity?: ValuePolarity;
  /** A locked or focused mover, drawn as if hovered. */
  activeKey?: string | null;
}): EChartsCoreOption {
  const axis = orchardAxisStyle(tokens);
  const ranked = rankMovers(items);
  const steep = new Set(ranked.slice(0, 2).map((item) => item.key));
  const tone = (item: SlopeItem) => {
    if (item.color) return tokens.resolveColor(item.color);
    if (item.current === item.prior) return tokens.neutral;
    const rising = item.current > item.prior;
    const good = polarity === "expense" ? !rising : rising;
    return good ? tokens.positive : tokens.destructive;
  };
  const labelBase = {
    show: true,
    fontFamily: tokens.fontMono,
    fontSize: 10,
  };
  return {
    ...orchardBaseOption(tokens),
    tooltip: { show: false },
    grid: { left: 96, right: 96, top: 12, bottom: 22, containLabel: false },
    xAxis: {
      type: "category",
      boundaryGap: false,
      data: [priorLabel, currentLabel],
      ...axis,
      splitLine: {
        show: true,
        lineStyle: { color: tokens.border, width: 1, type: "solid" },
      },
    },
    yAxis: { type: "value", show: false, scale: true },
    series: items.map((item) => {
      const color = tone(item);
      const active = activeKey != null && activeKey === item.key;
      const dimmed = activeKey != null && !active;
      return {
        id: item.key,
        name: item.label,
        type: "line",
        data: [item.prior, item.current],
        symbol: "circle",
        symbolSize: 6,
        labelLayout: { moveOverlap: "shiftY" },
        lineStyle: {
          color,
          width: steep.has(item.key) || active ? 2.5 : 1.5,
          opacity: dimmed ? 0.25 : 1,
        },
        itemStyle: { color, opacity: dimmed ? 0.25 : 1 },
        label: {
          ...labelBase,
          position: "left",
          width: 88,
          overflow: "truncate",
          color: tokens.foreground,
          opacity: dimmed ? 0.35 : 1,
          formatter: (params: { dataIndex: number }) =>
            params.dataIndex === 0
              ? item.label + " " + formatValue(item.prior)
              : "",
        },
        endLabel: {
          ...labelBase,
          color,
          fontWeight: 600,
          opacity: dimmed ? 0.35 : 1,
          formatter: () =>
            formatValue(item.current) +
            " (" +
            formatPct(slopeDeltaPct(item)) +
            ")",
        },
        emphasis: { focus: "series", lineStyle: { width: 3 } },
        blur: { lineStyle: { opacity: 0.2 }, itemStyle: { opacity: 0.2 } },
      };
    }),
  };
}
