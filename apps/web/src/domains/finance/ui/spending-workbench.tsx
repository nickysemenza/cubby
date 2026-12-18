import type { SpendingCategoryShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotBucket,
  PlotCompareMode,
  PlotGranularity,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSparklinesOutput,
} from "@cubby/schemas/plot";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { MoneyFlowSankey } from "~/domains/expense/ui/charts/money-flow-sankey";
import { FinanceAnomalies } from "~/domains/finance/ui/finance-anomalies";
import { householdPulseQueryOptions } from "~/domains/home/ui/household-pulse";
import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
  type PlotInspectTarget,
} from "~/domains/plot/ui/plot-canvas";
import {
  PlotEvidenceInspector,
  usePlotEvidence,
  type PlotEvidenceSelection,
} from "~/domains/plot/ui/plot-evidence-inspector";
import {
  ALL_TIME_SEARCH_VALUE,
  buildExploreSearch,
  formatHumanDateRange,
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import {
  formatSeriesSampleCount,
  hasCurrentGapData,
  splitRollupSeries,
} from "~/domains/plot/ui/plot-layout";
import {
  PlotSeriesRoleBadge,
  seriesDisplayLabel,
} from "~/domains/plot/ui/plot-legend";
import {
  useAnalyticsWindow,
  type AnalyticsWindow,
} from "~/domains/plot/ui/use-analytics-window";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { resolvePlotSeriesStyle, useChartTokens } from "~/lib/chart-theme";
import { shiftPlainDate } from "~/lib/household-date";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { ActivityCalendarCard } from "~/ui/data-ink/activity-calendar-card";
import {
  ChartCard,
  ChartRows,
  ChartSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import {
  SeriesCursorProvider,
  cursorIndex,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { SlopeChart } from "~/ui/data-ink/slope-chart";
import { EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { NumberIcon } from "~/ui/icons/number.gen";
import { ReceiptIcon } from "~/ui/icons/receipt.gen";
import { RefundIcon } from "~/ui/icons/refund.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  summarizeDailyExtremes,
  summarizeSpendingTakeaway,
} from "./spending-insights";
import type { SpendingSearch } from "./spending-search";
import { SparkRange, SparkTrend, useSparklines } from "./spending-sparks";

/** The category breakdown request; its rollup carries the window totals. */
const CATEGORY_REQUEST = "cat";

function SpendingControlBar({
  search,
  onSearchChange,
  analyticsWindow,
  granularity,
  compare,
  parentCode,
  onClearParent,
}: {
  search: SpendingSearch;
  onSearchChange: (next: SpendingSearch) => void;
  analyticsWindow: AnalyticsWindow;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  parentCode: SpendingCategoryShortcode | undefined;
  onClearParent: () => void;
}) {
  const { storedFrom, dateTo, isAllTime } = analyticsWindow;
  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        preset: parentCode ? undefined : "finance-spending-by-category",
        from: storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        compare,
        layout: parentCode ? "breakdown" : undefined,
        series: parentCode
          ? [
              {
                metric: "expense.spending_net",
                groupBy: "spendingCategory",
                topN: 7,
                filters: { spendingCategoryParent: parentCode },
              },
            ]
          : undefined,
      }),
    [compare, dateTo, granularity, isAllTime, parentCode, storedFrom],
  );

  return (
    <Stack gap="xs">
      <AnalyticsToolbar exploreSearch={exploreSearch}>
        <AnalyticsRangeControls
          analyticsWindow={analyticsWindow}
          label="Spending date range"
          showDates
        />

        <Picker
          mode="segmented"
          compact
          label="Bucket granularity"
          value={granularity}
          onValueChange={(val) =>
            val &&
            onSearchChange({ ...search, granularity: val as PlotGranularity })
          }
          options={[
            { value: "month", label: "Month" },
            { value: "week", label: "Week" },
            { value: "day", label: "Day" },
          ]}
        />

        <div className="w-[168px] sm:w-[148px]">
          <Picker
            mode="choose"
            options={[
              { value: "none", label: "No compare" },
              {
                value: "previous_period",
                label: "vs Prior period",
                disabledReason: isAllTime
                  ? "All time has no prior period"
                  : undefined,
              },
              {
                value: "prior_year",
                label: "vs Prior year",
                disabledReason: isAllTime
                  ? "All time has no prior period"
                  : undefined,
              },
            ]}
            value={compare}
            onValueChange={(val) =>
              val &&
              onSearchChange({
                ...search,
                compare: val as PlotCompareMode,
              })
            }
            label="Compare spending against"
          />
        </div>
      </AnalyticsToolbar>

      {parentCode ? (
        <Row gap="xs" align="center" className="text-xs">
          <button
            type="button"
            onClick={onClearParent}
            className="font-medium text-muted-foreground hover:text-foreground-strong"
          >
            All categories
          </button>
          <span className="text-muted-foreground">/</span>
          <Badge variant="secondary" radius="full">
            {search.parentLabel ?? "Subcategories"}
          </Badge>
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto rounded-full px-2.5 text-xs"
            onClick={onClearParent}
          >
            ← Back to all categories
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

/** The 4-cell Spending strip, read from the category request's rollup. */
function buildSpendingKpis({
  totalSeries,
  buckets,
  compare,
  onReviewUnpriced,
  onInspectGross,
  onInspectCredits,
}: {
  totalSeries: PlotSeriesOut | null;
  buckets: readonly PlotBucket[];
  compare: PlotCompareMode;
  onReviewUnpriced: () => void;
  onInspectGross: () => void;
  onInspectCredits: () => void;
}): KeyNumber[] {
  const netCents = totalSeries?.total ?? null;
  const grossCents = totalSeries?.meta?.grossCents ?? null;
  const creditsCents = totalSeries?.meta?.creditsCents ?? null;
  const unpricedCount = totalSeries?.meta?.unpricedCount ?? 0;
  const expenseCount = totalSeries?.count ?? 0;
  const hasCredits = creditsCents !== null && creditsCents > 0;
  const hasGross = grossCents !== null && grossCents > 0;
  const refundRate = hasCredits && hasGross ? creditsCents / grossCents : null;
  const netDelta = formatPlotDelta(
    netCents,
    totalSeries?.compareTotal ?? null,
    "currency_cents",
  );
  return [
    {
      id: "net",
      label: "Net spend",
      icon: MoneyIcon,
      value: formatPlotValue(netCents, "currency_cents"),
      money: true,
      spark:
        totalSeries && buckets.length > 1 ? (
          <EChartSparkLine
            values={totalSeries.values}
            periods={buckets.map((b) => b.key)}
            partialLast={buckets.at(-1)?.isPartial}
            polarity="expense"
            width={64}
            height={20}
            label="Net spend by period"
            describe={(i) =>
              (buckets[i]?.label ?? "") +
              ", " +
              formatPlotValue(totalSeries.values[i], "currency_cents") +
              (buckets[i]?.isPartial ? " · partial" : "")
            }
            formatValue={(v) => formatPlotValue(v, "currency_cents")}
          />
        ) : undefined,
      context: netDelta ? (
        <span className="font-mono tabular-nums">
          <span
            className={cn(
              netDelta.direction === "up" && "font-medium text-destructive",
              netDelta.direction === "down" && "font-medium text-positive",
            )}
          >
            {netDelta.text}
            {netDelta.pctText ? ` (${netDelta.pctText})` : ""}
          </span>{" "}
          vs {compare === "prior_year" ? "prior yr" : "prior"}
        </span>
      ) : totalSeries ? (
        `Settled net across ${formatSeriesSampleCount(totalSeries, expenseCount)}`
      ) : (
        "Settled net"
      ),
    },
    {
      id: "gross",
      label: "Gross spend",
      icon: ReceiptIcon,
      value: formatPlotValue(grossCents, "currency_cents"),
      money: true,
      context: hasGross ? (
        <button
          type="button"
          onClick={onInspectGross}
          className="text-left text-link hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          Positive charges · Open ›
        </button>
      ) : (
        "Positive charges before credits"
      ),
    },
    {
      id: "credits",
      label: "Credits & refunds",
      icon: RefundIcon,
      value: hasCredits
        ? `−${formatPlotValue(creditsCents, "currency_cents")}`
        : formatPlotValue(creditsCents ?? 0, "currency_cents"),
      money: true,
      tone: hasCredits ? "positive" : undefined,
      context: hasCredits ? (
        <button
          type="button"
          onClick={onInspectCredits}
          className="text-left text-link hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {refundRate !== null
            ? `${formatPercent(refundRate, { maximumFractionDigits: 1 })} of gross · Credits ›`
            : "Credit contributions ›"}
        </button>
      ) : (
        "Returns, rebates, adjustments"
      ),
    },
    {
      id: "expenses",
      label: "Expenses",
      icon: NumberIcon,
      value: formatCount(expenseCount),
      tone: unpricedCount > 0 ? "warning" : undefined,
      context:
        unpricedCount > 0 ? (
          <button
            type="button"
            onClick={onReviewUnpriced}
            className="text-left font-medium text-destructive hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {formatCount(unpricedCount)} unpriced · Review ›
          </button>
        ) : (
          "All lines priced"
        ),
    },
  ];
}

/** Top summary header: takeaway, period/freshness metadata, and How calculated. */
function SpendingSummaryHeader({
  isLoading,
  takeaway,
  dateFrom,
  dateTo,
  importedThrough,
  hasPartialBucket,
  unpricedCount,
}: {
  isLoading: boolean;
  takeaway: string;
  dateFrom: string;
  dateTo: string;
  importedThrough: string | null | undefined;
  hasPartialBucket: boolean;
  unpricedCount: number;
}) {
  return (
    <div className="space-y-1.5 border-b border-border pb-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground-strong">
          {isLoading ? "Loading spending summary…" : takeaway}
        </h2>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatHumanDateRange(dateFrom, dateTo)}
        </span>
      </div>
      <p className="my-0 text-xs text-muted-foreground">
        Expense posting date ·{" "}
        {importedThrough
          ? `Bank imports through ${importedThrough}`
          : "Import coverage unknown"}
        {hasPartialBucket ? " · latest period is partial" : ""}
        {unpricedCount > 0
          ? ` · ${formatCount(unpricedCount)} unpriced excluded`
          : ""}
      </p>
      <Disclosure summary="How calculated" className="text-xs">
        <dl className="grid gap-1.5 pt-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-4">
          <dt className="font-medium text-foreground">Formula</dt>
          <dd>
            Net spend = gross charges − credits &amp; refunds, summed in
            allocated integer cents. Tax, shipping, and fees follow the items
            they were charged on.
          </dd>
          <dt className="font-medium text-foreground">Allocated vs receipt</dt>
          <dd>
            Charts and breakdowns report allocated shares in cents; drilling
            into the expense ledger opens the full underlying receipt lines.
            Credit drills return negative credit contributions only.
          </dd>
          <dt className="font-medium text-foreground">
            Date basis &amp; freshness
          </dt>
          <dd>
            Grouped by settled expense posting date in household USD.{" "}
            {importedThrough
              ? `Latest recorded import horizon: ${importedThrough}.`
              : "Import completeness is unknown; missing days are not inferred as $0."}
          </dd>
          <dt className="font-medium text-foreground">Exclusions</dt>
          <dd>
            Future committed expenses are excluded. Unpriced expenses are
            excluded from dollar totals and linked above for review.
          </dd>
        </dl>
      </Disclosure>
    </div>
  );
}

export function SpendingWorkbench({
  search,
  onSearchChange,
}: {
  search: SpendingSearch;
  onSearchChange: (next: SpendingSearch) => void;
}) {
  const navigate = useNavigate();
  const [breakdownMode, setBreakdownMode] =
    useState<BreakdownDisplayMode>("amount");
  const evidence = usePlotEvidence();

  const analyticsWindow = useAnalyticsWindow({
    value: { from: search.from, to: search.to },
    onChange: (next) =>
      onSearchChange({
        ...search,
        from: next.from,
        to: next.to,
        compare: next.from === ALL_TIME_SEARCH_VALUE ? "none" : search.compare,
      }),
    defaultRange: "1y",
  });
  const { isAllTime, dateFrom, dateTo, today } = analyticsWindow;
  const granularity: PlotGranularity = search.granularity ?? "month";
  const compare: PlotCompareMode = isAllTime
    ? "none"
    : (search.compare ?? "previous_period");
  const activeTab = search.tab ?? "categories";
  const parentCode = search.parent as SpendingCategoryShortcode | undefined;
  const categoryFilters = parentCode
    ? { spendingCategoryParent: parentCode }
    : undefined;
  const scopeFilters = parentCode
    ? { spendingCategory: parentCode }
    : undefined;

  // One grouped request: its breakdown draws the chart, its `rollup` carries
  // net/gross/credits/unpriced totals and the prior-period baseline.
  const heroQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: CATEGORY_REQUEST,
          metric: "expense.spending_net",
          groupBy: "spendingCategory",
          topN: 7,
          filters: categoryFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  // Vendors tab: topN=12 powers both the ranked table and Top-7 over time.
  const vendorsQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: "ven",
          metric: "expense.spending_net",
          groupBy: "vendor",
          topN: 12,
          filters: scopeFilters,
        },
      ],
    }),
    enabled: activeTab === "vendors",
    placeholderData: (prev) => prev,
  });

  // Projects tab: topN=10 shows project spend drivers alongside unassigned spend.
  const projectsQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: "prj",
          metric: "expense.spending_net",
          groupBy: "project",
          topN: 10,
          filters: scopeFilters,
        },
      ],
    }),
    enabled: activeTab === "projects",
    placeholderData: (prev) => prev,
  });

  const ytdQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: `${today.slice(0, 4)}-01-01`,
      dateTo: today,
      granularity: "month",
      compare: "prior_year",
      series: [
        {
          seriesKey: "cum",
          metric: "expense.spending_cumulative",
          filters: scopeFilters,
        },
      ],
    }),
    enabled: activeTab === "ytd",
    placeholderData: (prev) => prev,
  });

  const costTypeQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: "ct",
          metric: "expense.spending_net",
          groupBy: "costType",
          topN: 6,
          filters: scopeFilters,
        },
      ],
    }),
    enabled: activeTab === "distribution",
    placeholderData: (prev) => prev,
  });

  const importedThrough = useQuery({
    ...householdPulseQueryOptions(),
    select: (pulse) => pulse.data?.vitals.moneyImportedThroughDate ?? null,
  }).data;

  // Daily net spend over the window (its last year at most), for the
  // calendar heatmap: one ungrouped request, no per-day reads.
  const dailyFrom =
    isAllTime || dateFrom < shiftPlainDate(dateTo, -364)
      ? shiftPlainDate(dateTo, -364)
      : dateFrom;
  const dailyQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom: dailyFrom,
      dateTo,
      granularity: "day",
      compare: "none",
      series: [
        {
          seriesKey: "day",
          metric: "expense.spending_net",
          filters: scopeFilters,
        },
      ],
    }),
    enabled: activeTab === "categories",
    placeholderData: (prev) => prev,
  });

  const { categorySeries, totalSeries } = useMemo(() => {
    const { plotted, rollups } = splitRollupSeries(
      heroQuery.data?.series ?? [],
    );
    return {
      categorySeries: plotted,
      totalSeries:
        rollups.find((s) => s.requestId === CATEGORY_REQUEST) ??
        rollups[0] ??
        null,
    };
  }, [heroQuery.data]);

  const displayedDateFrom = heroQuery.data?.dateFrom ?? dateFrom;
  const displayedDateTo = heroQuery.data?.dateTo ?? dateTo;
  const categorySparks = useSparklines({
    metric: "expense.spending_net",
    dimension: "spendingCategory",
    ids: categorySeries.map((s) =>
      s.role === "named" ? s.breakdownKey : null,
    ),
    dateFrom: displayedDateFrom,
    dateTo: displayedDateTo,
    granularity,
    filters: categoryFilters,
    enabled: activeTab === "categories",
  });
  const heroPeriods = useMemo(
    () => (heroQuery.data?.buckets ?? []).map((b) => b.key),
    [heroQuery.data],
  );
  const positiveDenominator = useMemo(
    () =>
      totalSeries?.meta?.positiveShareDenominatorCents ??
      categorySeries.reduce((sum, s) => sum + Math.max(0, s.total ?? 0), 0),
    [categorySeries, totalSeries],
  );

  /** Expense ledger deep link for Sankey nodes and the unpriced review. */
  const openLedger = (filter: Record<string, string>) => {
    const scoped =
      parentCode && !filter.spendingCategory
        ? {
            ...filter,
            spendingCategory: parentCode,
            includeSubSpendingCategories: "true",
          }
        : filter;
    void navigate({
      to: "/finance/expenses",
      search: {
        dateFrom: displayedDateFrom,
        dateTo: displayedDateTo,
        ...scoped,
        view: "table",
      },
    });
  };

  const inspectIn =
    (data: PlotQueryOutput | undefined) => (target: PlotInspectTarget) => {
      if (data) evidence.inspect(target, data);
    };
  const inspectHero = inspectIn(heroQuery.data);
  const inspectSeries = (s: PlotSeriesOut, data = heroQuery.data) =>
    inspectIn(data)({
      series: s,
      bucketIndex: null,
      bucket: null,
      value: s.total,
      buckets: data?.buckets ?? [],
    });

  const canDrillIntoSubcategories = (s: PlotSeriesOut): boolean =>
    !parentCode &&
    s.requestId === CATEGORY_REQUEST &&
    s.role === "named" &&
    s.breakdownKey !== null;

  const drillIntoCategory = (s: PlotSeriesOut) => {
    if (!canDrillIntoSubcategories(s) || !s.breakdownKey) return;
    evidence.close();
    onSearchChange({
      ...search,
      parent: s.breakdownKey,
      parentLabel: seriesDisplayLabel(s),
    });
  };

  const sankeyFilters: ExpenseFilters = useMemo(
    () => ({
      dateFrom: displayedDateFrom,
      dateTo: displayedDateTo,
      future: false,
      ...(parentCode
        ? { spendingCategoryId: parentCode, includeSubSpendingCategories: true }
        : {}),
    }),
    [displayedDateFrom, displayedDateTo, parentCode],
  );

  const kpiItems = buildSpendingKpis({
    totalSeries,
    buckets: heroQuery.data?.buckets ?? [],
    compare,
    onReviewUnpriced: () => openLedger({ cost: "none", future: "false" }),
    onInspectGross: () => openLedger({ costSign: "positive", future: "false" }),
    onInspectCredits: () =>
      openLedger({ costSign: "negative", future: "false" }),
  });

  const compareLabel = heroQuery.data?.compareRange
    ? formatHumanDateRange(
        heroQuery.data.compareRange.dateFrom,
        heroQuery.data.compareRange.dateTo,
      )
    : null;
  const hasPartialBucket = Boolean(heroQuery.data?.buckets.at(-1)?.isPartial);
  const takeaway = useMemo(
    () =>
      summarizeSpendingTakeaway({
        totalSeries,
        categorySeries,
        positiveDenominator,
        compare,
        parentLabel: parentCode
          ? (search.parentLabel ?? "Category")
          : undefined,
      }),
    [
      categorySeries,
      compare,
      parentCode,
      positiveDenominator,
      search.parentLabel,
      totalSeries,
    ],
  );

  const evidenceActions = (selection: PlotEvidenceSelection) => (
    <Stack gap="xs">
      <p className="my-0 text-2xs text-muted-foreground">
        Chart totals use allocated cents; linked rows show full receipt lines
        when an expense splits across categories or projects.
      </p>
      {canDrillIntoSubcategories(selection.series) ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => drillIntoCategory(selection.series)}
        >
          Drill into subcategories
        </Button>
      ) : null}
    </Stack>
  );

  return (
    <PlotEvidenceInspector
      selection={evidence.selection}
      onClose={evidence.close}
      actions={evidenceActions}
    >
      <SeriesCursorProvider periods={heroPeriods}>
        <Stack gap="sm">
          <SpendingControlBar
            search={search}
            onSearchChange={onSearchChange}
            analyticsWindow={analyticsWindow}
            granularity={granularity}
            compare={compare}
            parentCode={parentCode}
            onClearParent={() => {
              evidence.close();
              onSearchChange({
                ...search,
                parent: undefined,
                parentLabel: undefined,
              });
            }}
          />

          <SpendingSummaryHeader
            isLoading={heroQuery.isLoading && !heroQuery.data}
            takeaway={takeaway}
            dateFrom={displayedDateFrom}
            dateTo={displayedDateTo}
            importedThrough={importedThrough}
            hasPartialBucket={hasPartialBucket}
            unpricedCount={totalSeries?.meta?.unpricedCount ?? 0}
          />

          <KeyNumbers
            layout="strip"
            label="Spending summary"
            loadingCount={
              heroQuery.isLoading && !heroQuery.data ? 4 : undefined
            }
            items={kpiItems}
          />

          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              evidence.close();
              onSearchChange({
                ...search,
                tab: value as SpendingSearch["tab"],
              });
            }}
          >
            <div className="max-w-full overflow-x-auto pb-0.5">
              <TabsList
                variant="pill"
                aria-label="Spending views"
                className="w-fit justify-start [&>[data-slot=tabs-trigger]]:flex-none [&>[data-slot=tabs-trigger]]:shrink-0"
              >
                <TabsTrigger value="categories">
                  Categories over time
                </TabsTrigger>
                <TabsTrigger value="vendors">Vendors</TabsTrigger>
                <TabsTrigger value="projects">Projects</TabsTrigger>
                <TabsTrigger value="ytd">YTD pace</TabsTrigger>
                <TabsTrigger value="distribution">Distribution</TabsTrigger>
                <TabsTrigger value="flow">Money flow</TabsTrigger>
                <TabsTrigger value="anomalies">
                  Anomalies &amp; recurring
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="categories" className="mt-4">
              <Stack gap="md">
                {heroQuery.error ? (
                  <QueryErrorSheet
                    label="spending breakdown"
                    error={heroQuery.error}
                  />
                ) : heroQuery.isLoading && !heroQuery.data ? (
                  <Skeleton className="h-[380px] w-full rounded-sheet" />
                ) : heroQuery.data ? (
                  <PlotCanvas
                    data={heroQuery.data}
                    layout="breakdown"
                    title={
                      parentCode
                        ? `${search.parentLabel ?? "Category"} subcategories over time`
                        : "Spending by category over time"
                    }
                    subtitle={`Click any bar to inspect underlying expenses${
                      compareLabel ? ` · vs ${compareLabel}` : ""
                    }`}
                    height={300}
                    breakdownMode={breakdownMode}
                    onBreakdownModeChange={setBreakdownMode}
                    showNetLine
                    sideBreakdown
                    importHorizonDate={importedThrough}
                    deltaPolarity="up-bad"
                    onInspect={inspectHero}
                    csvFilename={`cubby-spending-categories-${dateFrom}-${dateTo}.csv`}
                  />
                ) : null}

                {categorySeries.length > 0 ? (
                  <SpendingCategoryTable
                    series={categorySeries}
                    buckets={heroQuery.data?.buckets ?? []}
                    sparks={categorySparks.data}
                    compare={compare}
                    positiveDenominator={positiveDenominator}
                    isSubcategoryView={Boolean(parentCode)}
                    canDrill={canDrillIntoSubcategories}
                    onDrill={drillIntoCategory}
                    onInspect={(s) => inspectSeries(s)}
                  />
                ) : null}

                {dailyQuery.data ? (
                  <DailySpendCalendar
                    data={dailyQuery.data}
                    onSelectDay={(date) =>
                      openLedger({
                        dateFrom: date,
                        dateTo: date,
                        future: "false",
                      })
                    }
                    onSelectCreditDay={(date) =>
                      openLedger({
                        dateFrom: date,
                        dateTo: date,
                        costSign: "negative",
                        future: "false",
                      })
                    }
                  />
                ) : null}
              </Stack>
            </TabsContent>

            <TabsContent value="vendors" className="mt-4">
              <SpendingVendorsTab
                error={vendorsQuery.error}
                isLoading={vendorsQuery.isLoading}
                data={vendorsQuery.data}
                csvFilename={`cubby-spending-vendors-${dateFrom}-${dateTo}.csv`}
                onInspect={inspectIn(vendorsQuery.data)}
                onInspectSeries={(s) => inspectSeries(s, vendorsQuery.data)}
              />
            </TabsContent>

            <TabsContent value="projects" className="mt-4">
              <SpendingProjectsTab
                error={projectsQuery.error}
                isLoading={projectsQuery.isLoading}
                data={projectsQuery.data}
                csvFilename={`cubby-spending-projects-${dateFrom}-${dateTo}.csv`}
                onInspect={inspectIn(projectsQuery.data)}
                onInspectSeries={(s) => inspectSeries(s, projectsQuery.data)}
              />
            </TabsContent>

            <TabsContent value="ytd" className="mt-4">
              {ytdQuery.error ? (
                <QueryErrorSheet label="YTD pace" error={ytdQuery.error} />
              ) : ytdQuery.isLoading && !ytdQuery.data ? (
                <Skeleton className="h-[360px] w-full rounded-sheet" />
              ) : ytdQuery.data ? (
                <PlotCanvas
                  data={ytdQuery.data}
                  layout="overlay"
                  deltaPolarity="up-bad"
                  title={`${today.slice(0, 4)} cumulative net spending vs prior year`}
                  subtitle="Running YTD pace overlaid against the prior calendar year"
                  height={360}
                  onInspect={inspectIn(ytdQuery.data)}
                  csvFilename={`cubby-spending-ytd-${today.slice(0, 4)}.csv`}
                />
              ) : null}
            </TabsContent>

            <TabsContent value="distribution" className="mt-4">
              <div className="grid gap-4 lg:grid-cols-2">
                {heroQuery.error ? (
                  <QueryErrorSheet
                    label="category distribution"
                    error={heroQuery.error}
                  />
                ) : heroQuery.data ? (
                  <PlotCanvas
                    data={heroQuery.data}
                    layout="donut"
                    title="Category share"
                    subtitle="Share of positive net spend · click a slice to inspect"
                    donutCenterLabel="Positive spend"
                    height={340}
                    onInspect={inspectHero}
                  />
                ) : (
                  <Skeleton className="h-[340px] w-full rounded-sheet" />
                )}
                {costTypeQuery.error ? (
                  <QueryErrorSheet
                    label="cost type distribution"
                    error={costTypeQuery.error}
                  />
                ) : costTypeQuery.data ? (
                  <PlotCanvas
                    data={costTypeQuery.data}
                    layout="donut"
                    title="Cost type share"
                    subtitle="Materials, tools, and services · click a slice to inspect"
                    donutCenterLabel="Positive spend"
                    height={340}
                    onInspect={inspectIn(costTypeQuery.data)}
                  />
                ) : (
                  <Skeleton className="h-[340px] w-full rounded-sheet" />
                )}
              </div>
              <CategoryMovers
                series={categorySeries}
                compare={compare}
                currentLabel={formatHumanDateRange(
                  displayedDateFrom,
                  displayedDateTo,
                )}
                priorLabel={compareLabel}
                onSelect={(s) => inspectSeries(s)}
              />
            </TabsContent>

            <TabsContent value="flow" className="mt-4">
              <MoneyFlowSankey
                filters={sankeyFilters}
                onOpenLedger={openLedger}
              />
            </TabsContent>

            <TabsContent value="anomalies" className="mt-4">
              <FinanceAnomalies />
            </TabsContent>
          </Tabs>
        </Stack>
      </SeriesCursorProvider>
    </PlotEvidenceInspector>
  );
}

/** Two-column Vendors tab: ranked Top-12 bars on the left + Top-7 over time on the right. */
function SpendingVendorsTab({
  error,
  isLoading,
  data,
  csvFilename,
  onInspect,
  onInspectSeries,
}: {
  error: unknown;
  isLoading: boolean;
  data: PlotQueryOutput | undefined;
  csvFilename: string;
  onInspect: (target: PlotInspectTarget) => void;
  onInspectSeries: (series: PlotSeriesOut) => void;
}) {
  const tokens = useChartTokens();
  const vendorView = useMemo(() => {
    if (!data) return null;
    const { plotted } = splitRollupSeries(data.series);
    const named = plotted.filter((s) => s.role === "named");
    const gaps = plotted.filter(
      (s) => s.role === "unresolved" && hasCurrentGapData(s),
    );
    const other = plotted.find((s) => s.role === "other") ?? null;

    const topSevenNamed = named.slice(0, 7);
    const extraNamed = named.slice(7);
    const remainingTotal =
      extraNamed.reduce((sum, s) => sum + (s.total ?? 0), 0) +
      (other?.total ?? 0);
    const otherCountMatch = other?.label.match(/\((\d+)\)/);
    const otherCount = otherCountMatch ? Number(otherCountMatch[1]) : 0;
    const remainingVendorCount =
      extraNamed.length + (other ? Math.max(1, otherCount) : 0);

    // The Top-7 stack leaves out the rollup: its totals cover every vendor.
    const timePlotData: PlotQueryOutput = {
      ...data,
      series: [...topSevenNamed, ...gaps],
    };

    const topSevenIds = new Set(topSevenNamed.map((s) => s.id));
    const listedTotal = [...named, ...gaps].reduce(
      (sum, s) => sum + (s.total ?? 0),
      0,
    );

    return {
      named,
      gaps,
      other,
      otherCount,
      topSevenCount: topSevenNamed.length,
      topSevenIds,
      listedTotal,
      remainingVendorCount,
      remainingTotal,
      timePlotData,
    };
  }, [data]);

  if (error) {
    return <QueryErrorSheet label="vendor spending" error={error} />;
  }
  if (isLoading && !vendorView) {
    return (
      <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
        <Skeleton className="h-[420px] w-full rounded-sheet" />
        <Skeleton className="h-[420px] w-full rounded-sheet" />
      </div>
    );
  }
  if (!vendorView) return null;

  return (
    <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
      <ChartCard
        eyebrow="Top vendors"
        hero={formatPlotValue(vendorView.listedTotal, "currency_cents")}
        meta="Ranked by net spend · click a vendor to inspect"
        rows={[]}
        rowsLabel="Top vendors"
        total={null}
        hideRowsToggle
        footer={
          vendorView.other ? (
            <p className="text-2xs text-muted-foreground">
              +{" "}
              {vendorView.otherCount > 0
                ? `${formatCount(vendorView.otherCount)} other vendors`
                : vendorView.other.label}{" "}
              ·{" "}
              <span className="font-mono tabular-nums">
                {formatPlotValue(vendorView.other.total, "currency_cents")}
              </span>
            </p>
          ) : null
        }
      >
        <ChartRows
          label="Top vendors by net spend"
          formatValue={(val) => formatPlotValue(val, "currency_cents")}
          total={null}
          rows={[...vendorView.named, ...vendorView.gaps].map(
            (s): ChartRowsDatum => {
              const style = resolvePlotSeriesStyle(s, tokens);
              return {
                key: s.id,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span>{s.label}</span>
                    <PlotSeriesRoleBadge series={s} />
                  </span>
                ),
                value: s.total,
                // Top-7 vendors share their Rich Orchard series hue with the adjacent
                // stacked bar chart; vendors ranked 8+ stay quiet in remainder tone.
                color:
                  s.role === "named"
                    ? vendorView.topSevenIds.has(s.id)
                      ? style.color
                      : tokens.resolveColor("var(--chart-remainder)")
                    : style.color,
                pattern: style.pattern ?? undefined,
                detail:
                  s.count !== null
                    ? formatSeriesSampleCount(s, s.count)
                    : undefined,
                onSelect: s.drill ? () => onInspectSeries(s) : undefined,
              };
            },
          )}
        />
      </ChartCard>

      <PlotCanvas
        data={vendorView.timePlotData}
        layout="breakdown"
        title={`Top ${Math.max(1, vendorView.topSevenCount)} vendors over time`}
        subtitle="Click any bar to inspect matching expenses"
        height={360}
        hideRemainder
        showNetLine
        deltaPolarity="up-bad"
        footnote={
          vendorView.remainingVendorCount > 0
            ? `Top ${vendorView.topSevenCount} named vendors shown; ${formatCount(vendorView.remainingVendorCount)} other vendors (${formatPlotValue(vendorView.remainingTotal, "currency_cents", true)}) omitted from stacked bars`
            : undefined
        }
        onInspect={onInspect}
        csvFilename={csvFilename}
      />
    </div>
  );
}

/** Two-column Projects tab: ranked project spend drivers + over-time trend. */
function SpendingProjectsTab({
  error,
  isLoading,
  data,
  csvFilename,
  onInspect,
  onInspectSeries,
}: {
  error: unknown;
  isLoading: boolean;
  data: PlotQueryOutput | undefined;
  csvFilename: string;
  onInspect: (target: PlotInspectTarget) => void;
  onInspectSeries: (series: PlotSeriesOut) => void;
}) {
  const tokens = useChartTokens();
  const projectView = useMemo(() => {
    if (!data) return null;
    const { plotted } = splitRollupSeries(data.series);
    const named = plotted.filter((s) => s.role === "named");
    const gaps = plotted.filter(
      (s) => s.role === "unresolved" && hasCurrentGapData(s),
    );
    const other = plotted.find((s) => s.role === "other") ?? null;
    const topSevenNamed = named.slice(0, 7);
    const topSevenIds = new Set(topSevenNamed.map((s) => s.id));
    const listedTotal = [...named, ...gaps].reduce(
      (sum, s) => sum + (s.total ?? 0),
      0,
    );
    const timePlotData: PlotQueryOutput = {
      ...data,
      series: [...topSevenNamed, ...gaps],
    };
    return {
      named,
      gaps,
      other,
      topSevenCount: topSevenNamed.length,
      topSevenIds,
      listedTotal,
      timePlotData,
    };
  }, [data]);

  if (error) {
    return <QueryErrorSheet label="project spending" error={error} />;
  }
  if (isLoading && !projectView) {
    return (
      <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
        <Skeleton className="h-[420px] w-full rounded-sheet" />
        <Skeleton className="h-[420px] w-full rounded-sheet" />
      </div>
    );
  }
  if (!projectView) return null;

  return (
    <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
      <ChartCard
        eyebrow="Project spend drivers"
        hero={formatPlotValue(projectView.listedTotal, "currency_cents")}
        meta="Allocated net spend by project · non-project spend stays separate"
        rows={[]}
        rowsLabel="Projects by net spend"
        total={null}
        hideRowsToggle
        footer={
          projectView.other ? (
            <p className="text-2xs text-muted-foreground">
              + {projectView.other.label} ·{" "}
              <span className="font-mono tabular-nums">
                {formatPlotValue(projectView.other.total, "currency_cents")}
              </span>
            </p>
          ) : null
        }
      >
        <ChartRows
          label="Projects by net spend"
          formatValue={(val) => formatPlotValue(val, "currency_cents")}
          total={null}
          rows={[...projectView.named, ...projectView.gaps].map(
            (s): ChartRowsDatum => {
              const style = resolvePlotSeriesStyle(s, tokens);
              return {
                key: s.id,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span>{seriesDisplayLabel(s)}</span>
                    <PlotSeriesRoleBadge series={s} />
                  </span>
                ),
                value: s.total,
                color:
                  s.role === "named"
                    ? projectView.topSevenIds.has(s.id)
                      ? style.color
                      : tokens.resolveColor("var(--chart-remainder)")
                    : style.color,
                pattern: style.pattern ?? undefined,
                detail:
                  s.count !== null
                    ? formatSeriesSampleCount(s, s.count)
                    : undefined,
                onSelect: s.drill ? () => onInspectSeries(s) : undefined,
              };
            },
          )}
        />
      </ChartCard>

      <PlotCanvas
        data={projectView.timePlotData}
        layout="breakdown"
        title={`Top ${Math.max(1, projectView.topSevenCount)} projects over time`}
        subtitle="Click any bar to inspect allocated project expenses"
        height={360}
        hideRemainder
        showNetLine
        deltaPolarity="up-bad"
        onInspect={onInspect}
        csvFilename={csvFilename}
      />
    </div>
  );
}

/** Daily net spend as a calendar heatmap with accessible extreme-day chips. */
function DailySpendCalendar({
  data,
  onSelectDay,
  onSelectCreditDay,
}: {
  data: PlotQueryOutput;
  onSelectDay: (date: string) => void;
  onSelectCreditDay: (date: string) => void;
}) {
  const series = data.series[0];
  const extremes = useMemo(() => summarizeDailyExtremes(data), [data]);
  const days = useMemo(
    () =>
      data.buckets.flatMap((bucket, i) => {
        const cents = series?.values[i];
        return cents == null
          ? []
          : [{ date: bucket.start, count: cents / 100 }];
      }),
    [data.buckets, series],
  );
  if (!series) return null;
  const partial = extremes.hasPartialLast;
  return (
    <Stack gap="xs">
      {extremes.peakDays.length > 0 || extremes.creditDays.length > 0 ? (
        <Panel tone="default" flush className="px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground-strong">
              Daily pace &amp; unusual days
            </span>
            {extremes.meanDailyCents !== null ? (
              <span className="font-mono text-muted-foreground tabular-nums">
                Mean{" "}
                {formatPlotValue(extremes.meanDailyCents, "currency_cents")}
                /day across {formatCount(extremes.observedDays)} of{" "}
                {formatCount(extremes.totalDays)} days
              </span>
            ) : null}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            {extremes.peakDays.map((day) => (
              <button
                key={`peak-${day.date}`}
                type="button"
                onClick={() => onSelectDay(day.date)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-sheet px-2.5 py-0.5 text-xs transition-colors hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="text-muted-foreground">
                  {day.label}
                  {day.isPartial ? " (partial)" : ""}
                </span>
                <span className="font-mono font-medium text-foreground-strong tabular-nums">
                  {formatPlotValue(day.cents, "currency_cents")}
                </span>
              </button>
            ))}
            {extremes.creditDays.map((day) => (
              <button
                key={`credit-${day.date}`}
                type="button"
                onClick={() => onSelectCreditDay(day.date)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-sheet px-2.5 py-0.5 text-xs transition-colors hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="text-muted-foreground">
                  Credit {day.label}
                </span>
                <span className="font-mono font-medium text-positive tabular-nums">
                  {formatPlotValue(day.cents, "currency_cents")}
                </span>
              </button>
            ))}
          </div>
        </Panel>
      ) : null}
      <ActivityCalendarCard
        days={days}
        from={data.dateFrom}
        to={data.dateTo}
        title="Daily spend"
        meta={`${formatHumanDateRange(data.dateFrom, data.dateTo)} · darker days spent more · click a day for its expenses`}
        rowsLabel="Net spend by day"
        formatCount={(dollars) => formatCurrency(dollars)}
        describeDay={(day) =>
          `${day.date} · ${formatCurrency(day.count)} net` +
          (partial && day.date === data.dateTo ? " · so far" : "")
        }
        onSelectDay={onSelectDay}
        footer="Credits and refunds can net a day to zero or below; those days stay unshaded and appear above as credit days."
      />
    </Stack>
  );
}

/** "What moved": each category's prior-period total against this window's. */
function CategoryMovers({
  series,
  compare,
  currentLabel,
  priorLabel,
  onSelect,
}: {
  series: readonly PlotSeriesOut[];
  compare: PlotCompareMode;
  currentLabel: string;
  priorLabel: string | null;
  onSelect: (s: PlotSeriesOut) => void;
}) {
  const items = useMemo(
    () =>
      series.flatMap((s) =>
        s.role !== "other" && s.total != null && s.compareTotal != null
          ? [
              {
                key: s.id,
                label: seriesDisplayLabel(s),
                prior: s.compareTotal / 100,
                current: s.total / 100,
              },
            ]
          : [],
      ),
    [series],
  );
  const byId = useMemo(() => new Map(series.map((s) => [s.id, s])), [series]);
  if (compare === "none" || !priorLabel) {
    return (
      <p className="mt-4 text-xs text-muted-foreground">
        Pick a comparison period to see which categories moved.
      </p>
    );
  }
  if (items.length === 0) return null;
  return (
    <Panel tone="default" flush className="mt-4 p-3.5">
      <SlopeChart
        items={items}
        title={`What moved · ${priorLabel} → ${currentLabel}`}
        priorLabel={compare === "prior_year" ? "Prior year" : "Prior period"}
        currentLabel="This window"
        ariaLabel="Category net spend, prior period against this window"
        height={220}
        onSelectItem={(item) => {
          const s = byId.get(item.key);
          if (s?.drill) onSelect(s);
        }}
      />
    </Panel>
  );
}

/**
 * Category share and comparison table paired with the stacked bar hero. Its
 * "At" column follows the page cursor (the latest bucket while idle); the
 * trend bars and range pills come from one batched sparkline read.
 */
function SpendingCategoryTable({
  series,
  buckets,
  sparks,
  compare,
  positiveDenominator,
  isSubcategoryView,
  canDrill,
  onDrill,
  onInspect,
}: {
  series: readonly PlotSeriesOut[];
  buckets: readonly PlotBucket[];
  sparks: PlotSparklinesOutput | undefined;
  compare: PlotCompareMode;
  positiveDenominator: number;
  isSubcategoryView: boolean;
  canDrill: (s: PlotSeriesOut) => boolean;
  onDrill: (s: PlotSeriesOut) => void;
  onInspect: (s: PlotSeriesOut) => void;
}) {
  const tokens = useChartTokens();
  const periods = useMemo(() => buckets.map((b) => b.key), [buckets]);
  const selection = useSeriesCursor((period) => periods.includes(period));
  const active = cursorIndex(selection, periods);
  const at = active >= 0 ? active : buckets.length - 1;
  const bucket = buckets[at];
  const previous = at > 0 ? buckets[at - 1] : undefined;
  const deltaClass = (direction: "up" | "down" | "flat") =>
    direction === "up"
      ? "text-destructive"
      : direction === "down"
        ? "text-positive"
        : "text-muted-foreground";
  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
            {isSubcategoryView ? "Subcategory breakdown" : "Category breakdown"}
          </h3>
          <p className="text-xs text-muted-foreground">
            Ranked by magnitude across the window · scrub the chart or a trend
            to move the period column · unresolved gaps stay separate from Other
          </p>
        </div>
        {bucket ? (
          <Badge
            variant="secondary"
            radius="full"
            className="shrink-0 font-mono tabular-nums"
          >
            {bucket.label}
            {bucket.isPartial ? " · partial" : ""}
          </Badge>
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="sticky left-0 z-10 bg-sheet">
                Category
              </TableHead>
              <TableHead className="text-right">Window</TableHead>
              <TableHead className="text-right" aria-live="polite">
                {bucket
                  ? bucket.label + (bucket.isPartial ? " · partial" : "")
                  : "Period"}
              </TableHead>
              <TableHead className="text-right">
                {previous ? `vs ${previous.label}` : "Δ"}
              </TableHead>
              {compare !== "none" ? (
                <TableHead className="text-right">
                  vs {compare === "prior_year" ? "prior year" : "prior period"}
                </TableHead>
              ) : null}
              <TableHead className="text-right">Share</TableHead>
              <TableHead>Trend</TableHead>
              <TableHead>Range</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {series.map((s) => {
              const style = resolvePlotSeriesStyle(s, tokens);
              const delta = formatPlotDelta(
                s.total,
                s.compareTotal,
                "currency_cents",
              );
              const value = bucket ? (s.values[at] ?? null) : null;
              const step =
                previous && value != null
                  ? formatPlotDelta(
                      value,
                      s.values[at - 1] ?? null,
                      "currency_cents",
                    )
                  : null;
              const share =
                positiveDenominator > 0 && (s.total ?? 0) > 0
                  ? (s.total ?? 0) / positiveDenominator
                  : null;
              const drillable = canDrill(s);
              const inspectable = s.drill !== null;
              const spark =
                s.role === "named" && s.breakdownKey
                  ? sparks?.seriesById[s.breakdownKey]
                  : undefined;
              const name = seriesDisplayLabel(s);
              return (
                <TableRow
                  key={s.id}
                  onClick={inspectable ? () => onInspect(s) : undefined}
                  className={cn(
                    inspectable && "cursor-pointer hover:bg-muted/40",
                  )}
                >
                  <TableCell className="sticky left-0 z-10 bg-sheet">
                    <Row gap="xs" align="center">
                      <ChartSwatch
                        color={style.color}
                        pattern={style.pattern ?? undefined}
                      />
                      <span className="font-medium text-foreground-strong">
                        {name}
                      </span>
                      <PlotSeriesRoleBadge series={s} />
                    </Row>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {formatPlotValue(s.total, "currency_cents")}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {formatPlotValue(value, "currency_cents")}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {step ? (
                      <span className={deltaClass(step.direction)}>
                        {step.text}
                      </span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  {compare !== "none" ? (
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {delta ? (
                        <span className={deltaClass(delta.direction)}>
                          {delta.text}
                          {delta.pctText ? ` (${delta.pctText})` : ""}
                        </span>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                  ) : null}
                  <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {share !== null ? (
                      <span className="inline-flex items-center justify-end gap-2">
                        <span
                          aria-hidden="true"
                          className="hidden h-1.5 w-14 overflow-hidden rounded-full bg-well sm:block"
                        >
                          <span
                            className="block h-full rounded-full"
                            style={{
                              width: `${Math.min(100, Math.max(2, share * 100))}%`,
                              backgroundColor: style.color,
                            }}
                          />
                        </span>
                        <span className="w-10 text-right">
                          {formatPercent(share, { maximumFractionDigits: 1 })}
                        </span>
                      </span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <SparkTrend
                      entry={spark}
                      data={sparks}
                      label={`${name} net spend by period`}
                    />
                  </TableCell>
                  <TableCell>
                    <SparkRange
                      entry={spark}
                      unit={sparks?.unit}
                      label={`${name} per period`}
                    />
                  </TableCell>
                  <TableCell className="text-right">
                    <Row gap="xs" justify="end">
                      {drillable ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDrill(s);
                          }}
                        >
                          Subcategories
                        </Button>
                      ) : null}
                      {inspectable ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className={cn(
                            "h-6 px-2 text-xs",
                            s.role === "unresolved" && "text-link",
                          )}
                          onClick={(e) => {
                            e.stopPropagation();
                            onInspect(s);
                          }}
                        >
                          {s.role === "unresolved" ? "Review ›" : "Inspect"}
                        </Button>
                      ) : null}
                    </Row>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </Panel>
  );
}
