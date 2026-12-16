import type { CashFlowProjectionOut } from "@cubby/schemas/cash-flow";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { EChartsCoreOption } from "echarts/core";
import { type ReactNode, useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import { RecordBucketLabel } from "~/entity/components/record-mark";
import {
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
import { ChartCard } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";

/** A clicked segment's source: a baseline bucket's Ledger rows or a project. */
export type CashFlowSegmentTarget =
  | { kind: "ledger"; filter: Record<string, string> }
  | { kind: "project"; id: string };

type Segment = {
  key: string;
  label: string;
  /** The bucket's record identity, for its mark; null for a plain series. */
  mark: { entity: ShortcodeEntity; id: string; emoji: string | null } | null;
  color: string;
  /** Committed spend is hatched and scenarios dotted: neither has happened. */
  pattern?: SunroomPattern;
  target: CashFlowSegmentTarget | null;
};

const BASELINE_COLORS = [
  "var(--chart-seq-5)",
  "var(--chart-seq-4)",
  "var(--chart-seq-3)",
  "var(--chart-seq-2)",
  "var(--chart-seq-1)",
];
const ENVELOPE_COLOR = "var(--chart-1)";
const COMMITTED_COLOR = "var(--chart-6)";
const SCENARIO_OUT_COLOR = "var(--chart-4)";
const SCENARIO_IN_COLOR = "var(--chart-positive)";
const NET_COLOR = "var(--chart-5)";

export const cashFlowSegments = (data: CashFlowProjectionOut): Segment[] => [
  ...data.baseline.map((row, index) => ({
    key: `baseline:${row.key}`,
    label: row.label,
    mark: {
      entity: "spendingCategory" as const,
      id: row.key,
      emoji: row.emoji,
    },
    color: BASELINE_COLORS[index % BASELINE_COLORS.length]!,
    target: row.ledgerFilter
      ? ({ kind: "ledger", filter: row.ledgerFilter } as const)
      : null,
  })),
  ...data.envelopes.map((envelope) => ({
    key: `envelope:${envelope.id}`,
    label: envelope.name,
    mark: {
      entity: "project" as const,
      id: envelope.id,
      emoji: envelope.emoji,
    },
    color: ENVELOPE_COLOR,
    target: { kind: "project", id: envelope.id } as const,
  })),
  {
    key: "committed",
    label: "Committed",
    mark: null,
    color: COMMITTED_COLOR,
    pattern: "hatch",
    target: null,
  },
  {
    key: "scenarioOutflow",
    label: "Scenario outflow",
    mark: null,
    color: SCENARIO_OUT_COLOR,
    pattern: "dots",
    target: null,
  },
  {
    key: "scenarioInflow",
    label: "Scenario inflow",
    mark: null,
    color: SCENARIO_IN_COLOR,
    pattern: "dots",
    target: null,
  },
];

type MonthDatum = Record<string, string | number> & {
  label: string;
  net: number;
};

/**
 * Monthly stacked outflow above the axis (baseline buckets, envelopes,
 * committed, outflow scenarios), inflow scenarios below it (`stackStrategy:
 * "samesign"`), and a native ECharts net line series overlaid on the same axis.
 */
export function CashFlowChart({
  data,
  onOpen,
  legend,
  showNet,
}: {
  data: CashFlowProjectionOut;
  onOpen: (target: CashFlowSegmentTarget) => void;
  /** The series key, drawn inside the card under the plot. */
  legend?: ReactNode;
  showNet: boolean;
}) {
  const tokens = useChartTokens();

  const view = useMemo(() => {
    const segments = cashFlowSegments(data);
    const byKey = new Map(segments.map((segment) => [segment.key, segment]));
    const rows: MonthDatum[] = data.months.map((month) => {
      const row: MonthDatum = {
        label: monthLabel(month.month),
        net: month.net,
      };
      for (const entry of month.baseline)
        row[`baseline:${entry.key}`] = entry.amount;
      for (const entry of month.envelopes)
        row[`envelope:${entry.id}`] = entry.amount;
      row.committed = month.committed;
      row.scenarioOutflow = month.scenarioOutflow;
      row.scenarioInflow = -month.scenarioInflow;
      return row;
    });
    const totals = segments.flatMap((segment) => {
      const value = rows.reduce(
        (sum, row) => sum + Number(row[segment.key] ?? 0),
        0,
      );
      return value === 0 ? [] : [{ segment, value }];
    });

    const axis = orchardAxisStyle(tokens);
    const stride = Math.max(1, Math.ceil(rows.length / 12));
    const netColor = tokens.resolveColor(NET_COLOR);

    const series: unknown[] = segments.map((segment) => {
      const style = patternedItemStyle(segment.color, segment.pattern, tokens);
      return {
        id: segment.key,
        name: segment.label,
        type: "bar",
        stack: "cash-flow",
        stackStrategy: "samesign",
        barMaxWidth: 30,
        itemStyle: {
          ...style,
          borderRadius: 1,
        },
        data: rows.map((row) => Number(row[segment.key] ?? 0)),
      };
    });

    if (showNet) {
      series.push({
        id: "__net__",
        name: "Modeled net",
        type: "line",
        z: 10,
        symbol: "circle",
        symbolSize: 5,
        itemStyle: {
          color: tokens.card,
          borderColor: netColor,
          borderWidth: 1.5,
        },
        lineStyle: {
          color: netColor,
          width: 1.5,
        },
        data: rows.map((row) => row.net),
      });
    }

    const option: EChartsCoreOption = {
      ...orchardBaseOption(tokens),
      grid: { top: 14, right: 16, bottom: 48, left: 64 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0] as { dataIndex?: number } | undefined;
          const row =
            typeof first?.dataIndex === "number"
              ? rows[first.dataIndex]
              : undefined;
          if (!row) return "";
          const lines = items
            .map((raw) => {
              const item = raw as {
                seriesId?: string;
                seriesName?: string;
                value?: number;
                color?: string;
              };
              const val = Number(item.value ?? 0);
              if (item.seriesId !== "__net__" && val === 0) return "";
              const seg = item.seriesId ? byKey.get(item.seriesId) : undefined;
              const swatchColor = seg
                ? tokens.resolveColor(seg.color)
                : item.seriesId === "__net__"
                  ? netColor
                  : String(item.color ?? tokens.palette[0]);
              return `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${tooltipSwatchHtml(swatchColor, seg?.pattern)}<span>${escapeTooltipHtml(String(item.seriesName ?? ""))}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(val))}</strong></div>`;
            })
            .filter(Boolean);
          return `<div style="margin-bottom:4px;font-weight:500;">${escapeTooltipHtml(row.label)}</div>${lines.join("")}`;
        },
      },
      xAxis: {
        type: "category",
        data: rows.map((row) => row.label),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          ...axis.axisLabel,
          rotate: -45,
          interval: (index: number) =>
            index % stride === 0 || index === rows.length - 1,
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
      series,
    };

    return { segments, byKey, rows, totals, option };
  }, [data, showNet, tokens]);

  return (
    <ChartCard
      title={showNet ? "Monthly what-if cash flow" : "Monthly current plan"}
      meta={
        showNet
          ? "The line shows modeled net. Inflows and credits appear below $0."
          : "Costs appear above $0 and credits below $0."
      }
      legend={
        legend == null ? undefined : (
          <div className="mt-2 border-t border-border pt-2">{legend}</div>
        )
      }
      rows={view.totals.map(({ segment, value }) => ({
        key: segment.key,
        label: (
          <RecordBucketLabel
            entity={segment.mark?.entity ?? null}
            id={segment.mark?.id ?? ""}
            emoji={segment.mark?.emoji}
            size={12}
          >
            {segment.label}
          </RecordBucketLabel>
        ),
        value,
        color: segment.color,
        pattern: segment.pattern,
        onSelect: segment.target
          ? () => onOpen(segment.target!)
          : undefined,
      }))}
      rowsLabel="Cash flow segments"
      polarity="cashflow"
    >
      <div className="h-[340px]">
        <EChart
          option={view.option}
          ariaLabel={
            showNet ? "Monthly what-if cash flow" : "Monthly current plan"
          }
          interactive
          onClick={(event) => {
            const segment = event.seriesId
              ? view.byKey.get(event.seriesId)
              : undefined;
            if (segment?.target) onOpen(segment.target);
          }}
        />
      </div>
    </ChartCard>
  );
}
