import type { SpendingCategoryShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotCompareMode,
  PlotGranularity,
  PlotQueryOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import {
  expenseFiltersSchema,
  type ExpenseFilters,
} from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { MoneyFlowSankey } from "~/domains/expense/ui/charts/money-flow-sankey";
import { FinanceAnomalies } from "~/domains/finance/ui/finance-anomalies";
import {
  AnalyticsToolbar,
  QueryErrorSheet,
} from "~/domains/plot/ui/analytics-chrome";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
} from "~/domains/plot/ui/plot-canvas";
import {
  ALL_TIME_LOOKBACK_DAYS,
  ALL_TIME_SEARCH_VALUE,
  buildExploreSearch,
  formatHumanDateRange,
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityListFor } from "~/entity/entity-list-query";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import {
  ChartCard,
  ChartRows,
  ChartSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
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
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import type { SpendingSearch } from "./spending-search";

const RANGE_PRESETS = [
  { id: "90d", label: "3M", days: 90, granularity: "month" as const },
  { id: "180d", label: "6M", days: 180, granularity: "month" as const },
  { id: "ytd", label: "YTD", days: 0, granularity: "month" as const },
  { id: "365d", label: "1Y", days: 365, granularity: "month" as const },
  { id: "730d", label: "2Y", days: 730, granularity: "month" as const },
  { id: "all", label: "All", days: 0, granularity: "month" as const },
] as const;

const expenseList = entityListFor("expense");

const FILTER_NONE = "__none__";

interface InspectorSelection {
  label: string;
  emoji: string | null;
  colorToken: string;
  dateFrom: string;
  dateTo: string;
  drillFilter: Record<string, string>;
  totalCents: number | null;
}

function clampBucketRange(
  bucket: { start: string; end: string } | undefined,
  windowFrom: string,
  windowTo: string,
): { from: string; to: string } {
  if (!bucket) return { from: windowFrom, to: windowTo };
  const from = bucket.start > windowFrom ? bucket.start : windowFrom;
  const to = bucket.end < windowTo ? bucket.end : windowTo;
  return { from, to: to >= from ? to : from };
}

type FlatFilterValue = string | number | boolean | string[] | null | undefined;

function buildTypedExpenseFilters(
  selection: InspectorSelection,
): Record<string, FlatFilterValue> {
  const raw: Record<string, FlatFilterValue> = {
    dateFrom: selection.dateFrom,
    dateTo: selection.dateTo,
    future: false,
  };
  const drill = selection.drillFilter;
  if (drill.spendingCategory) {
    if (drill.spendingCategory === FILTER_NONE) {
      raw.spendingCategoryPresenceFilter = "none";
    } else {
      raw.spendingCategoryId = drill.spendingCategory;
      raw.includeSubSpendingCategories =
        drill.includeSubSpendingCategories !== "false";
    }
  }
  if (drill.lineKind) {
    const kinds = drill.lineKind
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    if (kinds.length > 0) {
      raw.lineKind = kinds;
    }
  }
  if (drill.vendor) {
    if (drill.vendor === FILTER_NONE) {
      raw.purchaseIdPresenceFilter = "none";
    } else {
      raw.vendorId = drill.vendor;
    }
  }
  if (drill.costType) {
    if (drill.costType === FILTER_NONE) {
      raw.costTypePresenceFilter = "none";
    } else {
      raw.costType = [drill.costType];
    }
  }
  if (drill.trade) {
    if (drill.trade === FILTER_NONE) {
      raw.tradePresenceFilter = "none";
    } else {
      raw.trade = [drill.trade];
    }
  }
  if (drill.project) {
    raw.projectId = drill.project;
    raw.includeSubProjects = drill.includeSubProjects !== "false";
  }
  // Runtime-validate against the canonical ExpenseFilters schema, then omit
  // nested-only fields (`projectScope`) so the flat list-query record stays typed.
  const { projectScope: _unused, ...flat } = expenseFiltersSchema.parse(raw);
  return flat;
}

function SpendingControlBar({
  search,
  onSearchChange,
  today,
  dateFrom,
  dateTo,
  granularity,
  compare,
  parentCode,
  onClearParent,
}: {
  search: SpendingSearch;
  onSearchChange: (next: SpendingSearch) => void;
  today: string;
  dateFrom: string;
  dateTo: string;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  parentCode: SpendingCategoryShortcode | undefined;
  onClearParent: () => void;
}) {
  const activePreset = useMemo(() => {
    if (dateTo !== today) return "";
    if (search.from === ALL_TIME_SEARCH_VALUE) return "all";
    for (const r of RANGE_PRESETS) {
      if (r.id === "all") continue;
      const targetFrom =
        r.id === "ytd"
          ? `${today.slice(0, 4)}-01-01`
          : householdDaysAgo(r.days - 1);
      if (dateFrom === targetFrom) return r.id;
    }
    return "";
  }, [dateFrom, dateTo, search.from, today]);

  const exploreSearch = useMemo(
    () =>
      buildExploreSearch(
        parentCode
          ? {
              from:
                search.from === ALL_TIME_SEARCH_VALUE
                  ? ALL_TIME_SEARCH_VALUE
                  : dateFrom,
              to: dateTo,
              granularity,
              compare,
              layout: "breakdown",
              series: [
                {
                  metric: "spending_net",
                  groupBy: "spendingCategory",
                  topN: 7,
                  filters: { spendingCategoryParent: parentCode },
                },
              ],
            }
          : {
              preset: "finance-spending-by-category",
              from:
                search.from === ALL_TIME_SEARCH_VALUE
                  ? ALL_TIME_SEARCH_VALUE
                  : dateFrom,
              to: dateTo,
              granularity,
              compare,
            },
      ),
    [compare, dateFrom, dateTo, granularity, parentCode, search.from],
  );

  return (
    <Stack gap="xs">
      <AnalyticsToolbar exploreSearch={exploreSearch}>
        <Picker
          mode="segmented"
          compact
          label="Spending date range"
          value={activePreset}
          onValueChange={(id) => {
            const preset = RANGE_PRESETS.find((r) => r.id === id);
            if (!preset) return;
            if (preset.id === "all") {
              onSearchChange({
                ...search,
                from: ALL_TIME_SEARCH_VALUE,
                to: undefined,
                granularity: preset.granularity,
                compare: "none",
              });
              return;
            }
            const targetFrom =
              preset.id === "ytd"
                ? `${today.slice(0, 4)}-01-01`
                : householdDaysAgo(preset.days - 1);
            onSearchChange({
              ...search,
              from: targetFrom,
              to: today,
              granularity: preset.granularity,
            });
          }}
          options={RANGE_PRESETS.map((r) => ({ value: r.id, label: r.label }))}
        />

        <Row gap="xs" align="center" className="flex-wrap">
          <div className="w-[176px] sm:w-[152px]">
            <DatePickerInput
              value={dateFrom}
              onChange={(val) =>
                val && onSearchChange({ ...search, from: val })
              }
              placeholder="From"
            />
          </div>
          <span className="text-xs text-muted-foreground" aria-hidden="true">
            →
          </span>
          <div className="w-[176px] sm:w-[152px]">
            <DatePickerInput
              value={dateTo}
              onChange={(val) => val && onSearchChange({ ...search, to: val })}
              placeholder="To"
            />
          </div>
        </Row>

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
              { value: "previous_period", label: "vs Prior period" },
              { value: "prior_year", label: "vs Prior year" },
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
          <Badge variant="secondary">
            {search.parentLabel ?? "Subcategories"}
          </Badge>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-6 px-2 text-xs"
            onClick={onClearParent}
          >
            ← Back to all categories
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function resolveSpendingWindow(search: SpendingSearch, today: string) {
  const isAllTime = search.from === ALL_TIME_SEARCH_VALUE;
  return {
    isAllTime,
    dateTo: search.to ?? today,
    dateFrom: isAllTime
      ? householdDaysAgo(ALL_TIME_LOOKBACK_DAYS)
      : (search.from ?? householdDaysAgo(364)),
    granularity: (search.granularity ?? "month") as PlotGranularity,
    compare: (isAllTime
      ? "none"
      : (search.compare ?? "previous_period")) as PlotCompareMode,
    activeTab: search.tab ?? "categories",
    parentCode: search.parent as SpendingCategoryShortcode | undefined,
  };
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
  const [inspector, setInspector] = useState<InspectorSelection | null>(null);

  const today = householdLocalDate();
  const {
    isAllTime,
    dateTo,
    dateFrom,
    granularity,
    compare,
    activeTab,
    parentCode,
  } = resolveSpendingWindow(search, today);

  // Primary category-over-time + total summary query
  const heroQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty: isAllTime || undefined,
      series: [
        {
          seriesKey: "cat",
          metric: "spending_net",
          groupBy: "spendingCategory",
          topN: 7,
          filters: parentCode
            ? { spendingCategoryParent: parentCode }
            : undefined,
        },
        {
          seriesKey: "tot",
          metric: "spending_net",
          filters: parentCode ? { spendingCategory: parentCode } : undefined,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  // Vendors tab: single query with topN=12 powers both the ranked Top-12 table and Top-7 over time.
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
          metric: "spending_net",
          groupBy: "vendor",
          topN: 12,
          filters: parentCode ? { spendingCategory: parentCode } : undefined,
        },
      ],
    }),
    enabled: activeTab === "vendors",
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
          metric: "spending_cumulative",
          filters: parentCode ? { spendingCategory: parentCode } : undefined,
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
          metric: "spending_net",
          groupBy: "costType",
          topN: 6,
          filters: parentCode ? { spendingCategory: parentCode } : undefined,
        },
      ],
    }),
    enabled: activeTab === "distribution",
    placeholderData: (prev) => prev,
  });

  // Split category breakdown series vs overall summary series
  const categorySeries = useMemo(
    () => (heroQuery.data?.series ?? []).filter((s) => s.requestId === "cat"),
    [heroQuery.data],
  );
  const totalSeries = useMemo(
    () =>
      (heroQuery.data?.series ?? []).find((s) => s.requestId === "tot") ?? null,
    [heroQuery.data],
  );

  const categoryPlotData = useMemo(
    () =>
      heroQuery.data
        ? {
            ...heroQuery.data,
            series: categorySeries,
          }
        : null,
    [categorySeries, heroQuery.data],
  );

  const displayedDateFrom = heroQuery.data?.dateFrom ?? dateFrom;
  const displayedDateTo = heroQuery.data?.dateTo ?? dateTo;
  const netCents = totalSeries?.total ?? null;
  const compareNetCents = totalSeries?.compareTotal ?? null;
  const grossCents = totalSeries?.meta?.grossCents ?? null;
  const creditsCents = totalSeries?.meta?.creditsCents ?? null;
  const unpricedCount = totalSeries?.meta?.unpricedCount ?? 0;
  const expenseCount = totalSeries?.count ?? 0;

  const positiveDenominator = useMemo(
    () => categorySeries.reduce((sum, s) => sum + Math.max(0, s.total ?? 0), 0),
    [categorySeries],
  );

  const mergeParentFilter = (
    filter: Record<string, string>,
  ): Record<string, string> => {
    if (!parentCode || filter.spendingCategory) return filter;
    return {
      ...filter,
      spendingCategory: parentCode,
      includeSubSpendingCategories: "true",
    };
  };

  const openLedger = (
    filter: Record<string, string>,
    from = displayedDateFrom,
    to = displayedDateTo,
  ) => {
    void navigate({
      to: "/finance/expenses",
      search: {
        dateFrom: from,
        dateTo: to,
        ...filter,
        view: "table",
      },
    });
  };

  const handleInspectSeries = (
    s: PlotSeriesOut,
    bucketIndex: number | null,
    buckets = heroQuery.data?.buckets,
  ) => {
    if (!s.drillFilter) return;
    const bucket = bucketIndex !== null ? buckets?.[bucketIndex] : undefined;
    const clamped = clampBucketRange(
      bucket,
      displayedDateFrom,
      displayedDateTo,
    );
    setInspector({
      label: bucket ? `${s.label} · ${bucket.label}` : s.label,
      emoji: s.emoji,
      colorToken: s.colorToken,
      dateFrom: clamped.from,
      dateTo: clamped.to,
      drillFilter: mergeParentFilter(s.drillFilter),
      totalCents:
        bucketIndex !== null ? (s.values[bucketIndex] ?? null) : s.total,
    });
  };

  const canDrillIntoSubcategories = (s: PlotSeriesOut): boolean =>
    !parentCode && s.breakdownKey !== null && s.breakdownKey.startsWith("SPC-");

  const drillIntoCategory = (s: PlotSeriesOut) => {
    if (!canDrillIntoSubcategories(s) || !s.breakdownKey) return;
    setInspector(null);
    onSearchChange({
      ...search,
      parent: s.breakdownKey,
      parentLabel: s.emoji ? `${s.emoji} ${s.label}` : s.label,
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

  const netDelta = formatPlotDelta(netCents, compareNetCents, "currency_cents");
  const kpiItems: KeyNumber[] = useMemo(
    () => [
      {
        id: "net",
        label: "Net spend",
        icon: MoneyIcon,
        value: formatPlotValue(netCents, "currency_cents"),
        money: true,
        context: netDelta ? (
          <span className="font-mono tabular-nums">
            {netDelta.text}
            {netDelta.pctText ? ` (${netDelta.pctText})` : ""} vs{" "}
            {compare === "prior_year" ? "prior yr" : "prior"}
          </span>
        ) : (
          `Settled net across ${formatCount(expenseCount)} expenses`
        ),
      },
      {
        id: "gross",
        label: "Gross spend",
        icon: ReceiptIcon,
        value: formatPlotValue(grossCents, "currency_cents"),
        money: true,
        context: "Positive charges before credits",
      },
      {
        id: "credits",
        label: "Credits & refunds",
        icon: RefundIcon,
        value:
          creditsCents !== null && creditsCents > 0
            ? `−${formatPlotValue(creditsCents, "currency_cents")}`
            : formatPlotValue(creditsCents ?? 0, "currency_cents"),
        money: true,
        tone:
          creditsCents !== null && creditsCents > 0 ? "positive" : undefined,
        context: "Returns, rebates, adjustments",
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
              onClick={() =>
                openLedger(
                  mergeParentFilter({ cost: "none", future: "false" }),
                  displayedDateFrom,
                  displayedDateTo,
                )
              }
              className="text-left font-medium text-destructive hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {formatCount(unpricedCount)} unpriced · Review ›
            </button>
          ) : (
            "All lines priced"
          ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openLedger reads latest displayed dates & navigate
    [
      compare,
      creditsCents,
      displayedDateFrom,
      displayedDateTo,
      expenseCount,
      grossCents,
      netCents,
      netDelta,
      parentCode,
      unpricedCount,
    ],
  );

  const compareLabel = heroQuery.data?.compareRange
    ? formatHumanDateRange(
        heroQuery.data.compareRange.dateFrom,
        heroQuery.data.compareRange.dateTo,
      )
    : null;

  return (
    <Stack gap="md">
      {/* Unified bare toolbar */}
      <SpendingControlBar
        search={search}
        onSearchChange={onSearchChange}
        today={today}
        dateFrom={displayedDateFrom}
        dateTo={dateTo}
        granularity={granularity}
        compare={compare}
        parentCode={parentCode}
        onClearParent={() => {
          setInspector(null);
          onSearchChange({
            ...search,
            parent: undefined,
            parentLabel: undefined,
          });
        }}
      />

      {/* 4-cell KeyNumbers strip */}
      <KeyNumbers
        layout="strip"
        label="Spending summary"
        loadingCount={heroQuery.isLoading && !heroQuery.data ? 4 : undefined}
        items={kpiItems}
      />

      {/* Main tabbed views */}
      <Tabs
        value={activeTab}
        onValueChange={(value) =>
          onSearchChange({
            ...search,
            tab: value as SpendingSearch["tab"],
          })
        }
      >
        <div className="max-w-full overflow-x-auto">
          <TabsList
            variant="line"
            aria-label="Spending views"
            className="min-w-full justify-start [&>[data-slot=tabs-trigger]]:flex-none [&>[data-slot=tabs-trigger]]:shrink-0"
          >
            <TabsTrigger value="categories">Categories over time</TabsTrigger>
            <TabsTrigger value="vendors">Vendors</TabsTrigger>
            <TabsTrigger value="ytd">YTD pace</TabsTrigger>
            <TabsTrigger value="distribution">Distribution</TabsTrigger>
            <TabsTrigger value="flow">Money flow</TabsTrigger>
            <TabsTrigger value="anomalies">Anomalies</TabsTrigger>
          </TabsList>
        </div>

        {/* 1. Hero Categories over time + Delta Table + Split-Ledger Inspector */}
        <TabsContent value="categories" className="mt-4">
          <Stack gap="md">
            {heroQuery.error ? (
              <QueryErrorSheet
                label="spending breakdown"
                error={heroQuery.error}
              />
            ) : heroQuery.isLoading && !categoryPlotData ? (
              <Skeleton className="rounded-card h-[380px] w-full" />
            ) : categoryPlotData ? (
              <PlotCanvas
                data={categoryPlotData}
                layout="breakdown"
                title={
                  parentCode
                    ? `${search.parentLabel ?? "Category"} subcategories over time`
                    : "Spending by category over time"
                }
                subtitle={`Click any bar to inspect underlying expenses${
                  compareLabel ? ` · vs ${compareLabel}` : ""
                }`}
                height={360}
                breakdownMode={breakdownMode}
                onBreakdownModeChange={setBreakdownMode}
                showNetLine
                compareTotalValues={totalSeries?.compareValues ?? null}
                onSeriesClick={({ series, bucketIndex }) =>
                  handleInspectSeries(series, bucketIndex)
                }
                onReviewGap={(series) =>
                  series.drillFilter &&
                  openLedger(mergeParentFilter(series.drillFilter))
                }
                csvFilename={`cubby-spending-categories-${dateFrom}-${dateTo}.csv`}
              />
            ) : null}

            {/* Inline Split-Ledger Inspector when a bar or category is selected */}
            {inspector ? (
              <SpendingLedgerInspector
                selection={inspector}
                onClose={() => setInspector(null)}
                onOpenFullLedger={() =>
                  openLedger(
                    inspector.drillFilter,
                    inspector.dateFrom,
                    inspector.dateTo,
                  )
                }
              />
            ) : null}

            {/* Category Share & Delta Table */}
            {categorySeries.length > 0 ? (
              <SpendingCategoryTable
                series={categorySeries}
                compare={compare}
                positiveDenominator={positiveDenominator}
                isSubcategoryView={Boolean(parentCode)}
                onDrill={drillIntoCategory}
                onInspect={(s) => handleInspectSeries(s, null)}
                onReviewGap={(s) =>
                  s.drillFilter && openLedger(mergeParentFilter(s.drillFilter))
                }
              />
            ) : null}
          </Stack>
        </TabsContent>

        {/* 2. Vendors: 2-column ranked Top-12 + Top-7 over time */}
        <TabsContent value="vendors" className="mt-4">
          <SpendingVendorsTab
            error={vendorsQuery.error}
            isLoading={vendorsQuery.isLoading}
            data={vendorsQuery.data}
            displayedDateFrom={displayedDateFrom}
            displayedDateTo={displayedDateTo}
            csvFilename={`cubby-spending-vendors-${dateFrom}-${dateTo}.csv`}
            mergeParentFilter={mergeParentFilter}
            openLedger={openLedger}
          />
        </TabsContent>

        {/* 3. YTD Pace */}
        <TabsContent value="ytd" className="mt-4">
          {ytdQuery.error ? (
            <QueryErrorSheet label="YTD pace" error={ytdQuery.error} />
          ) : ytdQuery.isLoading && !ytdQuery.data ? (
            <Skeleton className="rounded-card h-[360px] w-full" />
          ) : ytdQuery.data ? (
            <PlotCanvas
              data={ytdQuery.data}
              layout="overlay"
              title={`${today.slice(0, 4)} cumulative net spending vs prior year`}
              subtitle="Running YTD pace overlaid against the prior calendar year"
              height={360}
              csvFilename={`cubby-spending-ytd-${today.slice(0, 4)}.csv`}
            />
          ) : null}
        </TabsContent>

        {/* 4. Distribution (Donuts) */}
        <TabsContent value="distribution" className="mt-4">
          <SpendingDistributionTab
            heroError={heroQuery.error}
            categoryPlotData={categoryPlotData}
            costTypeError={costTypeQuery.error}
            costTypeData={costTypeQuery.data}
            inspector={inspector}
            onInspectSeries={(series) => handleInspectSeries(series, null)}
            onReviewGap={(series) =>
              series.drillFilter &&
              openLedger(mergeParentFilter(series.drillFilter))
            }
            onCloseInspector={() => setInspector(null)}
            onOpenFullLedger={() =>
              inspector &&
              openLedger(
                inspector.drillFilter,
                inspector.dateFrom,
                inspector.dateTo,
              )
            }
          />
        </TabsContent>

        {/* 5. Money Flow Sankey */}
        <TabsContent value="flow" className="mt-4">
          <MoneyFlowSankey
            filters={sankeyFilters}
            onOpenLedger={(filter) => openLedger(filter)}
          />
        </TabsContent>

        {/* 6. Anomalies */}
        <TabsContent value="anomalies" className="mt-4">
          <FinanceAnomalies />
        </TabsContent>
      </Tabs>
    </Stack>
  );
}

function SpendingDistributionTab({
  heroError,
  categoryPlotData,
  costTypeError,
  costTypeData,
  inspector,
  onInspectSeries,
  onReviewGap,
  onCloseInspector,
  onOpenFullLedger,
}: {
  heroError: unknown;
  categoryPlotData: PlotQueryOutput | null;
  costTypeError: unknown;
  costTypeData: PlotQueryOutput | undefined;
  inspector: InspectorSelection | null;
  onInspectSeries: (series: PlotSeriesOut) => void;
  onReviewGap: (series: PlotSeriesOut) => void;
  onCloseInspector: () => void;
  onOpenFullLedger: () => void;
}) {
  return (
    <Stack gap="md">
      <div className="grid gap-4 lg:grid-cols-2">
        {heroError ? (
          <QueryErrorSheet label="category distribution" error={heroError} />
        ) : categoryPlotData ? (
          <PlotCanvas
            data={categoryPlotData}
            layout="donut"
            title="Category share"
            subtitle="Share of positive net spend · click a slice to inspect"
            donutCenterLabel="Positive spend"
            height={340}
            onSeriesClick={({ series }) => onInspectSeries(series)}
            onReviewGap={onReviewGap}
          />
        ) : (
          <Skeleton className="rounded-card h-[340px] w-full" />
        )}
        {costTypeError ? (
          <QueryErrorSheet
            label="cost type distribution"
            error={costTypeError}
          />
        ) : costTypeData ? (
          <PlotCanvas
            data={costTypeData}
            layout="donut"
            title="Cost type share"
            subtitle="Materials, tools, and services · click a slice to open in Ledger"
            donutCenterLabel="Positive spend"
            height={340}
            onSeriesClick={({ series }) => onReviewGap(series)}
            onReviewGap={onReviewGap}
          />
        ) : (
          <Skeleton className="rounded-card h-[340px] w-full" />
        )}
      </div>
      {inspector ? (
        <SpendingLedgerInspector
          selection={inspector}
          onClose={onCloseInspector}
          onOpenFullLedger={onOpenFullLedger}
        />
      ) : null}
    </Stack>
  );
}

/** Two-column Vendors tab: ranked Top-12 bars on the left + Top-7 over time on the right. */
function SpendingVendorsTab({
  error,
  isLoading,
  data,
  displayedDateFrom,
  displayedDateTo,
  csvFilename,
  mergeParentFilter,
  openLedger,
}: {
  error: unknown;
  isLoading: boolean;
  data: PlotQueryOutput | undefined;
  displayedDateFrom: string;
  displayedDateTo: string;
  csvFilename: string;
  mergeParentFilter: (filter: Record<string, string>) => Record<string, string>;
  openLedger: (
    filter: Record<string, string>,
    from?: string,
    to?: string,
  ) => void;
}) {
  const vendorView = useMemo(() => {
    if (!data) return null;
    const named = data.series.filter((s) => !s.isRemainder);
    const gaps = data.series.filter(
      (s) =>
        s.isRemainder &&
        s.pattern === "hatch" &&
        ((s.count ?? 0) > 0 ||
          (s.total ?? 0) !== 0 ||
          s.values.some((v) => v !== null && v !== 0)),
    );
    const other = data.series.find((s) => s.isRemainder && !s.pattern) ?? null;

    const topSevenNamed = named.slice(0, 7);
    const extraNamed = named.slice(7);
    const remainingTotal =
      extraNamed.reduce((sum, s) => sum + (s.total ?? 0), 0) +
      (other?.total ?? 0);
    const otherCountMatch = other?.label.match(/\((\d+)\)/);
    const otherCount = otherCountMatch ? Number(otherCountMatch[1]) : 0;
    const remainingVendorCount =
      extraNamed.length + (other ? Math.max(1, otherCount) : 0);

    const timePlotData: PlotQueryOutput = {
      ...data,
      series: [...topSevenNamed, ...gaps],
    };

    return {
      raw: data,
      named,
      gaps,
      other,
      otherCount,
      topSevenCount: topSevenNamed.length,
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
        <Skeleton className="rounded-card h-[420px] w-full" />
        <Skeleton className="rounded-card h-[420px] w-full" />
      </div>
    );
  }
  if (!vendorView) return null;

  return (
    <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
      <ChartCard
        title="Top vendors"
        meta="Ranked by net spend · click a vendor to open in Ledger"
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
          rows={[
            ...vendorView.named.map((s): ChartRowsDatum => ({
              key: s.id,
              label: s.label,
              value: s.total,
              color: "var(--chart-1)",
              detail:
                s.count !== null
                  ? s.count === 1
                    ? "1 expense"
                    : `${formatCount(s.count)} expenses`
                  : undefined,
              onSelect: s.drillFilter
                ? () => openLedger(mergeParentFilter(s.drillFilter!))
                : undefined,
            })),
            ...vendorView.gaps.map((s): ChartRowsDatum => ({
              key: s.id,
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>{s.label}</span>
                  {s.drillFilter ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openLedger(mergeParentFilter(s.drillFilter!));
                      }}
                      className="text-2xs font-medium text-link hover:underline"
                    >
                      Review ›
                    </button>
                  ) : null}
                </span>
              ),
              value: s.total,
              color: s.colorToken,
              pattern: "hatch",
              detail:
                s.count !== null
                  ? `${formatCount(s.count)} unlinked`
                  : undefined,
              onSelect: s.drillFilter
                ? () => openLedger(mergeParentFilter(s.drillFilter!))
                : undefined,
            })),
          ]}
        />
      </ChartCard>

      <PlotCanvas
        data={vendorView.timePlotData}
        layout="breakdown"
        title={`Top ${Math.max(1, vendorView.topSevenCount)} vendors over time`}
        subtitle="Click any bar to open matching expenses in Ledger"
        height={360}
        hideRemainder
        showNetLine
        footnote={
          vendorView.remainingVendorCount > 0
            ? `Top ${vendorView.topSevenCount} named vendors shown; ${formatCount(vendorView.remainingVendorCount)} other vendors (${formatPlotValue(vendorView.remainingTotal, "currency_cents", true)}) omitted from stacked bars`
            : undefined
        }
        onSeriesClick={({ series, bucketIndex }) => {
          if (!series.drillFilter) return;
          const bucket =
            bucketIndex !== null
              ? vendorView.raw.buckets[bucketIndex]
              : undefined;
          const clamped = clampBucketRange(
            bucket,
            displayedDateFrom,
            displayedDateTo,
          );
          openLedger(
            mergeParentFilter(series.drillFilter),
            clamped.from,
            clamped.to,
          );
        }}
        onReviewGap={(series) =>
          series.drillFilter &&
          openLedger(mergeParentFilter(series.drillFilter))
        }
        csvFilename={csvFilename}
      />
    </div>
  );
}

/** Category share and comparison table paired with the stacked bar hero. */
function SpendingCategoryTable({
  series,
  compare,
  positiveDenominator,
  isSubcategoryView,
  onDrill,
  onInspect,
  onReviewGap,
}: {
  series: readonly PlotSeriesOut[];
  compare: PlotCompareMode;
  positiveDenominator: number;
  isSubcategoryView: boolean;
  onDrill: (s: PlotSeriesOut) => void;
  onInspect: (s: PlotSeriesOut) => void;
  onReviewGap: (s: PlotSeriesOut) => void;
}) {
  return (
    <SunroomSheet className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground-strong">
            {isSubcategoryView ? "Subcategory breakdown" : "Category breakdown"}
          </h3>
          <p className="text-xs text-muted-foreground">
            Ranked by magnitude across the window · unresolved gaps stay
            separate from Other
          </p>
        </div>
      </div>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Category</TableHead>
              <TableHead className="text-right">Net spend</TableHead>
              {compare !== "none" ? (
                <>
                  <TableHead className="text-right">Prior</TableHead>
                  <TableHead className="text-right">Change</TableHead>
                </>
              ) : null}
              <TableHead className="text-right">Share</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {series.map((s) => {
              const delta = formatPlotDelta(
                s.total,
                s.compareTotal,
                "currency_cents",
              );
              const share =
                positiveDenominator > 0 && (s.total ?? 0) > 0
                  ? (s.total ?? 0) / positiveDenominator
                  : null;
              const canDrill =
                !isSubcategoryView &&
                s.breakdownKey !== null &&
                s.breakdownKey.startsWith("SPC-");
              const isGap = s.pattern === "hatch" && s.isRemainder;
              const rowClickable = Boolean(s.drillFilter);
              return (
                <TableRow
                  key={s.id}
                  onClick={rowClickable ? () => onInspect(s) : undefined}
                  className={cn(
                    rowClickable && "cursor-pointer hover:bg-muted/40",
                  )}
                >
                  <TableCell>
                    <Row gap="xs" align="center">
                      <ChartSwatch
                        color={s.colorToken}
                        pattern={s.pattern ?? undefined}
                      />
                      <span className="font-medium text-foreground-strong">
                        {s.emoji ? `${s.emoji} ${s.label}` : s.label}
                      </span>
                      {isGap ? (
                        <Badge variant="secondary" className="text-2xs">
                          Needs review
                        </Badge>
                      ) : null}
                    </Row>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {formatPlotValue(s.total, "currency_cents")}
                  </TableCell>
                  {compare !== "none" ? (
                    <>
                      <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                        {formatPlotValue(s.compareTotal, "currency_cents")}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {delta ? (
                          <span
                            className={cn(
                              delta.direction === "up"
                                ? "text-destructive"
                                : delta.direction === "down"
                                  ? "text-positive"
                                  : "text-muted-foreground",
                            )}
                          >
                            {delta.text}
                            {delta.pctText ? ` (${delta.pctText})` : ""}
                          </span>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                    </>
                  ) : null}
                  <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {share !== null
                      ? formatPercent(share, { maximumFractionDigits: 1 })
                      : "—"}
                  </TableCell>
                  <TableCell className="text-right">
                    <Row gap="xs" justify="end">
                      {canDrill ? (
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
                      {isGap && s.drillFilter ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs text-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            onReviewGap(s);
                          }}
                        >
                          Review ›
                        </Button>
                      ) : s.drillFilter ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            onInspect(s);
                          }}
                        >
                          Inspect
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
    </SunroomSheet>
  );
}

/** Inline split-ledger inspector listing matching Expense rows behind a clicked bar/slice. */
function SpendingLedgerInspector({
  selection,
  onClose,
  onOpenFullLedger,
}: {
  selection: InspectorSelection;
  onClose: () => void;
  onOpenFullLedger: () => void;
}) {
  const filters = useMemo(
    () => buildTypedExpenseFilters(selection),
    [selection],
  );

  const query = useQuery(
    expenseList.queryOptions({
      pagination: { pageIndex: 0, pageSize: 20 },
      sort: [{ orderBy: "date", direction: "desc" }],
      filters,
    }),
  );

  const items = query.data?.items ?? [];
  const totalCount = query.data?.meta.totalCount ?? null;

  return (
    <SunroomSheet className="border-foreground/15 p-4">
      <Row justify="between" align="center" className="mb-3 flex-wrap gap-2">
        <Row gap="xs" align="center">
          <ChartSwatch color={selection.colorToken} />
          <span className="text-sm font-semibold text-foreground-strong">
            {selection.emoji ? `${selection.emoji} ` : ""}
            {selection.label}
          </span>
          <span className="font-mono text-xs text-muted-foreground">
            ({formatHumanDateRange(selection.dateFrom, selection.dateTo)})
          </span>
          {selection.totalCents !== null ? (
            <Badge variant="secondary" className="font-mono">
              {formatPlotValue(selection.totalCents, "currency_cents")}
            </Badge>
          ) : null}
        </Row>
        <Row gap="xs">
          <Button size="sm" variant="secondary" onClick={onOpenFullLedger}>
            Open full Ledger →
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </Row>
      </Row>

      {query.error ? (
        <p className="py-3 text-xs text-destructive">
          Could not load matching expenses:{" "}
          {query.error instanceof Error ? query.error.message : "Unknown error"}
        </p>
      ) : query.isLoading ? (
        <Skeleton className="h-[140px] w-full" />
      ) : items.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted-foreground">
          No individual expense rows matched this filter directly.
        </p>
      ) : (
        <Stack gap="xs">
          <div className="max-h-[300px] overflow-auto rounded-well border border-hairline">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Expense</TableHead>
                  <TableHead>Vendor</TableHead>
                  <TableHead className="text-right">Row cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-mono text-xs whitespace-nowrap text-muted-foreground">
                      {row.date ?? "—"}
                    </TableCell>
                    <TableCell>
                      <EntityRefLink
                        entity="expense"
                        id={row.id}
                        name={row.name}
                      />
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {row.vendorId ? (
                        <EntityRefLink entity="vendor" id={row.vendorId} />
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {row.cost !== null && row.cost !== undefined
                        ? formatCurrency(row.cost)
                        : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-xs text-muted-foreground">
            Showing {items.length}
            {totalCount !== null ? ` of ${formatCount(totalCount)}` : ""}{" "}
            matching expenses · split expenses show full row cost while chart
            bars reflect attributed category share.
          </p>
        </Stack>
      )}
    </SunroomSheet>
  );
}
