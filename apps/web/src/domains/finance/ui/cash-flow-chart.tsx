import type { CashFlowProjectionOut } from "@cubby/schemas/cash-flow";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { type ReactNode, useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordBucketLabel } from "~/entity/components/record-mark";
import {
  patternedItemStyle,
  type SunroomPattern,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  LineSwatch,
} from "~/ui/data-ink/chart-card";
import type { WaterfallStep } from "~/ui/data-ink/comparison-options";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { MoneyTimeline } from "./money-timeline";

/** A clicked segment's source: a baseline bucket's Ledger rows or a project. */
export type CashFlowSegmentTarget =
  | { kind: "ledger"; filter: Record<string, string> }
  | { kind: "project"; id: string };

interface CashFlowPlotSegment {
  key: string;
  label: string;
  /** The bucket's record identity, for its mark; null for a grouped or plain series. */
  mark: { entity: ShortcodeEntity; id: string; emoji: string | null } | null;
  color: string;
  /** Committed spend is hatched and scenarios dotted: neither has happened. */
  pattern?: SunroomPattern;
  target: CashFlowSegmentTarget | null;
}

const BASELINE_REGULAR_COLOR = "var(--chart-1)";
const BASELINE_IRREGULAR_COLOR = "var(--chart-seq-3)";
const TOP_ENVELOPE_COLORS = [
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-5)",
  "var(--chart-7)",
] as const;
const OTHER_ENVELOPES_COLOR = "var(--chart-remainder)";
const COMMITTED_COLOR = "var(--chart-6)";
const COMMITTED_CREDIT_COLOR = "var(--chart-positive)";
const SCENARIO_OUT_COLOR = "var(--brand-domain-finance)";
const SCENARIO_IN_COLOR = "var(--chart-positive)";
const CASH_FLOW_NET_COLOR = "var(--foreground-strong)";

const TOP_ENVELOPE_LIMIT = 4;

interface PreparedCashFlow {
  /** Compact, scannable series plotted in the stacked bar chart (<= 9 series). */
  chartSegments: CashFlowPlotSegment[];
  /** Exact per-category baseline + per-project envelope rows for the Rows view. */
  detailRows: Array<{ segment: CashFlowPlotSegment; value: number }>;
  months: Array<{
    net: number;
    values: Record<string, number>;
  }>;
}

/**
 * Collapses 20+ baseline categories into 1–2 calm Baseline bands, promotes the
 * top 4 project envelopes to distinct chromatic slots, folds remaining projects
 * into `Other projects (n)`, and splits signed commitments into `Committed`
 * (above $0) vs `Committed credits` (below $0) while preserving every exact
 * category and project for the Rows view.
 */
function prepareCashFlowData(
  data: CashFlowProjectionOut,
  showNet: boolean,
): PreparedCashFlow {
  const baselineByKey = new Map(data.baseline.map((b) => [b.key, b]));
  const envelopeById = new Map(data.envelopes.map((e) => [e.id, e]));

  // Track both total and whether any single month had nonzero activity
  // (so offsetting months never vanish from Rows).
  const baselineMonthlyActive = new Map<string, boolean>();
  const baselineTotals = new Map<string, number>();
  const envelopeMonthlyActive = new Map<string, boolean>();
  const envelopeTotals = new Map<string, number>();

  let hasRegularBaseline = false;
  let hasIrregularBaseline = false;
  let hasCommittedOutflow = false;
  let hasCommittedCredit = false;
  let hasScenarioOutflow = false;
  let hasScenarioInflow = false;

  for (const month of data.months) {
    for (const entry of month.baseline) {
      if (entry.amount !== 0) {
        baselineMonthlyActive.set(entry.key, true);
        const meta = baselineByKey.get(entry.key);
        if (meta?.irregular) hasIrregularBaseline = true;
        else hasRegularBaseline = true;
      }
      baselineTotals.set(
        entry.key,
        (baselineTotals.get(entry.key) ?? 0) + entry.amount,
      );
    }
    for (const entry of month.envelopes) {
      if (entry.amount !== 0) envelopeMonthlyActive.set(entry.id, true);
      envelopeTotals.set(
        entry.id,
        (envelopeTotals.get(entry.id) ?? 0) + entry.amount,
      );
    }
    if (month.committed > 0) hasCommittedOutflow = true;
    if (month.committed < 0) hasCommittedCredit = true;
    if (month.scenarioOutflow !== 0) hasScenarioOutflow = true;
    if (month.scenarioInflow !== 0) hasScenarioInflow = true;
  }

  // Rank active project envelopes by magnitude across the horizon.
  const activeEnvelopes = data.envelopes
    .filter((env) => envelopeMonthlyActive.get(env.id))
    .sort(
      (a, b) =>
        Math.abs(envelopeTotals.get(b.id) ?? 0) -
        Math.abs(envelopeTotals.get(a.id) ?? 0),
    );
  const topEnvelopes = activeEnvelopes.slice(0, TOP_ENVELOPE_LIMIT);
  const otherEnvelopes = activeEnvelopes.slice(TOP_ENVELOPE_LIMIT);
  const topEnvelopeColorById = new Map(
    topEnvelopes.map((env, idx) => [env.id, TOP_ENVELOPE_COLORS[idx]!]),
  );

  // Build compact chart segments (<= 9 series).
  const chartSegments: CashFlowPlotSegment[] = [];
  if (hasRegularBaseline) {
    chartSegments.push({
      key: "baseline:regular",
      label: hasIrregularBaseline ? "Baseline · regular" : "Baseline",
      mark: null,
      color: BASELINE_REGULAR_COLOR,
      target: null,
    });
  }
  if (hasIrregularBaseline) {
    chartSegments.push({
      key: "baseline:irregular",
      label: hasRegularBaseline ? "Baseline · irregular" : "Baseline",
      mark: null,
      color: BASELINE_IRREGULAR_COLOR,
      target: null,
    });
  }
  for (const env of topEnvelopes) {
    chartSegments.push({
      key: `envelope:${env.id}`,
      label: env.name,
      mark: { entity: "project", id: env.id, emoji: env.emoji },
      color: topEnvelopeColorById.get(env.id)!,
      target: { kind: "project", id: env.id },
    });
  }
  if (otherEnvelopes.length > 0) {
    chartSegments.push({
      key: "envelope:other",
      label: `Other projects (${otherEnvelopes.length})`,
      mark: null,
      color: OTHER_ENVELOPES_COLOR,
      target: null,
    });
  }
  if (hasCommittedOutflow) {
    chartSegments.push({
      key: "committed",
      label: "Committed",
      mark: null,
      color: COMMITTED_COLOR,
      pattern: "hatch",
      target: null,
    });
  }
  if (hasCommittedCredit) {
    chartSegments.push({
      key: "committedCredit",
      label: "Committed credits",
      mark: null,
      color: COMMITTED_CREDIT_COLOR,
      pattern: "hatch",
      target: null,
    });
  }
  if (showNet && hasScenarioOutflow) {
    chartSegments.push({
      key: "scenarioOutflow",
      label: "Scenario outflow",
      mark: null,
      color: SCENARIO_OUT_COLOR,
      pattern: "dots",
      target: null,
    });
  }
  if (showNet && hasScenarioInflow) {
    chartSegments.push({
      key: "scenarioInflow",
      label: "Scenario inflow",
      mark: null,
      color: SCENARIO_IN_COLOR,
      pattern: "dots",
      target: null,
    });
  }

  // Monthly values keyed by chart segment key.
  const months = data.months.map((month) => {
    const values: Record<string, number> = {};
    let regularSum = 0;
    let irregularSum = 0;
    for (const entry of month.baseline) {
      const meta = baselineByKey.get(entry.key);
      if (meta?.irregular) irregularSum += entry.amount;
      else regularSum += entry.amount;
    }
    if (hasRegularBaseline) values["baseline:regular"] = regularSum;
    if (hasIrregularBaseline) values["baseline:irregular"] = irregularSum;

    let otherEnvSum = 0;
    for (const entry of month.envelopes) {
      if (topEnvelopeColorById.has(entry.id)) {
        values[`envelope:${entry.id}`] = entry.amount;
      } else {
        otherEnvSum += entry.amount;
      }
    }
    if (otherEnvelopes.length > 0) values["envelope:other"] = otherEnvSum;
    if (hasCommittedOutflow) {
      values.committed = month.committed > 0 ? month.committed : 0;
    }
    if (hasCommittedCredit) {
      values.committedCredit = month.committed < 0 ? month.committed : 0;
    }
    if (showNet && hasScenarioOutflow) {
      values.scenarioOutflow = month.scenarioOutflow;
    }
    if (showNet && hasScenarioInflow) {
      values.scenarioInflow = -month.scenarioInflow;
    }

    return {
      net: month.net,
      values,
    };
  });

  // Exact detail rows for the Rows toggle (filtered by nonzero monthly activity).
  const detailRows: Array<{ segment: CashFlowPlotSegment; value: number }> = [];
  for (const row of data.baseline) {
    if (!baselineMonthlyActive.get(row.key)) continue;
    detailRows.push({
      segment: {
        key: `baseline:${row.key}`,
        label: row.label,
        mark: {
          entity: "spendingCategory",
          id: row.key,
          emoji: row.emoji,
        },
        color: row.irregular
          ? BASELINE_IRREGULAR_COLOR
          : BASELINE_REGULAR_COLOR,
        target: row.ledgerFilter
          ? { kind: "ledger", filter: row.ledgerFilter }
          : null,
      },
      value: baselineTotals.get(row.key) ?? 0,
    });
  }
  for (const env of activeEnvelopes) {
    const info = envelopeById.get(env.id) ?? env;
    detailRows.push({
      segment: {
        key: `envelope:${env.id}`,
        label: info.name,
        mark: { entity: "project", id: info.id, emoji: info.emoji },
        color: topEnvelopeColorById.get(env.id) ?? OTHER_ENVELOPES_COLOR,
        target: { kind: "project", id: info.id },
      },
      value: envelopeTotals.get(env.id) ?? 0,
    });
  }
  if (hasCommittedOutflow) {
    detailRows.push({
      segment: {
        key: "committed",
        label: "Committed",
        mark: null,
        color: COMMITTED_COLOR,
        pattern: "hatch",
        target: null,
      },
      value: data.months.reduce(
        (sum, m) => sum + (m.committed > 0 ? m.committed : 0),
        0,
      ),
    });
  }
  if (hasCommittedCredit) {
    detailRows.push({
      segment: {
        key: "committedCredit",
        label: "Committed credits",
        mark: null,
        color: COMMITTED_CREDIT_COLOR,
        pattern: "hatch",
        target: null,
      },
      value: data.months.reduce(
        (sum, m) => sum + (m.committed < 0 ? m.committed : 0),
        0,
      ),
    });
  }
  if (showNet && hasScenarioOutflow) {
    detailRows.push({
      segment: {
        key: "scenarioOutflow",
        label: "Scenario outflow",
        mark: null,
        color: SCENARIO_OUT_COLOR,
        pattern: "dots",
        target: null,
      },
      value: data.months.reduce((sum, m) => sum + m.scenarioOutflow, 0),
    });
  }
  if (showNet && hasScenarioInflow) {
    detailRows.push({
      segment: {
        key: "scenarioInflow",
        label: "Scenario inflow",
        mark: null,
        color: SCENARIO_IN_COLOR,
        pattern: "dots",
        target: null,
      },
      value: data.months.reduce((sum, m) => sum - m.scenarioInflow, 0),
    });
  }

  return { chartSegments, detailRows, months };
}

/**
 * One month as a bridge: scenario inflow up, then baseline, projects,
 * commitments and scenario outflow down, to the month's net. Chart values
 * plot outflow positive; the bridge signs them as changes to cash.
 */
export function cashFlowBridge(
  values: Record<string, number>,
  scenarioInflow: number,
): WaterfallStep[] {
  const sum = (match: (key: string) => boolean) =>
    Object.entries(values).reduce(
      (total, [key, value]) => (match(key) ? total + value : total),
      0,
    );
  const steps: WaterfallStep[] = [];
  if (scenarioInflow !== 0)
    steps.push({
      key: "inflow",
      label: "Scenario inflow",
      value: scenarioInflow,
    });
  const outflows: Array<[string, string, (key: string) => boolean]> = [
    ["baseline", "Baseline", (key) => key.startsWith("baseline:")],
    ["projects", "Projects", (key) => key.startsWith("envelope:")],
    ["committed", "Committed", (key) => key.startsWith("committed")],
    ["scenario", "Scenario outflow", (key) => key === "scenarioOutflow"],
  ];
  for (const [key, label, match] of outflows) {
    const amount = sum(match);
    if (amount !== 0) steps.push({ key, label, value: -amount });
  }
  if (steps.length === 0) return [];
  steps.push({ key: "net", label: "Net", value: 0, total: true });
  return steps;
}

/**
 * Monthly stacked outflow above the axis (collapsed baseline, top-4 envelopes +
 * Other projects, committed, outflow scenarios), committed credits & inflow
 * scenarios below it (`stackStrategy: "samesign"`), and a native ECharts net
 * line overlaid when scenarios are active.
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
    const prepared = prepareCashFlowData(data, showNet);
    const byKey = new Map(
      prepared.chartSegments.map((segment) => [segment.key, segment]),
    );
    const netColor = tokens.resolveColor(CASH_FLOW_NET_COLOR);

    const series: unknown[] = prepared.chartSegments.map((segment) => {
      const style = patternedItemStyle(segment.color, segment.pattern, tokens);
      return {
        id: segment.key,
        name: segment.label,
        type: "bar",
        stack: "cash-flow",
        stackStrategy: "samesign",
        barMaxWidth: 32,
        itemStyle: {
          ...style,
          ...(segment.pattern === "dots"
            ? {
                color: tokens.resolveColor(
                  "color-mix(in oklab, " + segment.color + " 28%, var(--card))",
                ),
              }
            : {}),
          borderRadius: [4, 4, 4, 4],
          borderColor: tokens.card,
          borderWidth: 1.5,
        },
        data: prepared.months.map((month) => month.values[segment.key] ?? 0),
      };
    });

    if (showNet) {
      series.push({
        id: "__net__",
        name: "Modeled net",
        type: "line",
        silent: true,
        z: 10,
        symbol: "circle",
        symbolSize: 4,
        itemStyle: {
          color: tokens.card,
          borderColor: netColor,
          borderWidth: 1.5,
        },
        lineStyle: {
          color: netColor,
          width: 1.5,
        },
        data: prepared.months.map((month) => month.net),
      });
    }

    let running = 0;
    const months = data.months.map((m, i) => {
      running += Math.round(m.outflow * 100);
      const values = prepared.months[i]?.values ?? {};
      const commitments = data.commitments.filter((row) => {
        const month = (row.scenarioDate ?? row.date).slice(0, 7);
        return month === m.month || (i === 0 && month < m.month);
      });
      return {
        month: m.month,
        value: m.outflow,
        running: running / 100,
        bridge: cashFlowBridge(values, showNet ? m.scenarioInflow : 0),
        details: [
          ...prepared.chartSegments.flatMap((segment) => {
            const amount = values[segment.key];
            if (!amount) return [];
            const target = segment.target;
            return [
              {
                key: segment.key,
                label: segment.label,
                amount:
                  segment.key === "scenarioInflow" ? m.scenarioInflow : amount,
                color: segment.color,
                pattern: segment.pattern,
                open: target ? () => onOpen(target) : undefined,
              },
            ];
          }),
          ...(showNet
            ? [
                { label: "Current plan", amount: m.currentPlanOutflow },
                {
                  label: "Outflow change",
                  amount: m.outflow - m.currentPlanOutflow,
                },
                { label: "Modeled net", amount: m.net },
              ]
            : []),
        ],
        evidence: commitments.length ? (
          <Disclosure summary={<>Commitments ({commitments.length})</>}>
            {commitments.map((row) => (
              <div key={row.id} className="border-t border-border py-1">
                <EntityRefLink entity="expense" id={row.id} name={row.name} />
                <div className="flex flex-wrap justify-between gap-1 font-mono">
                  <span>
                    {row.date}
                    {row.scenarioDate && " → " + row.scenarioDate}
                  </span>
                  {row.amount === null
                    ? "Unpriced"
                    : formatCurrency(row.amount)}
                </div>
              </div>
            ))}
          </Disclosure>
        ) : null,
      };
    });
    const segmentTotals = new Map<string, number>();
    for (const segment of prepared.chartSegments) {
      segmentTotals.set(
        segment.key,
        prepared.months.reduce(
          (sum, month) => sum + (month.values[segment.key] ?? 0),
          0,
        ),
      );
    }

    return { prepared, byKey, series, months, segmentTotals };
  }, [data, showNet, tokens, onOpen]);

  const firstMonth = data.months[0]?.month;
  const lastMonth = data.months.at(-1)?.month;
  const horizonRange =
    firstMonth && lastMonth
      ? `${monthLabel(firstMonth)} – ${monthLabel(lastMonth)}`
      : null;

  const defaultLegend = (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border pt-2">
      <ChartInlineLegend
        className="pt-0"
        items={view.prepared.chartSegments.map((segment) => {
          const rawTotal = view.segmentTotals.get(segment.key) ?? 0;
          const displayTotal =
            segment.key === "scenarioInflow" ? Math.abs(rawTotal) : rawTotal;
          return {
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
            value: formatCurrency(displayTotal),
            color: segment.color,
            pattern: segment.pattern,
          };
        })}
      />
      {showNet ? (
        <span className="inline-flex items-center gap-1.5 text-xs">
          <LineSwatch color={CASH_FLOW_NET_COLOR} />
          <span className="text-muted-foreground">Modeled net</span>
          <span className="font-mono font-semibold text-foreground-strong tabular-nums">
            {formatCurrency(data.totals.netAfterScenarios)}
          </span>
        </span>
      ) : null}
    </div>
  );

  return (
    <ChartCard
      className="rounded-none border-0 p-0 shadow-none"
      eyebrow={
        (showNet ? "Monthly what-if cash flow" : "Monthly current plan") +
        (horizonRange ? ` · ${horizonRange}` : "")
      }
      hero={formatCurrency(
        showNet ? data.totals.netAfterScenarios : data.totals.horizonOutflow,
      )}
      meta={
        showNet
          ? "Modeled net · solid line shows inflow minus outflow · inflows and credits plot below $0"
          : "Projected outflow · outflows appear above $0 · credits appear below $0"
      }
      legend={
        legend != null ? (
          <div className="mt-2 border-t border-border pt-2">{legend}</div>
        ) : (
          defaultLegend
        )
      }
      rows={view.prepared.detailRows.map(({ segment, value }) => ({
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
        onSelect: segment.target ? () => onOpen(segment.target!) : undefined,
      }))}
      rowsLabel="Cash flow segments"
      polarity="cashflow"
    >
      <MoneyTimeline
        months={view.months}
        projection={view.series}
        onClick={(event) => {
          const segment = event.seriesId
            ? view.byKey.get(event.seriesId)
            : undefined;
          if (segment?.target) onOpen(segment.target);
        }}
      />
    </ChartCard>
  );
}
