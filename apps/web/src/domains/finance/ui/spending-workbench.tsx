import type { SpendingCategoryShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotCompareMode,
  PlotGranularity,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import {
  expenseFiltersSchema,
  type ExpenseFilters,
} from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { MoneyFlowSankey } from "~/domains/expense/ui/charts/money-flow-sankey";
import { FinanceAnomalies } from "~/domains/finance/ui/finance-anomalies";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
} from "~/domains/plot/ui/plot-canvas";
import {
  buildExploreSearch,
  formatPlotDelta,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityListFor } from "~/entity/entity-list-query";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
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

function QueryErrorSheet({ label, error }: { label: string; error: unknown }) {
  return (
    <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
      Could not load {label}:{" "}
      {error instanceof Error ? error.message : "Unknown error"}
    </SunroomSheet>
  );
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
  return (
    <SunroomSheet className="p-4">
      <Row justify="between" align="center" className="flex-wrap gap-3">
        <Row gap="xs" align="center" className="flex-wrap">
          <div className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs">
            {RANGE_PRESETS.map((r) => {
              const targetFrom =
                r.id === "ytd"
                  ? `${today.slice(0, 4)}-01-01`
                  : householdDaysAgo(r.days - 1);
              const active = dateFrom === targetFrom && dateTo === today;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() =>
                    onSearchChange({
                      ...search,
                      from: targetFrom,
                      to: today,
                      granularity: r.granularity,
                    })
                  }
                  className={cn(
                    "rounded-[5px] px-2.5 py-1 font-medium transition-colors",
                    active
                      ? "bg-card text-foreground-strong shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {r.label}
                </button>
              );
            })}
          </div>

          <div className="w-[144px]">
            <DatePickerInput
              value={dateFrom}
              onChange={(val) =>
                val && onSearchChange({ ...search, from: val })
              }
              placeholder="From"
            />
          </div>
          <span className="text-xs text-muted-foreground">→</span>
          <div className="w-[144px]">
            <DatePickerInput
              value={dateTo}
              onChange={(val) => val && onSearchChange({ ...search, to: val })}
              placeholder="To"
            />
          </div>
        </Row>

        <Row gap="xs" align="center" className="flex-wrap">
          <div className="inline-flex rounded-well border border-hairline bg-well p-0.5 text-xs">
            {(["month", "week", "day"] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => onSearchChange({ ...search, granularity: g })}
                className={cn(
                  "rounded-[5px] px-2 py-0.5 font-medium capitalize transition-colors",
                  granularity === g
                    ? "bg-card text-foreground-strong shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {g}
              </button>
            ))}
          </div>

          <div className="w-[144px]">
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

          <Link
            to="/explore"
            search={buildExploreSearch(
              parentCode
                ? {
                    from: dateFrom,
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
                    from: dateFrom,
                    to: dateTo,
                    granularity,
                    compare,
                  },
            )}
            className={buttonVariants({ size: "sm", variant: "secondary" })}
          >
            Open in Explore →
          </Link>
        </Row>
      </Row>

      {parentCode ? (
        <Row
          gap="xs"
          align="center"
          className="mt-3 border-t border-hairline-soft pt-2.5 text-xs"
        >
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
    </SunroomSheet>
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
  const [inspector, setInspector] = useState<InspectorSelection | null>(null);

  const today = householdLocalDate();
  const dateTo = search.to ?? today;
  const dateFrom = search.from ?? householdDaysAgo(364);
  const granularity: PlotGranularity = search.granularity ?? "month";
  const compare: PlotCompareMode = search.compare ?? "previous_period";
  const activeTab = search.tab ?? "categories";
  const parentCode = search.parent as SpendingCategoryShortcode | undefined;

  // Primary category-over-time + total summary query
  const heroQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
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

  // Secondary tab queries (only enabled when that tab is active!)
  const vendorsQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      series: [
        {
          seriesKey: "ven",
          metric: "spending_net",
          groupBy: "vendor",
          topN: 8,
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
    from = dateFrom,
    to = dateTo,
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
    const clamped = clampBucketRange(bucket, dateFrom, dateTo);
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
      dateFrom,
      dateTo,
      future: false,
      ...(parentCode
        ? { spendingCategoryId: parentCode, includeSubSpendingCategories: true }
        : {}),
    }),
    [dateFrom, dateTo, parentCode],
  );

  return (
    <Stack gap="md">
      {/* Control bar */}
      <SpendingControlBar
        search={search}
        onSearchChange={onSearchChange}
        today={today}
        dateFrom={dateFrom}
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

      {/* 4-card KPI strip */}
      <SpendingKpiStrip
        netCents={netCents}
        compareNetCents={compareNetCents}
        grossCents={grossCents}
        creditsCents={creditsCents}
        expenseCount={expenseCount}
        unpricedCount={unpricedCount}
        compare={compare}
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
        <TabsList variant="line" aria-label="Spending views">
          <TabsTrigger value="categories">Categories over time</TabsTrigger>
          <TabsTrigger value="vendors">Vendors</TabsTrigger>
          <TabsTrigger value="ytd">YTD pace</TabsTrigger>
          <TabsTrigger value="distribution">Distribution</TabsTrigger>
          <TabsTrigger value="flow">Money flow</TabsTrigger>
          <TabsTrigger value="anomalies">Anomalies</TabsTrigger>
        </TabsList>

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
                subtitle={`Signed stacked bars + net total line · click any bar to inspect underlying expenses${
                  heroQuery.data?.compareRange
                    ? ` · comparing vs ${heroQuery.data.compareRange.dateFrom}–${heroQuery.data.compareRange.dateTo}`
                    : ""
                }`}
                height={360}
                breakdownMode={breakdownMode}
                onBreakdownModeChange={setBreakdownMode}
                showNetLine
                onSeriesClick={({ series, bucketIndex }) =>
                  handleInspectSeries(series, bucketIndex)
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
              />
            ) : null}
          </Stack>
        </TabsContent>

        {/* 2. Vendors */}
        <TabsContent value="vendors" className="mt-4">
          {vendorsQuery.error ? (
            <QueryErrorSheet
              label="vendor spending"
              error={vendorsQuery.error}
            />
          ) : vendorsQuery.isLoading && !vendorsQuery.data ? (
            <Skeleton className="rounded-card h-[360px] w-full" />
          ) : vendorsQuery.data ? (
            <PlotCanvas
              data={vendorsQuery.data}
              layout="breakdown"
              title="Top vendors over time"
              subtitle="Net spend by vendor (top-8 + Other) · click to open in Ledger"
              height={360}
              showNetLine
              onSeriesClick={({ series, bucketIndex }) => {
                if (!series.drillFilter) return;
                const bucket =
                  bucketIndex !== null
                    ? vendorsQuery.data?.buckets[bucketIndex]
                    : undefined;
                const clamped = clampBucketRange(bucket, dateFrom, dateTo);
                openLedger(
                  mergeParentFilter(series.drillFilter),
                  clamped.from,
                  clamped.to,
                );
              }}
              csvFilename={`cubby-spending-vendors-${dateFrom}-${dateTo}.csv`}
            />
          ) : null}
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
          <Stack gap="md">
            <div className="grid gap-4 lg:grid-cols-2">
              {heroQuery.error ? (
                <QueryErrorSheet
                  label="category distribution"
                  error={heroQuery.error}
                />
              ) : categoryPlotData ? (
                <PlotCanvas
                  data={categoryPlotData}
                  layout="donut"
                  title="Category share"
                  subtitle="Share of positive net spending · click a slice to inspect"
                  height={340}
                  onSeriesClick={({ series }) =>
                    handleInspectSeries(series, null)
                  }
                />
              ) : (
                <Skeleton className="rounded-card h-[340px] w-full" />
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
                  subtitle="Materials, tools, and services · click a slice to open in Ledger"
                  height={340}
                  onSeriesClick={({ series }) =>
                    series.drillFilter &&
                    openLedger(mergeParentFilter(series.drillFilter))
                  }
                />
              ) : (
                <Skeleton className="rounded-card h-[340px] w-full" />
              )}
            </div>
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
          </Stack>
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

/** 4-card spending KPI summary strip. */
function SpendingKpiStrip({
  netCents,
  compareNetCents,
  grossCents,
  creditsCents,
  expenseCount,
  unpricedCount,
  compare,
}: {
  netCents: number | null;
  compareNetCents: number | null;
  grossCents: number | null;
  creditsCents: number | null;
  expenseCount: number;
  unpricedCount: number;
  compare: PlotCompareMode;
}) {
  const netDelta = formatPlotDelta(netCents, compareNetCents, "currency_cents");
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <SunroomSheet className="p-4">
        <div className="text-xs text-muted-foreground">Net spend</div>
        <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
          {formatPlotValue(netCents, "currency_cents")}
        </div>
        {netDelta ? (
          <div className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
            {netDelta.text}
            {netDelta.pctText ? ` (${netDelta.pctText})` : ""} vs{" "}
            {compare === "prior_year" ? "prior yr" : "prior"}
          </div>
        ) : (
          <div className="mt-0.5 text-xs text-muted-foreground">
            Settled net across {expenseCount} expenses
          </div>
        )}
      </SunroomSheet>

      <SunroomSheet className="p-4">
        <div className="text-xs text-muted-foreground">Gross spend</div>
        <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
          {formatPlotValue(grossCents, "currency_cents")}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          Positive charges before credits
        </div>
      </SunroomSheet>

      <SunroomSheet className="p-4">
        <div className="text-xs text-muted-foreground">
          Credits &amp; refunds
        </div>
        <div className="mt-1 font-mono text-2xl font-semibold text-positive tabular-nums">
          {creditsCents !== null && creditsCents > 0
            ? `−${formatPlotValue(creditsCents, "currency_cents")}`
            : formatPlotValue(creditsCents ?? 0, "currency_cents")}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          Returns, rebates, adjustments
        </div>
      </SunroomSheet>

      <SunroomSheet className="p-4">
        <div className="text-xs text-muted-foreground">Coverage &amp; gaps</div>
        <div className="mt-1 font-mono text-2xl font-semibold text-foreground-strong tabular-nums">
          {expenseCount}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {unpricedCount > 0 ? (
            <span className="text-destructive">
              {unpricedCount} unpriced lines
            </span>
          ) : (
            "All lines priced"
          )}
        </div>
      </SunroomSheet>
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
}: {
  series: readonly PlotSeriesOut[];
  compare: PlotCompareMode;
  positiveDenominator: number;
  isSubcategoryView: boolean;
  onDrill: (s: PlotSeriesOut) => void;
  onInspect: (s: PlotSeriesOut) => void;
}) {
  return (
    <SunroomSheet className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground-strong">
            {isSubcategoryView ? "Subcategory breakdown" : "Category breakdown"}
          </h3>
          <p className="text-xs text-muted-foreground">
            Top-7 ranked by magnitude across the full window · unresolved gaps
            stay separate from Other
          </p>
        </div>
      </div>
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
            return (
              <TableRow key={s.id}>
                <TableCell>
                  <Row gap="xs" align="center">
                    <ChartSwatch
                      color={s.colorToken}
                      pattern={s.pattern ?? undefined}
                    />
                    <span className="font-medium text-foreground-strong">
                      {s.emoji ? `${s.emoji} ${s.label}` : s.label}
                    </span>
                    {s.pattern === "hatch" ? (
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
                        onClick={() => onDrill(s)}
                      >
                        Subcategories
                      </Button>
                    ) : null}
                    {s.drillFilter ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-xs"
                        onClick={() => onInspect(s)}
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
            ({selection.dateFrom} – {selection.dateTo})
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
            {totalCount !== null ? ` of ${totalCount}` : ""} matching expenses ·
            split expenses show full row cost while chart bars reflect
            attributed category share.
          </p>
        </Stack>
      )}
    </SunroomSheet>
  );
}
