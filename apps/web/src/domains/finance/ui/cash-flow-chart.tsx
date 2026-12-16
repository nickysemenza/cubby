import type { CashFlowProjectionOut } from "@cubby/schemas/cash-flow";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { BarCustomLayerProps, BarDatum } from "@nivo/bar";
import { type ReactNode, useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import { RecordBucketLabel } from "~/entity/components/record-mark";
import {
  nivoBarChrome,
  nivoChartTheme,
  nivoCurrencyAxis,
  type SunroomPattern,
  sunroomHatchDefs,
} from "~/lib/nivo-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import { NivoChartCard } from "~/ui/data-ink/nivo-chart-card";
import { ResponsiveBar } from "~/ui/data-ink/nivo-responsive";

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

// Baseline buckets share one sequential family so the recurring floor reads
// as one layer; envelopes, committed and scenarios each get a distinct hue.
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

type MonthDatum = BarDatum & { label: string; net: number };

/** The net series drawn over the bars at each month's band center. */
const netLineLayer = (rows: readonly MonthDatum[]) =>
  function NetLine({ bars, yScale }: BarCustomLayerProps<MonthDatum>) {
    // SAFETY: a vertical bar chart's value scale is linear, so it maps a
    // number to a pixel offset.
    const scaleY = yScale as (value: number) => number;
    const centers = new Map<string, number>();
    for (const bar of bars)
      centers.set(String(bar.data.indexValue), bar.x + bar.width / 2);
    const points = rows.flatMap((row) => {
      const x = centers.get(row.label);
      return x === undefined ? [] : [{ x, y: scaleY(row.net) }];
    });
    if (points.length === 0) return null;
    return (
      <g aria-hidden="true">
        <path
          d={points
            .map(
              (point, index) =>
                `${index === 0 ? "M" : "L"}${point.x},${point.y}`,
            )
            .join(" ")}
          fill="none"
          stroke={NET_COLOR}
          strokeWidth={1.5}
        />
        {points.map((point) => (
          <circle
            key={point.x}
            cx={point.x}
            cy={point.y}
            r={2.5}
            fill="var(--card)"
            stroke={NET_COLOR}
            strokeWidth={1.5}
          />
        ))}
      </g>
    );
  };

/**
 * Monthly stacked outflow above the axis (baseline buckets, envelopes,
 * committed, outflow scenarios), inflow scenarios below it, and the net line.
 * A specialized bar renderer: the chart kit has no signed stack with an
 * overlaid series.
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
    // The value scale must hold both signed stacks AND the net line, which
    // can sit outside either stack (a net below a month's inflow bar).
    const stack = (row: MonthDatum, sign: 1 | -1) =>
      segments.reduce((sum, segment) => {
        const value = Number(row[segment.key] ?? 0);
        return value * sign > 0 ? sum + value : sum;
      }, 0);
    const extent = rows.flatMap((row) => [
      stack(row, 1),
      stack(row, -1),
      ...(showNet ? [row.net] : []),
    ]);
    const totals = segments.flatMap((segment) => {
      const value = rows.reduce(
        (sum, row) => sum + Number(row[segment.key] ?? 0),
        0,
      );
      return value === 0 ? [] : [{ segment, value }];
    });
    return {
      segments,
      byKey,
      rows,
      totals,
      patterned: sunroomHatchDefs(
        segments.flatMap((segment) =>
          segment.pattern
            ? [
                {
                  key: segment.key,
                  color: segment.color,
                  pattern: segment.pattern,
                },
              ]
            : [],
        ),
      ),
      netLine: netLineLayer(rows),
      valueScale: {
        type: "linear" as const,
        min: Math.min(0, ...extent),
        max: Math.max(0, ...extent),
        nice: true,
      },
    };
  }, [data, showNet]);

  const stride = Math.ceil(view.rows.length / 12);
  return (
    <NivoChartCard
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
        detail:
          segment.key === "scenarioInflow"
            ? "Inflow, drawn below the axis"
            : undefined,
        onSelect: segment.target
          ? () => {
              if (segment.target) onOpen(segment.target);
            }
          : undefined,
      }))}
      rowsLabel="Projected cash flow by series across the horizon"
      totalLabel={
        showNet ? "Outflow less scenario inflow" : "Current plan outflow"
      }
    >
      <div className="h-[340px]">
        <ResponsiveBar<MonthDatum>
          data={view.rows}
          keys={view.segments.map((segment) => segment.key)}
          indexBy="label"
          margin={{ top: 12, right: 16, bottom: 36, left: 64 }}
          padding={0.35}
          valueScale={view.valueScale}
          colors={({ id }) =>
            view.byKey.get(String(id))?.color ?? "var(--chart-neutral)"
          }
          {...view.patterned}
          {...nivoBarChrome}
          axisBottom={{
            tickSize: 0,
            tickPadding: 8,
            tickValues: view.rows
              .map((row) => row.label)
              .filter((_, index) => index % stride === 0),
          }}
          axisLeft={nivoCurrencyAxis}
          enableLabel={false}
          enableGridX={false}
          enableGridY
          markers={[
            {
              axis: "y",
              value: 0,
              lineStyle: {
                stroke: "var(--muted-foreground)",
                strokeWidth: 1,
              },
            },
          ]}
          layers={[
            "grid",
            "axes",
            "bars",
            "markers",
            ...(showNet ? [view.netLine] : []),
          ]}
          onClick={(datum) => {
            const target = view.byKey.get(String(datum.id))?.target;
            if (target) onOpen(target);
          }}
          tooltip={({ id, value, indexValue, data: row }) => {
            const segment = view.byKey.get(String(id));
            return (
              <ChartTooltip>
                <div className="mb-1 font-medium">{indexValue}</div>
                <div className="flex items-center gap-2">
                  <span
                    className="size-2.5 rounded-full"
                    style={{ backgroundColor: segment?.color }}
                  />
                  <RecordBucketLabel
                    entity={segment?.mark?.entity ?? null}
                    id={segment?.mark?.id ?? ""}
                    emoji={segment?.mark?.emoji}
                    size={12}
                  >
                    {segment?.label ?? id}
                  </RecordBucketLabel>
                  <strong className="ml-auto tabular-nums">
                    {formatCurrency(
                      (value ?? 0) *
                        (segment?.key === "scenarioInflow" ? -1 : 1),
                    )}
                  </strong>
                </div>
                {showNet && (
                  <div className="mt-1 border-t border-border pt-1 text-xs text-muted-foreground tabular-nums">
                    Modeled net{" "}
                    <span
                      className={
                        row.net < 0
                          ? "font-mono text-destructive"
                          : "font-mono text-foreground"
                      }
                    >
                      {formatCurrency(row.net)}
                    </span>
                    {segment?.target ? " · Click to open" : ""}
                  </div>
                )}
              </ChartTooltip>
            );
          }}
          theme={nivoChartTheme}
        />
      </div>
    </NivoChartCard>
  );
}
