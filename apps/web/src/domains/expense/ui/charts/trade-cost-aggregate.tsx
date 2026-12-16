import {
  type CostType,
  costTypeValues,
  type ExpenseTradeCostAggregate,
  type Trade,
  TRADE_LABELS,
} from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { capitalize } from "@cubby/schemas/values/text-case";
import { cn } from "cn";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import {
  escapeTooltipHtml,
  formatCurrencyAxisTick,
  orchardAxisStyle,
  orchardBaseOption,
  tooltipSwatchHtml,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCurrency } from "~/lib/number-format";
import { ChartCard, ChartSwatch } from "~/ui/data-ink/chart-card";
import { CrossTabTable } from "~/ui/data-ink/cross-tab-table";
import { EChart } from "~/ui/data-ink/echarts";
import type { CrossTabColumn } from "~/ui/data-ink/group-columns";
import { HEAT_CLASSES, heatBucket } from "~/ui/data-ink/heat-scale";
import {
  cellMono,
  EMPTY_MARK,
  emptyCell,
  totalCell,
} from "~/ui/data-ink/matrix-chrome";
import { getCostTypeColor } from "~/ui/data-ink/status-tone";
import { Visualization } from "~/ui/data-ink/visualization";
import { PurchasesIcon } from "~/ui/icons/purchases.gen";

import { pivotTradeCostContributions } from "./trade-cost-pivot";

const COST_KEYS = costTypeValues;
const costTypeForKey = (value: string): CostType | undefined =>
  COST_KEYS.find((key) => key === value);
const tradeForKey = (value: string): Trade | undefined =>
  Object.keys(TRADE_LABELS).find((key): key is Trade => key === value);
const UNASSIGNED_TRADE_KEY = "__unassigned__";
const tradeLabel = (trade: Trade | null) =>
  trade === null ? "Unassigned trade" : TRADE_LABELS[trade];

/** Column key is the cost type itself, so cells index `row.cells` directly. */
const COLUMNS: CrossTabColumn<CostType>[] = COST_KEYS.map((key) => ({
  key,
  data: key,
}));

const PINNED = [{ key: "total", label: "Total", className: totalCell }];

/**
 * `expense.analytics`'s `tradeCostMatrix` is already one row per trade×costType
 * (server-aggregated), so it only needs normalizing to the shared contribution
 * shape — the pivot itself, including keeping negative-net rows (refunds and
 * credits are real) while dropping all-zero trades, lives in trade-cost-pivot.
 */
const buildAggregatePivot = (rows: ExpenseTradeCostAggregate[]) =>
  pivotTradeCostContributions(
    rows.map((row) => ({
      trade: row.trade,
      costType: row.costType,
      value: row.net,
    })),
  );

/** Stacked horizontal bars — trade × cost type, positive-net trades only
 * (stacked bars can't render a negative segment; the matrix below keeps them). */
export function TradeBarsAggregate({
  tradeCostMatrix,
}: {
  tradeCostMatrix: ExpenseTradeCostAggregate[];
}) {
  const tokens = useChartTokens();
  const { rows, hiddenCount } = useMemo(() => {
    const { rows } = buildAggregatePivot(tradeCostMatrix);
    const positive = rows
      .filter((row) => row.total > 0)
      .map((row) => ({
        trade: row.trade ?? UNASSIGNED_TRADE_KEY,
        ...row.cells,
        total: row.total,
      }))
      .reverse();
    return {
      rows: positive,
      hiddenCount: rows.filter((row) => row.total <= 0).length,
    };
  }, [tradeCostMatrix]);

  const tradeLabelForKey = (value: string) => {
    if (value === UNASSIGNED_TRADE_KEY) return "Unassigned trade";
    const trade = tradeForKey(value);
    return trade ? TRADE_LABELS[trade] : value;
  };

  const option = useMemo((): EChartsCoreOption => {
    const axis = orchardAxisStyle(tokens);
    return {
      ...orchardBaseOption(tokens),
      grid: { top: 10, right: 32, bottom: 32, left: 190 },
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "axis",
        axisPointer: { type: "shadow" },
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
                value?: number;
                color?: string;
              };
              const val = Number(item.value ?? 0);
              if (!val) return "";
              return `<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">${tooltipSwatchHtml(String(item.color ?? tokens.palette[0]))}<span>${escapeTooltipHtml(String(item.seriesName ?? ""))}</span><strong style="margin-left:auto;padding-left:10px;font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(val))}</strong></div>`;
            })
            .filter(Boolean);
          return header + lines.join("");
        },
      },
      xAxis: {
        type: "value",
        ...axis,
        splitNumber: 5,
        axisLabel: {
          ...axis.axisLabel,
          formatter: (val: number) => formatCurrencyAxisTick(val),
        },
      },
      yAxis: {
        type: "category",
        data: rows.map((row) => tradeLabelForKey(row.trade)),
        ...axis,
        splitLine: { show: false },
        axisLabel: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 11,
          width: 176,
          overflow: "truncate",
        },
      },
      series: COST_KEYS.map((key) => {
        const costType = costTypeForKey(key);
        const resolved = tokens.resolveColor(
          costType ? getCostTypeColor(costType) : "var(--slate)",
        );
        return {
          name: capitalize(key),
          type: "bar",
          stack: "trade-cost",
          barMaxWidth: 22,
          itemStyle: {
            color: resolved,
            borderColor: tokens.card,
            borderWidth: 1,
          },
          data: rows.map((row) => Number(row[key] ?? 0)),
        };
      }),
    };
  }, [tokens, rows]);

  if (rows.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={PurchasesIcon}
        message="No expense data."
      />
    );
  }

  const breakdown = (row: (typeof rows)[number]) =>
    COST_KEYS.flatMap((key) => {
      const value = Number(row[key] ?? 0);
      return value > 0
        ? [`${capitalize(key)} ${formatCurrency(value, 0)}`]
        : [];
    }).join(" · ");

  const chartHeight = Math.max(300, rows.length * 32 + 56);

  return (
    <ChartCard
      rows={[...rows].reverse().map((row) => ({
        key: row.trade,
        label: tradeLabelForKey(row.trade),
        value: row.total,
        detail: breakdown(row),
      }))}
      rowsLabel="Net spend by trade"
      totalLabel={hiddenCount > 0 ? "Total of positive trades" : "Total"}
      legend={
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
          {COST_KEYS.map((key) => (
            <span key={key} className="inline-flex items-center gap-1.5">
              <ChartSwatch color={getCostTypeColor(key)} />
              {capitalize(key)}
            </span>
          ))}
        </p>
      }
    >
      <div style={{ height: chartHeight }}>
        <EChart option={option} ariaLabel="Net spend by trade and cost type" />
      </div>
      {hiddenCount > 0 && (
        <p className="text-xs text-muted-foreground">
          {countLabel(hiddenCount, "trade")} with net ≤ $0 hidden
          (refunds/credits).
        </p>
      )}
    </ChartCard>
  );
}

export type AggregateMatrixCell = {
  trade: Trade | null;
  costType: CostType | null;
};

/** Trade × Cost Type heat-scale table, from the same aggregate pivot — the
 * analytics-view replacement for `TradeCostMatrix` (per-cell hover previews
 * are dropped since aggregates carry no per-expense rows; the click-to-filter
 * affordance is kept). */
export function TradeCostMatrixAggregate({
  tradeCostMatrix,
  onCellClick,
  activeCell,
}: {
  tradeCostMatrix: ExpenseTradeCostAggregate[];
  onCellClick?: (trade: Trade, costType: CostType | null) => void;
  activeCell?: AggregateMatrixCell | null;
}) {
  const { rows, columnTotals, grandTotal, maxCell } = useMemo(
    () => buildAggregatePivot(tradeCostMatrix),
    [tradeCostMatrix],
  );

  const isActive = (trade: Trade | null, costType: CostType | null) =>
    activeCell?.trade === trade && activeCell.costType === costType;

  if (rows.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={PurchasesIcon}
        message="No expense data."
      />
    );
  }

  const interactiveCell =
    "block w-full text-right hover:ring-1 hover:ring-primary/40 hover:ring-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
  const activeCellRing = "ring-2 ring-primary ring-inset";

  return (
    <CrossTabTable
      cornerLabel="Trade"
      columns={COLUMNS}
      rows={rows.map((row) => ({
        key: row.trade ?? UNASSIGNED_TRADE_KEY,
        data: row,
      }))}
      pinned={PINNED}
      bareCells={Boolean(onCellClick)}
      footer={[
        {
          key: "total",
          label: "Total",
          cellClassName: "font-semibold text-primary",
          cell: (key) => {
            const costType = costTypeForKey(key);
            return formatCurrency(costType ? columnTotals[costType] : 0, 2, {
              fixedCents: true,
            });
          },
          pinnedCell: () => formatCurrency(grandTotal, 2, { fixedCents: true }),
        },
      ]}
      renderColumnHeader={({ key }) => capitalize(key)}
      renderRowHeader={({ data: row }) => tradeLabel(row.trade)}
      cellTitle={({ data: row }, { key }) => {
        const costType = costTypeForKey(key);
        const value = costType ? row.cells[costType] : 0;
        return value !== 0 ? formatCurrency(value, 2) : undefined;
      }}
      cellClassName={({ data: row }, { key }) => {
        const costType = costTypeForKey(key);
        const value = costType ? row.cells[costType] : 0;
        return value === 0
          ? emptyCell
          : HEAT_CLASSES[heatBucket(value, maxCell)];
      }}
      renderCell={({ data: row }, { key }) => {
        const trade = row.trade;
        const costType = costTypeForKey(key);
        const value = costType ? row.cells[costType] : 0;
        const label =
          value !== 0
            ? formatCurrency(value, 2, { fixedCents: true })
            : EMPTY_MARK;
        if (!onCellClick || trade === null) return label;
        const heat =
          value === 0 ? emptyCell : HEAT_CLASSES[heatBucket(value, maxCell)];
        return (
          <button
            type="button"
            onClick={() => {
              onCellClick(trade, costType ?? null);
            }}
            title={value !== 0 ? formatCurrency(value, 2) : undefined}
            className={cn(
              cellMono,
              heat,
              interactiveCell,
              isActive(trade, costType ?? null) && activeCellRing,
            )}
          >
            {label}
          </button>
        );
      }}
      renderPinnedCell={({ data: row }) => {
        const trade = row.trade;
        return onCellClick && trade !== null ? (
          <button
            type="button"
            onClick={() => onCellClick(trade, null)}
            className={cn(
              cellMono,
              totalCell,
              interactiveCell,
              isActive(trade, null) && activeCellRing,
            )}
          >
            {formatCurrency(row.total)}
          </button>
        ) : (
          formatCurrency(row.total)
        );
      }}
    />
  );
}
