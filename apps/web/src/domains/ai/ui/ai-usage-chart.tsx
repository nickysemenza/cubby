import type { AiUsageSummaryRow } from "@cubby/schemas/ai";
import { AI_USAGE_TRANSPORT_LABELS as transportLabels } from "@cubby/schemas/telemetry";
import { recordKeys } from "@cubby/schemas/values/record";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo } from "react";

import {
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
  zeroLine,
  splitPartialLineSeries,
  categoryAxis,
  valueAxis,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import {
  formatAiCost,
  formatAiCostSubtotal,
  formatCount,
  formatPercent,
} from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartInlineLegendItem,
  type ChartRowsDatum,
  ChartSwatch,
} from "~/ui/data-ink/chart-card";
import { LiveReadout } from "~/ui/data-ink/live-readout";
import { PeriodChart, type PeriodChartPanel } from "~/ui/data-ink/period-chart";
import {
  SeriesCursorProvider,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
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
const STACKED_CHART_HEIGHT = 320;
const LEGEND_HEIGHT = 20;
const LEGEND_GAP = 12;
const MAX_SERIES = 4;
const SERIES_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

const STANDARD_PARTS = [
  { key: "Charged", color: "var(--chart-1)" },
  { key: "Plan covered", color: "var(--chart-2)" },
  { key: "Subscriber credits", color: "var(--chart-3)" },
  { key: "Cache", color: "var(--chart-4)" },
  { key: "Discount", color: "var(--chart-5)" },
  { key: "Unallocated standard cost", color: "var(--chart-neutral)" },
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
      const allocated =
        row.chargedCost + plan + subscriberCredit + cache + discount;
      const remainder = row.standardCost - allocated;
      // Summary rows may include calls priced on only one side or charges
      // above standard. Use the known standard total when the split cannot reconcile.
      if (row.standardUnpricedCount > 0 || remainder < -1e-9) {
        add(row.day, "Unallocated standard cost", row.standardCost);
        continue;
      }
      if (remainder > 1e-9)
        add(row.day, "Unallocated standard cost", remainder);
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

type UsageDay = {
  cost: number;
  missing: number;
  calls: number;
  eligibleCalls: number;
  cacheRead: number;
  input: number;
};

function usageWindow(
  rows: readonly AiUsageSummaryRow[],
  measure: UsageChartMeasure,
) {
  const result = new Map<string, UsageDay>();
  for (const row of rows) {
    const current = result.get(row.day) ?? {
      cost: 0,
      missing: 0,
      calls: 0,
      eligibleCalls: 0,
      cacheRead: 0,
      input: 0,
    };
    current.cost += measure === "charged" ? row.chargedCost : row.standardCost;
    current.missing +=
      measure === "charged"
        ? row.chargedUnpricedCount
        : row.standardUnpricedCount;
    current.calls += row.count;
    current.eligibleCalls += row.count - row.failedWithoutUsageCount;
    current.cacheRead += row.cacheReadTokens;
    current.input +=
      row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    result.set(row.day, current);
  }
  return result;
}

function UsageReadout({
  periods,
  byDay,
  total,
  today,
  measure,
}: {
  periods: string[];
  byDay: Map<string, UsageDay>;
  total: Pick<UsageDay, "cost" | "missing" | "calls" | "eligibleCalls">;
  today: string;
  measure: UsageChartMeasure;
}) {
  const { cursor, clear } = useSeriesCursor((day) => periods.includes(day));
  const day = cursor?.period;
  const active = day ? byDay.get(day) : undefined;
  const prior = day ? byDay.get(shiftPlainDate(day, -1)) : undefined;
  const value = day
    ? (active ?? { cost: 0, missing: 0, eligibleCalls: 0 })
    : total;
  const delta =
    active &&
    prior &&
    prior.cost > 0 &&
    active.missing === 0 &&
    prior.missing === 0
      ? (active.cost - prior.cost) / prior.cost
      : null;
  const context = day
    ? [
        day === today ? "partial" : null,
        active && active.input > 0
          ? `${formatPercent(active.cacheRead / active.input)} cache read share`
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || undefined
    : total.calls > 0
      ? `${formatCount(total.calls)} ${total.calls === 1 ? "call" : "calls"}`
      : undefined;
  return (
    <LiveReadout
      title={measure === "charged" ? "Charged AI cost" : "Standard AI cost"}
      size="hero"
      state={cursor ? (cursor.locked ? "locked" : "scrub") : "idle"}
      status={
        day
          ? `${cursor.locked ? "Locked" : "Scrub"} · ${formatCalendarDay(day, "dateShort")}`
          : "Window total"
      }
      onUnlock={clear}
      value={formatAiCostSubtotal(
        value.cost,
        value.missing,
        value.eligibleCalls,
      )}
      delta={
        delta === null
          ? undefined
          : `${delta > 0 ? "+" : ""}${formatPercent(delta)} vs prior day`
      }
      context={context}
    />
  );
}

function UsageLegend({
  periods,
  data,
  keys,
  colors,
  hasCache,
  selectable,
  dimension,
  selection,
  label,
  dimmed,
  onSelectKey,
}: {
  periods: string[];
  data: readonly DayDatum[];
  keys: readonly string[];
  colors: Record<string, string>;
  hasCache: boolean;
  selectable: boolean;
  dimension: UsageChartDimension;
  selection: UsageChartSelection | null;
  label: (key: string) => string;
  dimmed: (key: string) => boolean;
  onSelectKey: (key: string) => void;
}) {
  const { cursor } = useSeriesCursor((day) => periods.includes(day));
  const activeDatum = cursor
    ? data.find((datum) => datum.day === cursor.period)
    : undefined;
  const totalsByKey = useMemo(() => {
    const totals = new Map<string, number>();
    for (const key of keys) {
      if (activeDatum) {
        totals.set(key, Number(activeDatum[key] ?? 0));
      } else {
        let sum = 0;
        for (const datum of data) sum += Number(datum[key] ?? 0);
        totals.set(key, sum);
      }
    }
    return totals;
  }, [activeDatum, data, keys]);

  if (!selectable) {
    const items: ChartInlineLegendItem[] = keys.map((key) => {
      const amount = totalsByKey.get(key) ?? 0;
      return {
        key,
        label: label(key),
        value: amount > 0 ? formatAiCost(amount) : undefined,
        color: colors[key] ?? "var(--chart-neutral)",
      };
    });
    return (
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 text-xs"
        style={{ minHeight: LEGEND_HEIGHT }}
      >
        {hasCache ? (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <ChartSwatch color="var(--chart-6)" mark="line" />
            Cache read share
          </span>
        ) : null}
        <ChartInlineLegend items={items} className="pt-0" />
      </div>
    );
  }

  return (
    <ul
      data-slot="chart-inline-legend"
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-1 text-xs"
      style={{ minHeight: LEGEND_HEIGHT }}
    >
      {hasCache ? (
        <li className="inline-flex items-center gap-1.5 text-muted-foreground">
          <ChartSwatch color="var(--chart-6)" mark="line" />
          Cache read share
        </li>
      ) : null}
      {keys.map((key) => {
        const amount = totalsByKey.get(key) ?? 0;
        const isDimmed = dimmed(key);
        const swatch = (
          <ChartSwatch
            color={colors[key] ?? "var(--chart-neutral)"}
            className={isDimmed ? "opacity-40" : undefined}
          />
        );
        const valueNode =
          amount > 0 ? (
            <span className="font-mono font-normal text-foreground-strong tabular-nums">
              {formatAiCost(amount)}
            </span>
          ) : null;
        return (
          <li key={key}>
            {key !== OTHER ? (
              <button
                type="button"
                aria-pressed={
                  selection?.dimension === dimension && selection.value === key
                }
                onClick={() => onSelectKey(key)}
                className="inline-flex items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {swatch}
                <span>{label(key)}</span>
                {valueNode}
              </button>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                {swatch}
                <span>{label(key)}</span>
                {valueNode}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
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
  const today = householdLocalDate();
  const periods = useMemo(() => data.map((datum) => datum.day), [data]);
  const byDay = useMemo(() => usageWindow(rows, measure), [rows, measure]);
  const cacheShares = useMemo(
    () =>
      periods.map((day) => {
        const row = byDay.get(day);
        return row && row.input > 0 ? (100 * row.cacheRead) / row.input : null;
      }),
    [periods, byDay],
  );
  const hasCache = cacheShares.some((share) => share !== null);
  const partialIndex = periods.indexOf(today);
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

  const barSeries = useMemo(
    () =>
      keys.map((key, seriesIndex) => {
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
            borderWidth: 1.5,
            borderRadius: [4, 4, 4, 4],
          },
          markLine: seriesIndex === 0 ? zeroLine(tokens) : undefined,
          data: data.map((datum, index) => {
            const value = Number(datum[key] ?? 0);
            return index === partialIndex
              ? {
                  value,
                  itemStyle: {
                    opacity: dimmed(key) ? 0.2 : 0.5,
                    borderColor: tokens.resolveColor(cssColor),
                    borderWidth: 1,
                    borderType: "dashed",
                    borderRadius: [4, 4, 4, 4],
                  },
                }
              : value;
          }),
        };
      }),
    [colors, data, dimmed, keys, label, partialIndex, tokens],
  );

  const singleOption = useMemo((): EChartsCoreOption => {
    const stride = Math.max(1, Math.ceil(data.length / 7));

    return {
      ...orchardBaseOption(tokens),
      grid: { top: 10, right: 16, bottom: 32, left: 64 },
      xAxis: categoryAxis(
        tokens,
        data.map((datum) => datum.day),
        {
          interval: (index: number) =>
            index % stride === 0 || index === data.length - 1,
          formatter: (value: string) => formatCalendarDay(value, "dateShort"),
        },
      ),
      yAxis: valueAxis(tokens, formatAiCost, { splitNumber: 5 }),
      series: barSeries,
    };
  }, [tokens, data, barSeries]);

  const panels = useMemo<PeriodChartPanel[] | undefined>(() => {
    if (!hasCache) return undefined;
    const axis = orchardAxisStyle(tokens);
    return [
      {
        id: "cost",
        label: measure === "charged" ? "Charged cost ($)" : "Standard cost ($)",
        height: 1.5,
        yAxis: {
          splitNumber: 3,
          axisLabel: {
            ...axis.axisLabel,
            formatter: (value: number) => formatAiCost(value),
          },
        },
        series: barSeries,
      },
      {
        id: "cache",
        label: "Cache read share (%)",
        height: 1,
        yAxis: {
          min: 0,
          max: 100,
          splitNumber: 2,
          axisLabel: { ...axis.axisLabel, formatter: "{value}%" },
        },
        series: splitPartialLineSeries(cacheShares, partialIndex, {
          id: "cache-read-share",
          name: "Cache read share",
          type: "line",
          showSymbol: false,
          lineStyle: { color: tokens.palette[5], width: 1.5 },
        }),
      },
    ];
  }, [barSeries, cacheShares, hasCache, measure, partialIndex, tokens]);

  const tableRows = useMemo<ChartRowsDatum[]>(
    () =>
      periods.map((day, index) => {
        const row = byDay.get(day);
        const share = cacheShares[index];
        const detail = [
          row && row.calls > 0
            ? `${formatCount(row.calls)} ${row.calls === 1 ? "call" : "calls"}`
            : null,
          row && row.missing > 0
            ? `${formatCount(row.missing)} unpriced`
            : null,
          share != null ? `${formatPercent(share / 100)} cache read` : null,
          index === partialIndex ? "partial" : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          key: day,
          label: formatCalendarDay(day, "dateShort"),
          value:
            row && (row.missing === 0 || row.missing < row.eligibleCalls)
              ? row.cost
              : null,
          formatValue: (v) => (v == null ? "—" : formatAiCost(v)),
          color: "var(--chart-1)",
          detail: detail || undefined,
        };
      }),
    [byDay, cacheShares, partialIndex, periods],
  );

  const total = useMemo(
    () =>
      [...byDay.values()].reduce(
        (sum, row) => ({
          cost: sum.cost + row.cost,
          missing: sum.missing + row.missing,
          calls: sum.calls + row.calls,
          eligibleCalls: sum.eligibleCalls + row.eligibleCalls,
        }),
        { cost: 0, missing: 0, calls: 0, eligibleCalls: 0 },
      ),
    [byDay],
  );

  const controls = (
    <Row align="center" gap="sm" wrap>
      <Picker
        mode="segmented"
        compact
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
          <span className="text-xs text-muted-foreground">Group by</span>
          <Picker
            mode="segmented"
            compact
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
  );

  const empty = keys.length === 0 && !hasCache;

  return (
    <SeriesCursorProvider periods={periods}>
      <ChartCard
        readout={
          <UsageReadout
            periods={periods}
            byDay={byDay}
            total={total}
            today={today}
            measure={measure}
          />
        }
        controls={controls}
        rows={tableRows}
        rowsLabel={`Daily ${measure} AI cost`}
        formatValue={(v) => formatAiCost(v)}
        total={total.cost}
        totalLabel="Known subtotal"
        hideRowsToggle={empty}
        legend={
          empty ? undefined : (
            <UsageLegend
              periods={periods}
              data={data}
              keys={keys}
              colors={colors}
              hasCache={hasCache}
              selectable={selectable}
              dimension={dimension}
              selection={selection}
              label={label}
              dimmed={dimmed}
              onSelectKey={select}
            />
          )
        }
        footer={
          empty ? undefined : (
            <p className="text-2xs text-muted-foreground">
              Household local days · USD. Today is partial (dashed outline).
              Unpriced calls are excluded from dollar totals and counted
              separately.
            </p>
          )
        }
      >
        {empty ? (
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
          <div style={{ height: panels ? STACKED_CHART_HEIGHT : CHART_HEIGHT }}>
            <PeriodChart
              option={panels ? undefined : singleOption}
              panels={panels}
              panelLeft={64}
              panelRight={16}
              formatAxisLabel={(value) => formatCalendarDay(value, "dateShort")}
              periods={periods}
              formatPeriod={(day) => formatCalendarDay(day, "dateShort")}
              describe={(index, day) => {
                const row = byDay.get(day);
                const share = cacheShares[index];
                return [
                  row
                    ? formatAiCostSubtotal(
                        row.cost,
                        row.missing,
                        row.eligibleCalls,
                      )
                    : formatAiCost(0),
                  share == null
                    ? null
                    : `${formatPercent(share / 100)} cache read share`,
                  index === partialIndex ? "partial" : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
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
        )}
      </ChartCard>
    </SeriesCursorProvider>
  );
}
