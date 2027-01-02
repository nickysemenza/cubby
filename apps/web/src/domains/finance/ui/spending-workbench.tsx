import type { SpendingCategoryShortcode } from "@cubby/schemas/identifiers";
import type { ContributionRole } from "@cubby/schemas/ledger-party";
import type {
  PlotBucket,
  PlotCompareMode,
  PlotGranularity,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSeriesRequest,
  PlotSparklinesOutput,
} from "@cubby/schemas/plot";
import type { ExpenseFlowSankeyInput } from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";

import { MoneyFlowSankey } from "~/domains/expense/ui/charts/money-flow-sankey";
import { SuggestedSpendNote } from "~/domains/expense/ui/suggested-spend";
import { FinanceAnomalies } from "~/domains/finance/ui/finance-anomalies";
import { householdPulseQueryOptions } from "~/domains/home/ui/household-pulse";
import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
} from "~/domains/plot/ui/analytics-chrome";
import {
  PlotCanvas,
  type BreakdownDisplayMode,
  type PlotInspectTarget,
} from "~/domains/plot/ui/plot-canvas";
import {
  PlotEvidenceInspector,
  PlotEvidenceSlice,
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
  SeriesCompareNote,
  seriesSuggestedText,
} from "~/domains/plot/ui/plot-legend";
import {
  useAnalyticsWindow,
  type AnalyticsWindow,
} from "~/domains/plot/ui/use-analytics-window";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import {
  resolvePartyColorVar,
  resolvePlotSeriesStyle,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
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
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- clickable category rows with stopPropagation drill/inspect controls
  Table,
  TableBody,
  TableCell,
  TableFooter,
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
  buildSpendingParties,
  describeAttributionScope,
  SpendingAttributionBar,
  SpendingAttributionRibbon,
  type SpendingPartySummary,
} from "./spending-attribution-bar";
import { SpendingAttributionMatrix } from "./spending-attribution-matrix";
import {
  summarizeDailyExtremes,
  summarizeSpendingTakeaway,
} from "./spending-insights";
import { SpendingPaymentSummary } from "./spending-payment-summary";
import {
  parsePartySearch,
  serializePartySearch,
  type SpendingSearch,
} from "./spending-search";
import { SparkTrend, useSparklines } from "./spending-sparks";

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
  attributionFilters,
}: {
  search: SpendingSearch;
  onSearchChange: (next: SpendingSearch) => void;
  analyticsWindow: AnalyticsWindow;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  parentCode: SpendingCategoryShortcode | undefined;
  onClearParent: () => void;
  attributionFilters: PlotSeriesRequest["filters"];
}) {
  const { storedFrom, dateTo, isAllTime } = analyticsWindow;
  const hasCustomFilters = Boolean(
    parentCode || attributionFilters || search.split === "party",
  );
  const exploreSearch = useMemo(
    () =>
      buildExploreSearch({
        preset: hasCustomFilters ? undefined : "finance-spending-by-category",
        from: storedFrom,
        to: isAllTime ? undefined : dateTo,
        granularity,
        compare,
        layout: hasCustomFilters ? "breakdown" : undefined,
        series: hasCustomFilters
          ? [
              {
                metric: "expense.spending_net",
                groupBy:
                  search.split === "party"
                    ? search.role === "funder"
                      ? "funder"
                      : "beneficiary"
                    : "spendingCategory",
                topN: 7,
                filters: {
                  ...attributionFilters,
                  ...(parentCode ? { spendingCategoryParent: parentCode } : {}),
                },
              },
            ]
          : undefined,
      }),
    [
      attributionFilters,
      compare,
      dateTo,
      granularity,
      hasCustomFilters,
      isAllTime,
      parentCode,
      search.role,
      search.split,
      storedFrom,
    ],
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

const isInitialLoading = (query: { isLoading: boolean; data: unknown }) =>
  query.isLoading && !query.data;

function buildExpensesKpiContext(
  unpricedCount: number,
  hasTotalSeries: boolean,
  onReviewUnpriced?: () => void,
): ReactNode {
  if (unpricedCount <= 0) {
    return hasTotalSeries ? "All lines priced" : "Settled expense lines";
  }
  if (onReviewUnpriced) {
    return (
      <button
        type="button"
        onClick={onReviewUnpriced}
        className="text-left font-medium text-warning-ink hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {formatCount(unpricedCount)} unpriced · Review ›
      </button>
    );
  }
  return (
    <span className="font-medium text-warning-ink">
      {formatCount(unpricedCount)} unpriced
    </span>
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
  onReviewUnpriced?: () => void;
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
            polarity={netDelta ? undefined : "expense"}
            color={
              netDelta?.direction === "down"
                ? "var(--positive)"
                : netDelta?.direction === "up"
                  ? "var(--destructive)"
                  : "var(--chart-1)"
            }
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
          className="text-left focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <span className="text-muted-foreground">Positive charges · </span>
          <span className="text-link hover:underline">Open ›</span>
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
        : formatPlotValue(creditsCents, "currency_cents"),
      money: true,
      tone: hasCredits ? "positive" : undefined,
      context: hasCredits ? (
        <button
          type="button"
          onClick={onInspectCredits}
          className="text-left focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {refundRate !== null ? (
            <>
              <span className="text-muted-foreground">
                {formatPercent(refundRate, { maximumFractionDigits: 1 })} of
                gross ·{" "}
              </span>
              <span className="text-link hover:underline">Credits ›</span>
            </>
          ) : (
            <span className="text-link hover:underline">
              Credit contributions ›
            </span>
          )}
        </button>
      ) : (
        "Returns, rebates, adjustments"
      ),
    },
    {
      id: "expenses",
      label: "Expenses",
      icon: NumberIcon,
      value: totalSeries ? formatCount(expenseCount) : "—",
      tone: unpricedCount > 0 ? "warning" : undefined,
      context: buildExpensesKpiContext(
        unpricedCount,
        totalSeries !== null,
        onReviewUnpriced,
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
  unmatchedSpending,
  hasPartialBucket,
  unpricedCount,
}: {
  isLoading: boolean;
  takeaway: string;
  dateFrom: string;
  dateTo: string;
  importedThrough: string | null | undefined;
  unmatchedSpending: PlotQueryOutput["unmatchedSpending"];
  hasPartialBucket: boolean;
  unpricedCount: number;
}) {
  return (
    <div className="space-y-1.5 border-b border-border pb-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        {isLoading ? (
          <LoadingLine label="Loading spending summary…" />
        ) : (
          <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground-strong">
            {takeaway}
          </h2>
        )}
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatHumanDateRange(dateFrom, dateTo)}
        </span>
      </div>
      <p className="my-0 text-xs text-muted-foreground">
        By order date ·{" "}
        {importedThrough
          ? `Bank imports through ${formatCalendarDay(importedThrough, "dateShort")}`
          : "Import coverage unknown"}
        {hasPartialBucket ? " · latest period is partial" : ""}
        {unpricedCount > 0
          ? ` · ${formatCount(unpricedCount)} unpriced excluded`
          : ""}
      </p>
      {unmatchedSpending && unmatchedSpending.count > 0 && (
        <p className="my-0 text-xs text-muted-foreground">
          {formatCount(unmatchedSpending.count)} unmatched bank{" "}
          {unmatchedSpending.count === 1 ? "transaction" : "transactions"} ·{" "}
          {formatCentsProse(unmatchedSpending.netCents)} net · excluded from
          spending
        </p>
      )}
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
            Grouped by the dates recorded on expense lines, in household USD.{" "}
            {importedThrough
              ? `Latest recorded import horizon: ${formatCalendarDay(importedThrough, "dateShort")}.`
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

function buildSpendingScopeFilters(params: {
  role: ContributionRole;
  selectedParties: readonly string[];
  effectiveHouseholdSplit: boolean;
  parentCode: SpendingCategoryShortcode | undefined;
}) {
  const { role, selectedParties, effectiveHouseholdSplit, parentCode } = params;
  const attribution: NonNullable<PlotSeriesRequest["filters"]> = {};
  if (role === "funder") attribution.attributionRole = "funder";
  if (selectedParties.length > 0) {
    if (role === "funder") attribution.funders = [...selectedParties];
    else attribution.beneficiaries = [...selectedParties];
  }
  if (effectiveHouseholdSplit) attribution.effectiveHouseholdSplit = true;
  const attributionFilters =
    Object.keys(attribution).length > 0 ? attribution : undefined;

  const categoryFilters: PlotSeriesRequest["filters"] =
    parentCode || attributionFilters
      ? {
          ...attributionFilters,
          ...(parentCode ? { spendingCategoryParent: parentCode } : {}),
        }
      : undefined;

  const scopeFilters: PlotSeriesRequest["filters"] =
    parentCode || attributionFilters
      ? {
          ...attributionFilters,
          ...(parentCode ? { spendingCategory: parentCode } : {}),
        }
      : undefined;

  const roster: NonNullable<PlotSeriesRequest["filters"]> = {};
  if (parentCode) roster.spendingCategory = parentCode;
  if (effectiveHouseholdSplit) roster.effectiveHouseholdSplit = true;
  const rosterScopeFilters =
    Object.keys(roster).length > 0 ? roster : undefined;

  const anomaliesInput =
    selectedParties.length > 0 || effectiveHouseholdSplit || role === "funder"
      ? {
          attributionRole: role,
          ...(selectedParties.length > 0
            ? { attributionParties: [...selectedParties] }
            : {}),
          ...(effectiveHouseholdSplit ? { effectiveHouseholdSplit: true } : {}),
        }
      : undefined;

  return {
    attributionFilters,
    categoryFilters,
    scopeFilters,
    rosterScopeFilters,
    anomaliesInput,
  };
}

interface SpendingWorkbenchQueryArgs {
  dateFrom: string;
  dateTo: string;
  today: string;
  granularity: PlotGranularity;
  compare: PlotCompareMode;
  isAllTime: boolean;
  activeTab: NonNullable<SpendingSearch["tab"]>;
  splitMode: "dimension" | "party";
  categoryTableLens: "matrix" | "trend";
  partyDimension: "beneficiary" | "funder";
  categoryFilters: PlotSeriesRequest["filters"];
  scopeFilters: PlotSeriesRequest["filters"];
  rosterScopeFilters: PlotSeriesRequest["filters"];
}

function useSpendingWorkbenchQueries({
  dateFrom,
  dateTo,
  today,
  granularity,
  compare,
  isAllTime,
  activeTab,
  splitMode,
  categoryTableLens,
  partyDimension,
  categoryFilters,
  scopeFilters,
  rosterScopeFilters,
}: SpendingWorkbenchQueryArgs) {
  const trimLeadingEmpty = isAllTime || undefined;
  const partySplitEnabled =
    splitMode === "party" &&
    (activeTab === "categories" ||
      activeTab === "vendors" ||
      activeTab === "projects");

  // One grouped request: its breakdown draws the chart, its `rollup` carries
  // net/gross/credits/unpriced totals and the prior-period baseline.
  const heroQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty,
      includeUnmatchedSpending: categoryFilters ? undefined : true,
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

  // Unfiltered-by-party breakdown powers party pill totals, the summary ribbon,
  // authoritative matrix column totals (including collapsed Other rows), and
  // the Distribution attribution donut.
  const partyTotalsQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty,
      exactPivot: true,
      series: [
        {
          seriesKey: "party_all",
          metric: "expense.spending_net",
          groupBy: partyDimension,
          filters: rosterScopeFilters,
        },
      ],
    }),
    placeholderData: (prev) => prev,
  });

  // Filtered-by-party time series when "Split by Person" is active on charts.
  const partySplitQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty,
      series: [
        {
          seriesKey: "party_split",
          metric: "expense.spending_net",
          groupBy: partyDimension,
          topN: 10,
          filters: scopeFilters,
        },
      ],
    }),
    enabled: partySplitEnabled,
    placeholderData: (prev) => prev,
  });

  // 2D Category × Attribution matrix for the Categories tab.
  const categoryMatrixQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty,
      series: [
        {
          seriesKey: "cat_matrix",
          metric: "expense.spending_net",
          dimensions: ["spendingCategory", partyDimension],
          topN: 10,
          filters: categoryFilters,
        },
      ],
    }),
    enabled: activeTab === "categories" && categoryTableLens === "matrix",
    placeholderData: (prev) => prev,
  });

  // Vendors tab: topN=12 powers both the ranked table and Top-7 over time.
  const vendorsQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare,
      trimLeadingEmpty,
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

  const vendorMatrixQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty,
      series: [
        {
          seriesKey: "ven_matrix",
          metric: "expense.spending_net",
          dimensions: ["vendor", partyDimension],
          topN: 10,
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
      trimLeadingEmpty,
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

  const projectMatrixQuery = useQuery({
    ...plot.query.queryOptions({
      dateFrom,
      dateTo,
      granularity,
      compare: "none",
      trimLeadingEmpty,
      series: [
        {
          seriesKey: "prj_matrix",
          metric: "expense.spending_net",
          dimensions: ["project", partyDimension],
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
      compare: splitMode === "party" ? "none" : "prior_year",
      series: [
        {
          seriesKey: "cum",
          metric: "expense.spending_cumulative",
          ...(splitMode === "party"
            ? { groupBy: partyDimension, topN: 6 }
            : {}),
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
      trimLeadingEmpty,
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

  return {
    heroQuery,
    partyTotalsQuery,
    partySplitQuery,
    categoryMatrixQuery,
    vendorsQuery,
    vendorMatrixQuery,
    projectsQuery,
    projectMatrixQuery,
    ytdQuery,
    costTypeQuery,
    importedThrough,
    dailyQuery,
  };
}

type SpendingChartQuery = Pick<
  ReturnType<typeof useSpendingWorkbenchQueries>["heroQuery"],
  "data" | "error" | "isLoading"
>;

function spendingHeroChart(
  splitMode: SpendingSearch["split"],
  categories: SpendingChartQuery,
  people: SpendingChartQuery,
) {
  return splitMode === "party"
    ? {
        data: people.data ?? categories.data,
        error: people.error ?? categories.error,
        isLoading: people.isLoading && !people.data,
      }
    : {
        data: categories.data,
        error: categories.error,
        isLoading: categories.isLoading && !categories.data,
      };
}

function canDrillIntoSpendingCategory(
  s: PlotSeriesOut,
  parentCode: SpendingCategoryShortcode | undefined,
): boolean {
  if (parentCode) return false;
  const catSegment =
    s.path?.find((seg) => seg.dimension === "spendingCategory") ?? null;
  if (catSegment) {
    // Depth-1 matrix rows arrive as `role: "rollup"` prefix rollups while 1D
    // rows and depth-2 matrix cells arrive as `role: "named"`. Exclude
    // synthetic/unresolved buckets (`__other__`, `uncategorized`, `unclassified`).
    return (
      (s.role === "named" || (s.role === "rollup" && s.path?.length === 1)) &&
      !catSegment.key.startsWith("__") &&
      catSegment.key !== "uncategorized" &&
      catSegment.key !== "unclassified"
    );
  }
  if (s.role !== "named") return false;
  return s.requestId === CATEGORY_REQUEST && s.breakdownKey !== null;
}

function buildAuthoritativePartyTotals(
  partyTotalsData: PlotQueryOutput | undefined,
): Map<string, number> | undefined {
  const totals = new Map<string, number>();
  for (const s of splitRollupSeries(partyTotalsData?.series ?? []).plotted) {
    if (s.breakdownKey && s.role !== "other") {
      totals.set(s.breakdownKey, s.total ?? 0);
    }
  }
  return totals.size > 0 ? totals : undefined;
}

function buildDailySpendingInspectTarget(
  data: PlotQueryOutput | undefined,
  date: string,
  sign?: "credits",
): PlotInspectTarget | null {
  const baseSeries = data?.series[0];
  if (!data || !baseSeries) return null;
  const bucketIndex = data.buckets.findIndex((b) => b.key === date);
  if (bucketIndex < 0) return null;
  const series: PlotSeriesOut =
    sign === "credits"
      ? {
          ...baseSeries,
          metric: "expense.spending_credits",
          label: "Credits & refunds",
          drill: null,
        }
      : baseSeries;
  return {
    series,
    bucketIndex,
    bucket: data.buckets[bucketIndex] ?? null,
    value: series.values[bucketIndex] ?? null,
    buckets: data.buckets,
  };
}

function SpendingEntityMatrixTab({
  kind,
  driversQuery,
  matrixQuery,
  partySplitData,
  splitMode,
  splitToggle,
  dateFrom,
  dateTo,
  parentCode,
  role,
  selectedParties,
  effectiveHouseholdSplit,
  scopeFilters,
  scopeLabel,
  parties,
  authoritativePartyTotals,
  onInspectIn,
  onInspectSeries,
  onSoloParty,
}: {
  kind: "vendors" | "projects";
  driversQuery: {
    data: PlotQueryOutput | undefined;
    error: Error | null;
    isLoading: boolean;
    refetch: () => Promise<unknown>;
  };
  matrixQuery: Parameters<typeof AttributionMatrixWithSlice>[0]["query"];
  partySplitData: PlotQueryOutput | undefined;
  splitMode: "dimension" | "party";
  splitToggle: ReactNode;
  dateFrom: string;
  dateTo: string;
  parentCode: SpendingCategoryShortcode | undefined;
  role: ContributionRole;
  selectedParties: readonly string[];
  effectiveHouseholdSplit: boolean;
  scopeFilters: PlotSeriesRequest["filters"];
  scopeLabel: string | undefined;
  parties: readonly SpendingPartySummary[];
  authoritativePartyTotals: ReadonlyMap<string, number> | undefined;
  onInspectIn: (
    data: PlotQueryOutput | undefined,
    overrideFilters?: PlotSeriesRequest["filters"],
  ) => (target: PlotInspectTarget) => void;
  onInspectSeries: (
    s: PlotSeriesOut,
    data?: PlotQueryOutput,
    overrideFilters?: PlotSeriesRequest["filters"],
  ) => void;
  onSoloParty: (key: string) => void;
}) {
  const isVendors = kind === "vendors";
  const scopePrefix = isVendors ? "vendor" : "project";
  const roleTitle = role === "funder" ? "Funder" : "Attribution";

  return (
    <Stack gap="md">
      <EntityDriversPanel
        error={driversQuery.error}
        onRetry={() => void driversQuery.refetch()}
        isLoading={driversQuery.isLoading}
        data={driversQuery.data}
        partyData={splitMode === "party" ? partySplitData : undefined}
        headerControls={splitToggle}
        csvFilename={`cubby-spending-${kind}-${dateFrom}-${dateTo}.csv`}
        onInspect={onInspectIn(
          splitMode === "party"
            ? (partySplitData ?? driversQuery.data)
            : driversQuery.data,
          scopeFilters,
        )}
        onInspectSeries={(s) =>
          onInspectSeries(s, driversQuery.data, scopeFilters)
        }
        errorLabel={isVendors ? "vendor spending" : "project spending"}
        eyebrow={isVendors ? "Top vendors" : "Project spend drivers"}
        meta={
          isVendors
            ? "Ranked by net spend · click a vendor to inspect"
            : "Allocated net spend by project · non-project spend stays separate"
        }
        rowsLabel={isVendors ? "Top vendors" : "Projects by net spend"}
        listLabel={
          isVendors ? "Top vendors by net spend" : "Projects by net spend"
        }
        partyTitle={
          isVendors
            ? "Vendor spend over time by person & household"
            : "Project spend over time by person & household"
        }
        seriesTitle={(count) =>
          isVendors
            ? `Top ${count} vendors over time`
            : `Top ${count} projects over time`
        }
        plotSubtitle={
          isVendors
            ? "Click any bar to inspect matching expenses"
            : "Click any bar to inspect allocated project expenses"
        }
        otherCountLabel={
          isVendors
            ? (other, count) =>
                count > 0 ? `${formatCount(count)} other vendors` : other.label
            : undefined
        }
        showOmittedFootnote={isVendors}
      />
      <AttributionMatrixWithSlice
        scopeKey={`${scopePrefix}:${dateFrom}:${dateTo}:${parentCode ?? ""}:${role}:${selectedParties.join(",")}:${effectiveHouseholdSplit}`}
        requestFilters={scopeFilters}
        scopeLabel={scopeLabel}
        title={`${isVendors ? "Vendor" : "Project"} × ${roleTitle} matrix`}
        subtitle={
          isVendors
            ? "Top vendors broken down by party · click any cell to inspect expenses below"
            : "Allocated project spend broken down by party · click any cell to inspect expenses below"
        }
        rowLabel={isVendors ? "Vendor" : "Project"}
        query={matrixQuery}
        parties={parties}
        selectedParties={selectedParties}
        effectiveHouseholdSplit={effectiveHouseholdSplit}
        authoritativePartyTotals={authoritativePartyTotals}
        onInspectInDrawer={(s, queryData) =>
          onInspectSeries(s, queryData, scopeFilters)
        }
        onSoloParty={onSoloParty}
      />
    </Stack>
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
  const [categoryTableLens, setCategoryTableLens] = useState<
    "matrix" | "trend"
  >("matrix");
  const evidence = usePlotEvidence();
  const partyRoster = useEntityOptions("ledgerParty", { include: ["kind"] });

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
  const role: ContributionRole = search.role ?? "beneficiary";
  const partyDimension = role === "funder" ? "funder" : "beneficiary";
  const selectedParties = useMemo(
    () => parsePartySearch(search.parties),
    [search.parties],
  );
  const effectiveHouseholdSplit = Boolean(search.effective);
  const splitMode = search.split ?? "dimension";

  const {
    attributionFilters,
    categoryFilters,
    scopeFilters,
    rosterScopeFilters,
    anomaliesInput,
  } = useMemo(
    () =>
      buildSpendingScopeFilters({
        role,
        selectedParties,
        effectiveHouseholdSplit,
        parentCode,
      }),
    [effectiveHouseholdSplit, parentCode, role, selectedParties],
  );

  const {
    heroQuery,
    partyTotalsQuery,
    partySplitQuery,
    categoryMatrixQuery,
    vendorsQuery,
    vendorMatrixQuery,
    projectsQuery,
    projectMatrixQuery,
    ytdQuery,
    costTypeQuery,
    importedThrough,
    dailyQuery,
  } = useSpendingWorkbenchQueries({
    dateFrom,
    dateTo,
    today,
    granularity,
    compare,
    isAllTime,
    activeTab,
    splitMode,
    categoryTableLens,
    partyDimension,
    categoryFilters,
    scopeFilters,
    rosterScopeFilters,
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

  const parties = useMemo(
    () =>
      buildSpendingParties({
        roster: partyRoster.items,
        partySeries: splitRollupSeries(partyTotalsQuery.data?.series ?? [])
          .plotted,
        effectiveHouseholdSplit,
      }),
    [effectiveHouseholdSplit, partyRoster.items, partyTotalsQuery.data],
  );

  // Authoritative per-party window totals across all categories/vendors/projects
  // (including collapsed `Other` rows) so matrix column footers match grand totals.
  const authoritativePartyTotals = useMemo(
    () => buildAuthoritativePartyTotals(partyTotalsQuery.data),
    [partyTotalsQuery.data],
  );

  const attributionLabel = useMemo(
    () =>
      describeAttributionScope({
        role,
        selectedKeys: selectedParties,
        parties,
        effectiveHouseholdSplit,
      }),
    [effectiveHouseholdSplit, parties, role, selectedParties],
  );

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
    enabled: activeTab === "categories" && categoryTableLens === "trend",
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

  const updateSelectedParties = (
    nextKeys: string[],
    nextEffective?: boolean,
  ) => {
    evidence.close();
    onSearchChange({
      ...search,
      parties: serializePartySearch(nextKeys),
      ...(nextEffective !== undefined
        ? { effective: nextEffective || undefined }
        : {}),
    });
  };

  const handleRibbonPartyClick = (
    party: SpendingPartySummary,
    solo: boolean,
  ) => {
    if (solo || selectedParties.length === 0) {
      updateSelectedParties([party.key]);
      return;
    }
    const next = new Set(selectedParties);
    if (next.has(party.key)) next.delete(party.key);
    else next.add(party.key);
    updateSelectedParties([...next]);
  };

  const soloPartyKey = (key: string) => {
    const isAlreadySolo =
      selectedParties.length === 1 && selectedParties[0] === key;
    updateSelectedParties(isAlreadySolo ? [] : [key]);
  };

  const hasAttributionScope =
    selectedParties.length > 0 || effectiveHouseholdSplit;

  /** Expense ledger deep link (only used when no derived attribution scope is active). */
  const openLedger = (filter: Record<string, string>) => {
    const scoped: Record<string, string> = {
      ...filter,
      ...(parentCode && !filter.spendingCategory
        ? {
            spendingCategory: parentCode,
            includeSubSpendingCategories: "true",
          }
        : {}),
    };
    void navigate({
      to: "/finance/expenses",
      search: {
        // Household spend: with no other filter, open on everyone, not Mine.
        filters: "none",
        dateFrom: displayedDateFrom,
        dateTo: displayedDateTo,
        ...scoped,
        view: "table",
      },
    });
  };

  const inspectIn =
    (
      data: PlotQueryOutput | undefined,
      overrideFilters?: PlotSeriesRequest["filters"],
    ) =>
    (target: PlotInspectTarget) => {
      if (!data) return;
      const defaultFilters =
        data === heroQuery.data || data === categoryMatrixQuery.data
          ? categoryFilters
          : scopeFilters;
      evidence.inspect(target, data, {
        requestFilters: overrideFilters ?? defaultFilters,
      });
    };
  const inspectHero = inspectIn(heroQuery.data);
  const inspectSeries = (
    s: PlotSeriesOut,
    data = heroQuery.data,
    overrideFilters?: PlotSeriesRequest["filters"],
  ) =>
    inspectIn(
      data,
      overrideFilters,
    )({
      series: s,
      bucketIndex: null,
      bucket: null,
      value: s.total,
      buckets: data?.buckets ?? [],
    });

  const canDrillIntoSubcategories = (s: PlotSeriesOut) =>
    canDrillIntoSpendingCategory(s, parentCode);

  const drillIntoCategory = (s: PlotSeriesOut) => {
    if (!canDrillIntoSubcategories(s)) return;
    const catSegment = s.path?.find(
      (seg) => seg.dimension === "spendingCategory",
    );
    const key = catSegment?.key ?? s.breakdownKey;
    if (!key) return;
    evidence.close();
    onSearchChange({
      ...search,
      parent: key,
      parentLabel: catSegment?.label ?? seriesDisplayLabel(s),
    });
  };

  const sankeyFilters: ExpenseFlowSankeyInput = useMemo(
    () => ({
      dateFrom: displayedDateFrom,
      dateTo: displayedDateTo,
      future: false,
      attributionRole: role,
      ...(selectedParties.length > 0
        ? { attributionParties: selectedParties }
        : {}),
      ...(effectiveHouseholdSplit ? { effectiveHouseholdSplit: true } : {}),
      ...(parentCode
        ? { spendingCategoryId: parentCode, includeSubSpendingCategories: true }
        : {}),
    }),
    [
      displayedDateFrom,
      displayedDateTo,
      effectiveHouseholdSplit,
      parentCode,
      role,
      selectedParties,
    ],
  );

  const inspectDailyDate = (date: string, sign?: "credits") => {
    const target = buildDailySpendingInspectTarget(dailyQuery.data, date, sign);
    if (target) inspectIn(dailyQuery.data, scopeFilters)(target);
  };

  const kpiItems = buildSpendingKpis({
    totalSeries,
    buckets: heroQuery.data?.buckets ?? [],
    compare,
    onReviewUnpriced: hasAttributionScope
      ? undefined
      : () => openLedger({ cost: "none", future: "false" }),
    onInspectGross: () =>
      totalSeries
        ? inspectSeries({
            ...totalSeries,
            metric: "expense.spending_gross",
            label: "Gross spend",
            total: totalSeries.meta?.grossCents ?? totalSeries.total,
            drill: null,
          })
        : openLedger({ costSign: "positive", future: "false" }),
    onInspectCredits: () =>
      totalSeries
        ? inspectSeries({
            ...totalSeries,
            metric: "expense.spending_credits",
            label: "Credits & refunds",
            total: -(totalSeries.meta?.creditsCents ?? 0),
            drill: null,
          })
        : openLedger({ costSign: "negative", future: "false" }),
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
        attributionLabel,
      }),
    [
      attributionLabel,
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

  const splitToggleControl = (dimensionLabel: string) => (
    <Picker
      mode="segmented"
      compact
      label="Chart breakdown axis"
      value={splitMode}
      onValueChange={(val) => {
        if (val === "dimension" || val === "party") {
          onSearchChange({
            ...search,
            split: val === "dimension" ? undefined : val,
          });
        }
      }}
      options={[
        { value: "dimension", label: dimensionLabel },
        { value: "party", label: "Split by Person" },
      ]}
    />
  );

  const {
    data: heroChartData,
    error: heroChartError,
    isLoading: heroChartLoading,
  } = spendingHeroChart(splitMode, heroQuery, partySplitQuery);

  const isSummaryLoading = isInitialLoading(heroQuery);
  const isPartyTotalsLoading = isInitialLoading(partyTotalsQuery);

  const inspectorScopeLabel = [search.parentLabel, attributionLabel]
    .filter(Boolean)
    .join(" · ");

  return (
    <PlotEvidenceInspector
      selection={evidence.selection}
      onClose={evidence.close}
      scopeLabel={inspectorScopeLabel || undefined}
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
            attributionFilters={attributionFilters}
            onClearParent={() => {
              evidence.close();
              onSearchChange({
                ...search,
                parent: undefined,
                parentLabel: undefined,
              });
            }}
          />

          <SpendingAttributionBar
            role={role}
            onRoleChange={(nextRole) => {
              evidence.close();
              onSearchChange({
                ...search,
                role: nextRole === "beneficiary" ? undefined : nextRole,
                parties: undefined,
              });
            }}
            parties={parties}
            totalsLoading={isPartyTotalsLoading}
            selectedKeys={selectedParties}
            onSelectedKeysChange={updateSelectedParties}
            effectiveHouseholdSplit={effectiveHouseholdSplit}
            onEffectiveChange={(nextEffective) => {
              evidence.close();
              // Drop Household from explicit party selection when enabling 50/50 split.
              const householdKey = parties.find(
                (p) => p.kind === "household",
              )?.key;
              const nextParties =
                nextEffective && householdKey
                  ? selectedParties.filter((k) => k !== householdKey)
                  : selectedParties;
              onSearchChange({
                ...search,
                effective: nextEffective || undefined,
                parties: serializePartySearch(nextParties),
              });
            }}
          />

          <SpendingSummaryHeader
            isLoading={isSummaryLoading}
            takeaway={takeaway}
            dateFrom={displayedDateFrom}
            dateTo={displayedDateTo}
            importedThrough={importedThrough}
            unmatchedSpending={
              heroQuery.isPlaceholderData
                ? undefined
                : heroQuery.data?.unmatchedSpending
            }
            hasPartialBucket={hasPartialBucket}
            unpricedCount={totalSeries?.meta?.unpricedCount ?? 0}
          />

          <SpendingAttributionRibbon
            parties={parties}
            selectedKeys={selectedParties}
            effectiveHouseholdSplit={effectiveHouseholdSplit}
            onSelectParty={handleRibbonPartyClick}
          />

          <KeyNumbers
            layout="strip"
            label="Spending summary"
            loadingCount={isSummaryLoading ? 4 : undefined}
            items={isSummaryLoading ? [] : kpiItems}
          />
          <SpendingPaymentSummary
            scope={{ dateFrom, dateTo, filters: categoryFilters }}
            visible={Boolean(heroQuery.data && !heroQuery.isPlaceholderData)}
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
            <TabsList variant="pill" aria-label="Spending views">
              <TabsTrigger value="categories">Categories over time</TabsTrigger>
              <TabsTrigger value="vendors">Vendors</TabsTrigger>
              <TabsTrigger value="projects">Projects</TabsTrigger>
              <TabsTrigger value="ytd">YTD pace</TabsTrigger>
              <TabsTrigger value="distribution">Distribution</TabsTrigger>
              <TabsTrigger value="flow">Money flow</TabsTrigger>
              <TabsTrigger value="anomalies">
                Anomalies &amp; recurring
              </TabsTrigger>
            </TabsList>

            <TabsContent value="categories" className="mt-4">
              <SpendingCategoriesTab
                heroChartData={heroChartData}
                heroChartError={heroChartError}
                onRetryHeroChart={() =>
                  void (splitMode === "party"
                    ? partySplitQuery.refetch()
                    : heroQuery.refetch())
                }
                heroChartLoading={heroChartLoading}
                splitMode={splitMode}
                role={role}
                effectiveHouseholdSplit={effectiveHouseholdSplit}
                parentCode={parentCode}
                parentLabel={search.parentLabel}
                compareLabel={compareLabel}
                breakdownMode={breakdownMode}
                onBreakdownModeChange={setBreakdownMode}
                splitToggle={splitToggleControl("By Category")}
                importedThrough={importedThrough}
                dateFrom={dateFrom}
                dateTo={dateTo}
                categoryTableLens={categoryTableLens}
                onCategoryTableLensChange={setCategoryTableLens}
                categoryMatrixQuery={categoryMatrixQuery}
                categoryFilters={categoryFilters}
                scopeLabel={attributionLabel}
                categorySeries={categorySeries}
                heroBuckets={heroQuery.data?.buckets ?? []}
                categorySparks={categorySparks.data}
                compare={compare}
                positiveDenominator={positiveDenominator}
                parties={parties}
                selectedParties={selectedParties}
                authoritativePartyTotals={authoritativePartyTotals}
                dailyData={dailyQuery.data}
                hasAttributionScope={hasAttributionScope}
                canDrill={canDrillIntoSubcategories}
                onDrill={drillIntoCategory}
                onInspectHeroChart={inspectIn(
                  heroChartData,
                  splitMode === "party" ? scopeFilters : categoryFilters,
                )}
                onInspectMatrix={(s, queryData) =>
                  inspectSeries(s, queryData, categoryFilters)
                }
                onInspectCategory={(s) => inspectSeries(s)}
                onInspectDay={inspectDailyDate}
                onSoloParty={soloPartyKey}
                onOpenLedger={openLedger}
              />
            </TabsContent>

            <TabsContent value="vendors" className="mt-4">
              <SpendingEntityMatrixTab
                kind="vendors"
                driversQuery={vendorsQuery}
                matrixQuery={vendorMatrixQuery}
                partySplitData={partySplitQuery.data}
                splitMode={splitMode}
                splitToggle={splitToggleControl("Top Vendors")}
                dateFrom={dateFrom}
                dateTo={dateTo}
                parentCode={parentCode}
                role={role}
                selectedParties={selectedParties}
                effectiveHouseholdSplit={effectiveHouseholdSplit}
                scopeFilters={scopeFilters}
                scopeLabel={attributionLabel}
                parties={parties}
                authoritativePartyTotals={authoritativePartyTotals}
                onInspectIn={inspectIn}
                onInspectSeries={inspectSeries}
                onSoloParty={soloPartyKey}
              />
            </TabsContent>

            <TabsContent value="projects" className="mt-4">
              <SpendingEntityMatrixTab
                kind="projects"
                driversQuery={projectsQuery}
                matrixQuery={projectMatrixQuery}
                partySplitData={partySplitQuery.data}
                splitMode={splitMode}
                splitToggle={splitToggleControl("Top Projects")}
                dateFrom={dateFrom}
                dateTo={dateTo}
                parentCode={parentCode}
                role={role}
                selectedParties={selectedParties}
                effectiveHouseholdSplit={effectiveHouseholdSplit}
                scopeFilters={scopeFilters}
                scopeLabel={attributionLabel}
                parties={parties}
                authoritativePartyTotals={authoritativePartyTotals}
                onInspectIn={inspectIn}
                onInspectSeries={inspectSeries}
                onSoloParty={soloPartyKey}
              />
            </TabsContent>

            <TabsContent value="ytd" className="mt-4">
              <SpendingYtdTab
                error={ytdQuery.error}
                onRetry={() => void ytdQuery.refetch()}
                isLoading={ytdQuery.isLoading}
                data={ytdQuery.data}
                splitMode={splitMode}
                role={role}
                today={today}
                headerControls={splitToggleControl("vs Prior Year")}
                onInspect={inspectIn(ytdQuery.data, scopeFilters)}
              />
            </TabsContent>

            <TabsContent value="distribution" className="mt-4">
              <SpendingDistributionTab
                role={role}
                effectiveHouseholdSplit={effectiveHouseholdSplit}
                householdPartyKey={
                  parties.find((p) => p.kind === "household")?.key ?? null
                }
                partyError={partyTotalsQuery.error}
                onRetryParty={() => void partyTotalsQuery.refetch()}
                partyData={partyTotalsQuery.data}
                heroError={heroQuery.error}
                onRetryHero={() => void heroQuery.refetch()}
                heroData={heroQuery.data}
                costTypeError={costTypeQuery.error}
                onRetryCostType={() => void costTypeQuery.refetch()}
                costTypeData={costTypeQuery.data}
                categorySeries={categorySeries}
                compare={compare}
                displayedDateFrom={displayedDateFrom}
                displayedDateTo={displayedDateTo}
                compareLabel={compareLabel}
                onInspectParty={inspectIn(
                  partyTotalsQuery.data,
                  rosterScopeFilters,
                )}
                onInspectHero={inspectHero}
                onInspectCostType={inspectIn(costTypeQuery.data, scopeFilters)}
                onSelectCategory={(s) => inspectSeries(s)}
              />
            </TabsContent>

            <TabsContent value="flow" className="mt-4">
              <MoneyFlowSankey
                filters={sankeyFilters}
                onOpenLedger={
                  hasAttributionScope || role === "beneficiary"
                    ? undefined
                    : openLedger
                }
              />
            </TabsContent>

            <TabsContent value="anomalies" className="mt-4">
              <FinanceAnomalies
                attribution={anomaliesInput}
                scopeLabel={attributionLabel}
              />
            </TabsContent>
          </Tabs>
        </Stack>
      </SeriesCursorProvider>
    </PlotEvidenceInspector>
  );
}

function AttributionMatrixWithSlice({
  scopeKey,
  requestFilters,
  scopeLabel,
  onInspectInDrawer,
  query,
  ...matrixProps
}: Omit<
  ComponentProps<typeof SpendingAttributionMatrix>,
  "onInspectSeries" | "selectedSeriesKey" | "data" | "isLoading"
> & {
  query: {
    data: PlotQueryOutput | undefined;
    isLoading: boolean;
    isError: boolean;
    error: unknown;
    refetch: () => unknown;
  };
  scopeKey: string;
  requestFilters: PlotSeriesRequest["filters"];
  scopeLabel?: string;
  onInspectInDrawer: (
    series: PlotSeriesOut,
    queryData: PlotQueryOutput,
  ) => void;
}) {
  const [slice, setSlice] = useState<{
    scopeKey: string;
    selection: PlotEvidenceSelection;
  } | null>(null);
  const activeSelection = slice?.scopeKey === scopeKey ? slice.selection : null;

  const handleSelect = (series: PlotSeriesOut, queryData: PlotQueryOutput) => {
    setSlice((current) => {
      if (
        current?.scopeKey === scopeKey &&
        current.selection.series.id === series.id
      ) {
        return null;
      }
      return {
        scopeKey,
        selection: {
          series,
          bucket: null,
          value: series.total,
          range: { start: queryData.dateFrom, end: queryData.dateTo },
          windowRange: { start: queryData.dateFrom, end: queryData.dateTo },
          granularity: queryData.granularity,
          siblingSeries: queryData.series,
          requestFilters,
        },
      };
    });
  };

  if (query.isError) {
    return <QueryError query={query} title={matrixProps.title} />;
  }
  const queryData = query.data;

  return (
    <Stack gap="sm">
      <SpendingAttributionMatrix
        {...matrixProps}
        data={queryData}
        isLoading={query.isLoading}
        onInspectSeries={handleSelect}
        selectedSeriesKey={activeSelection?.series.id ?? null}
      />
      {activeSelection ? (
        <PlotEvidenceSlice
          key={activeSelection.series.id}
          selection={activeSelection}
          scopeLabel={scopeLabel}
          onClose={() => setSlice(null)}
          actions={
            queryData ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  onInspectInDrawer(activeSelection.series, queryData)
                }
              >
                Open in side inspector
              </Button>
            ) : undefined
          }
        />
      ) : null}
    </Stack>
  );
}

function SpendingCategoriesTab({
  heroChartData,
  heroChartError,
  onRetryHeroChart,
  heroChartLoading,
  splitMode,
  role,
  effectiveHouseholdSplit,
  parentCode,
  parentLabel,
  compareLabel,
  breakdownMode,
  onBreakdownModeChange,
  splitToggle,
  importedThrough,
  dateFrom,
  dateTo,
  categoryTableLens,
  onCategoryTableLensChange,
  categoryMatrixQuery,
  categoryFilters,
  scopeLabel,
  categorySeries,
  heroBuckets,
  categorySparks,
  compare,
  positiveDenominator,
  parties,
  selectedParties,
  authoritativePartyTotals,
  dailyData,
  hasAttributionScope,
  canDrill,
  onDrill,
  onInspectHeroChart,
  onInspectMatrix,
  onInspectCategory,
  onInspectDay,
  onSoloParty,
  onOpenLedger,
}: {
  heroChartData: PlotQueryOutput | undefined;
  heroChartError: unknown;
  onRetryHeroChart: () => void;
  heroChartLoading: boolean;
  splitMode: "dimension" | "party";
  role: ContributionRole;
  effectiveHouseholdSplit: boolean;
  parentCode: SpendingCategoryShortcode | undefined;
  parentLabel: string | undefined;
  compareLabel: string | null;
  breakdownMode: BreakdownDisplayMode;
  onBreakdownModeChange: (mode: BreakdownDisplayMode) => void;
  splitToggle: ReactNode;
  importedThrough: string | null | undefined;
  dateFrom: string;
  dateTo: string;
  categoryTableLens: "matrix" | "trend";
  onCategoryTableLensChange: (lens: "matrix" | "trend") => void;
  categoryMatrixQuery: ComponentProps<
    typeof AttributionMatrixWithSlice
  >["query"];
  categoryFilters: PlotSeriesRequest["filters"];
  scopeLabel?: string;
  categorySeries: readonly PlotSeriesOut[];
  heroBuckets: readonly PlotBucket[];
  categorySparks: PlotSparklinesOutput | undefined;
  compare: PlotCompareMode;
  positiveDenominator: number;
  parties: readonly SpendingPartySummary[];
  selectedParties: readonly string[];
  authoritativePartyTotals?: ReadonlyMap<string, number>;
  dailyData: PlotQueryOutput | undefined;
  hasAttributionScope: boolean;
  canDrill: (s: PlotSeriesOut) => boolean;
  onDrill: (s: PlotSeriesOut) => void;
  onInspectHeroChart: (target: PlotInspectTarget) => void;
  onInspectMatrix: (series: PlotSeriesOut, queryData: PlotQueryOutput) => void;
  onInspectCategory: (series: PlotSeriesOut) => void;
  onInspectDay: (date: string, sign?: "credits") => void;
  onSoloParty: (partyKey: string) => void;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const memberCount = parties.filter((p) => p.kind === "member").length;
  const matrixScopeKey = `category:${dateFrom}:${dateTo}:${parentCode ?? ""}:${role}:${selectedParties.join(",")}:${effectiveHouseholdSplit}`;
  const splitPhrase = memberCount === 2 ? "50/50" : "evenly";
  const heroTitle =
    splitMode === "party"
      ? role === "funder"
        ? "Spending over time by funder"
        : effectiveHouseholdSplit && memberCount > 0
          ? `Effective personal spend over time (Household split ${splitPhrase})`
          : "Spending over time by person & household"
      : parentCode
        ? `${parentLabel ?? "Category"} subcategories over time`
        : "Spending by category over time";

  const lensControl = (
    <Picker
      mode="segmented"
      compact
      label="Category breakdown lens"
      value={categoryTableLens}
      onValueChange={(val) => {
        if (val === "matrix" || val === "trend") {
          onCategoryTableLensChange(val);
        }
      }}
      options={[
        { value: "matrix", label: "Attribution" },
        { value: "trend", label: "Period & trend" },
      ]}
    />
  );

  return (
    <Stack gap="md">
      {heroChartError ? (
        <InlineLoadFailure
          title="spending breakdown"
          error={heroChartError}
          onRetry={onRetryHeroChart}
        />
      ) : heroChartLoading ? (
        <Skeleton className="h-[360px] w-full rounded-sheet" />
      ) : heroChartData ? (
        <PlotCanvas
          data={heroChartData}
          layout="breakdown"
          title={heroTitle}
          subtitle={`Click any bar to inspect underlying expenses${
            compareLabel ? ` · vs ${compareLabel}` : ""
          }`}
          height={300}
          breakdownMode={breakdownMode}
          onBreakdownModeChange={onBreakdownModeChange}
          headerControls={splitToggle}
          showNetLine
          importHorizonDate={importedThrough}
          deltaPolarity="up-bad"
          onInspect={onInspectHeroChart}
          csvFilename={`cubby-spending-categories-${dateFrom}-${dateTo}.csv`}
        />
      ) : null}

      <div>{lensControl}</div>
      {categoryTableLens === "matrix" ? (
        <AttributionMatrixWithSlice
          scopeKey={matrixScopeKey}
          requestFilters={categoryFilters}
          scopeLabel={scopeLabel}
          title={
            parentCode
              ? `${parentLabel ?? "Subcategory"} × ${role === "funder" ? "Funder" : "Attribution"} matrix`
              : `Category × ${role === "funder" ? "Funder" : "Attribution"} matrix`
          }
          subtitle={
            effectiveHouseholdSplit
              ? "Household shares split evenly across members · click any cell to inspect expenses below"
              : "Click any party cell to inspect expenses below · click a category to drill into subcategories"
          }
          rowLabel={parentCode ? "Subcategory" : "Category"}
          query={categoryMatrixQuery}
          parties={parties}
          selectedParties={selectedParties}
          effectiveHouseholdSplit={effectiveHouseholdSplit}
          authoritativePartyTotals={authoritativePartyTotals}
          canDrillRow={canDrill}
          onDrillRow={onDrill}
          onInspectInDrawer={onInspectMatrix}
          onSoloParty={onSoloParty}
        />
      ) : categorySeries.length > 0 ? (
        <SpendingCategoryTable
          series={categorySeries}
          buckets={heroBuckets}
          sparks={categorySparks}
          compare={compare}
          positiveDenominator={positiveDenominator}
          isSubcategoryView={Boolean(parentCode)}
          canDrill={canDrill}
          onDrill={onDrill}
          onInspect={onInspectCategory}
        />
      ) : null}

      {dailyData ? (
        <DailySpendCalendar
          data={dailyData}
          onSelectDay={(date) =>
            hasAttributionScope
              ? onInspectDay(date)
              : onOpenLedger({
                  dateFrom: date,
                  dateTo: date,
                  future: "false",
                })
          }
          onSelectCreditDay={(date) =>
            hasAttributionScope
              ? onInspectDay(date, "credits")
              : onOpenLedger({
                  dateFrom: date,
                  dateTo: date,
                  costSign: "negative",
                  future: "false",
                })
          }
        />
      ) : null}
    </Stack>
  );
}

function SpendingYtdTab({
  error,
  onRetry,
  isLoading,
  data,
  splitMode,
  role,
  today,
  headerControls,
  onInspect,
}: {
  error: unknown;
  onRetry: () => void;
  isLoading: boolean;
  data: PlotQueryOutput | undefined;
  splitMode: "dimension" | "party";
  role: ContributionRole;
  today: string;
  headerControls: ReactNode;
  onInspect: (target: PlotInspectTarget) => void;
}) {
  if (error) {
    return (
      <InlineLoadFailure title="YTD pace" error={error} onRetry={onRetry} />
    );
  }
  if (isLoading && !data) {
    return <Skeleton className="h-[360px] w-full rounded-sheet" />;
  }
  if (!data) return null;
  return (
    <PlotCanvas
      data={data}
      layout="overlay"
      deltaPolarity="up-bad"
      headerControls={headerControls}
      title={
        splitMode === "party"
          ? `${today.slice(0, 4)} cumulative YTD spend by ${role === "funder" ? "funder" : "person & household"}`
          : `${today.slice(0, 4)} cumulative net spending vs prior year`
      }
      subtitle={
        splitMode === "party"
          ? "Side-by-side cumulative pace across selected parties"
          : "Running YTD pace overlaid against the prior calendar year"
      }
      height={360}
      onInspect={onInspect}
      csvFilename={`cubby-spending-ytd-${today.slice(0, 4)}.csv`}
    />
  );
}

function ShareBreakdownCard({
  data,
  title,
  subtitle,
  emptyLabel,
  usePartyColors = false,
  householdPartyKey = null,
  onInspect,
}: {
  data: PlotQueryOutput;
  title: string;
  subtitle: string;
  emptyLabel: string;
  usePartyColors?: boolean;
  householdPartyKey?: string | null;
  onInspect: (target: PlotInspectTarget) => void;
}) {
  const tokens = useChartTokens();
  const { plotted } = splitRollupSeries(data.series);
  const positive = plotted
    .filter((s) => (s.total ?? 0) > 0)
    .toSorted((a, b) => (b.total ?? 0) - (a.total ?? 0));
  const grandTotal = positive.reduce((sum, s) => sum + (s.total ?? 0), 0);
  const isHouseholdSeries = (s: PlotSeriesOut) =>
    s.breakdownKey === "household" ||
    (householdPartyKey !== null && s.breakdownKey === householdPartyKey);
  const memberRankById = new Map<string, number>();
  if (usePartyColors) {
    const members = positive
      .filter((s) => s.role !== "unresolved" && !isHouseholdSeries(s))
      .toSorted((a, b) =>
        seriesDisplayLabel(a).localeCompare(seriesDisplayLabel(b)),
      );
    for (const [idx, member] of members.entries()) {
      memberRankById.set(member.id, idx);
    }
  }
  const rows: ChartRowsDatum[] = [];
  for (const s of positive) {
    const value = s.total ?? 0;
    const style = resolvePlotSeriesStyle(s, tokens);
    let color = style.color;
    if (usePartyColors) {
      if (s.role === "unresolved") {
        color = resolvePartyColorVar("unattributed", 0);
      } else if (isHouseholdSeries(s)) {
        color = resolvePartyColorVar("household", 0);
      } else {
        color = resolvePartyColorVar("member", memberRankById.get(s.id) ?? 0);
      }
    }
    const shareText = grandTotal > 0 ? formatPercent(value / grandTotal) : null;
    const sampleText =
      s.count !== null ? formatSeriesSampleCount(s, s.count) : null;
    rows.push({
      key: s.id,
      label: (
        <span className="inline-flex items-center gap-1.5">
          <span>{seriesDisplayLabel(s)}</span>
          <PlotSeriesRoleBadge series={s} />
        </span>
      ),
      value,
      color,
      pattern: style.pattern ?? undefined,
      detail:
        [shareText, sampleText, seriesSuggestedText(s)]
          .filter(Boolean)
          .join(" · ") || undefined,
      onSelect: s.drill
        ? () =>
            onInspect({
              series: s,
              bucketIndex: null,
              bucket: null,
              value,
              buckets: data.buckets,
            })
        : undefined,
    });
  }
  return (
    <ChartCard
      eyebrow={title}
      hero={formatCentsProse(grandTotal)}
      meta={subtitle}
      rows={rows}
      rowsLabel={title}
      formatValue={formatCentsFixed}
      total={null}
      hideRowsToggle
    >
      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {emptyLabel}
        </p>
      ) : (
        <ChartRows
          label={title}
          rows={rows}
          formatValue={formatCentsFixed}
          total={null}
        />
      )}
    </ChartCard>
  );
}

function SpendingDistributionTab({
  role,
  effectiveHouseholdSplit,
  householdPartyKey,
  partyError,
  onRetryParty,
  partyData,
  heroError,
  onRetryHero,
  heroData,
  costTypeError,
  onRetryCostType,
  costTypeData,
  categorySeries,
  compare,
  displayedDateFrom,
  displayedDateTo,
  compareLabel,
  onInspectParty,
  onInspectHero,
  onInspectCostType,
  onSelectCategory,
}: {
  role: ContributionRole;
  effectiveHouseholdSplit: boolean;
  householdPartyKey: string | null;
  partyError: unknown;
  onRetryParty: () => void;
  partyData: PlotQueryOutput | undefined;
  heroError: unknown;
  onRetryHero: () => void;
  heroData: PlotQueryOutput | undefined;
  costTypeError: unknown;
  onRetryCostType: () => void;
  costTypeData: PlotQueryOutput | undefined;
  categorySeries: readonly PlotSeriesOut[];
  compare: PlotCompareMode;
  displayedDateFrom: string;
  displayedDateTo: string;
  compareLabel: string | null;
  onInspectParty: (target: PlotInspectTarget) => void;
  onInspectHero: (target: PlotInspectTarget) => void;
  onInspectCostType: (target: PlotInspectTarget) => void;
  onSelectCategory: (series: PlotSeriesOut) => void;
}) {
  return (
    <Stack gap="md">
      <div className="grid gap-4 lg:grid-cols-3">
        {partyError ? (
          <InlineLoadFailure
            title="attribution distribution"
            error={partyError}
            onRetry={onRetryParty}
          />
        ) : partyData ? (
          <ShareBreakdownCard
            data={partyData}
            title={
              role === "funder"
                ? "Funder share"
                : effectiveHouseholdSplit
                  ? "Effective personal share"
                  : "Attribution share"
            }
            subtitle="Share of positive net spend · click a row to inspect"
            emptyLabel="No positive attributed spend in this window."
            usePartyColors
            householdPartyKey={householdPartyKey}
            onInspect={onInspectParty}
          />
        ) : (
          <Skeleton className="h-[320px] w-full rounded-sheet" />
        )}
        {heroError ? (
          <InlineLoadFailure
            title="category distribution"
            error={heroError}
            onRetry={onRetryHero}
          />
        ) : heroData ? (
          <ShareBreakdownCard
            data={heroData}
            title="Category share"
            subtitle="Share of positive net spend · click a row to inspect"
            emptyLabel="No positive category spend in this window."
            onInspect={onInspectHero}
          />
        ) : (
          <Skeleton className="h-[320px] w-full rounded-sheet" />
        )}
        {costTypeError ? (
          <InlineLoadFailure
            title="cost type distribution"
            error={costTypeError}
            onRetry={onRetryCostType}
          />
        ) : costTypeData ? (
          <ShareBreakdownCard
            data={costTypeData}
            title="Cost type share"
            subtitle="Materials, tools, and services · click a row to inspect"
            emptyLabel="No positive cost type spend in this window."
            onInspect={onInspectCostType}
          />
        ) : (
          <Skeleton className="h-[320px] w-full rounded-sheet" />
        )}
      </div>
      <CategoryMovers
        series={categorySeries}
        compare={compare}
        currentLabel={formatHumanDateRange(displayedDateFrom, displayedDateTo)}
        priorLabel={compareLabel}
        onSelect={onSelectCategory}
      />
    </Stack>
  );
}

const formatCentsFixed = (cents: number | null | undefined) =>
  cents == null ? "—" : formatCurrency(cents / 100, 2, { fixedCents: true });

const formatCentsProse = (cents: number | null | undefined) =>
  cents == null ? "—" : formatCurrency(cents / 100);

const formatCentsUnitless = (cents: number | null | undefined) =>
  cents == null ? "—" : formatCentsFixed(cents).replace("$", "");

/** Shared two-column ranked drivers + over-time chart for Vendors and Projects. */
function EntityDriversPanel({
  error,
  onRetry,
  errorLabel,
  isLoading,
  data,
  partyData,
  headerControls,
  csvFilename,
  eyebrow,
  meta,
  rowsLabel,
  listLabel,
  partyTitle,
  seriesTitle,
  plotSubtitle,
  otherCountLabel,
  showOmittedFootnote = false,
  onInspect,
  onInspectSeries,
}: {
  error: unknown;
  onRetry: () => void;
  errorLabel: string;
  isLoading: boolean;
  data: PlotQueryOutput | undefined;
  partyData?: PlotQueryOutput;
  headerControls?: ReactNode;
  csvFilename: string;
  eyebrow: string;
  meta: string;
  rowsLabel: string;
  listLabel: string;
  partyTitle: string;
  seriesTitle: (count: number) => string;
  plotSubtitle: string;
  otherCountLabel?: (other: PlotSeriesOut, count: number) => string;
  showOmittedFootnote?: boolean;
  onInspect: (target: PlotInspectTarget) => void;
  onInspectSeries: (series: PlotSeriesOut) => void;
}) {
  const tokens = useChartTokens();
  const view = useMemo(() => {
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
    const remainingCount =
      extraNamed.length + (other ? Math.max(1, otherCount) : 0);

    // The Top-7 stack leaves out the rollup: its totals cover every entity.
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
      remainingCount,
      remainingTotal,
      timePlotData,
    };
  }, [data]);

  if (error) {
    return (
      <InlineLoadFailure title={errorLabel} error={error} onRetry={onRetry} />
    );
  }
  if (isLoading && !view) {
    return (
      <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
        <Skeleton className="h-[420px] w-full rounded-sheet" />
        <Skeleton className="h-[420px] w-full rounded-sheet" />
      </div>
    );
  }
  if (!view) return null;

  return (
    <div className="grid gap-4 lg:grid-cols-[5fr_7fr]">
      <ChartCard
        eyebrow={eyebrow}
        hero={formatCentsProse(view.listedTotal)}
        meta={meta}
        rows={[]}
        rowsLabel={rowsLabel}
        total={null}
        hideRowsToggle
        footer={
          view.other ? (
            <p className="text-2xs text-muted-foreground">
              +{" "}
              {otherCountLabel
                ? otherCountLabel(view.other, view.otherCount)
                : view.other.label}{" "}
              ·{" "}
              <span className="font-mono tabular-nums">
                {formatCentsProse(view.other.total)}
              </span>
            </p>
          ) : null
        }
      >
        <ChartRows
          label={listLabel}
          formatValue={(val) => formatCentsFixed(val)}
          total={null}
          rows={[...view.named, ...view.gaps].map((s): ChartRowsDatum => {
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
              // Top-7 entities share their Rich Orchard series hue with the adjacent
              // stacked bar chart; entities ranked 8+ stay quiet in remainder tone.
              color:
                s.role === "named"
                  ? view.topSevenIds.has(s.id)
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
          })}
        />
      </ChartCard>

      <PlotCanvas
        data={partyData ?? view.timePlotData}
        layout="breakdown"
        title={
          partyData ? partyTitle : seriesTitle(Math.max(1, view.topSevenCount))
        }
        subtitle={plotSubtitle}
        height={360}
        headerControls={headerControls}
        hideRemainder={!partyData}
        showNetLine
        deltaPolarity="up-bad"
        footnote={
          showOmittedFootnote && !partyData && view.remainingCount > 0
            ? `Top ${view.topSevenCount} named vendors shown; ${formatCount(view.remainingCount)} other vendors (${formatCentsProse(view.remainingTotal)}) omitted from stacked bars`
            : undefined
        }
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
          `${formatCalendarDay(day.date, "dateShort")} · ${formatCurrency(day.count)} net` +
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
      <SeriesCompareNote
        series={series.filter(({ role }) => role !== "other")}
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
  const deltaClass = (direction: "up" | "down" | "flat") =>
    direction === "up"
      ? "text-destructive"
      : direction === "down"
        ? "text-positive"
        : "text-muted-foreground";
  const totals = useMemo(() => {
    let windowCents = 0;
    let hasWindow = false;
    let periodCents = 0;
    let hasPeriod = false;
    let compareCents = 0;
    let hasCompare = false;
    for (const s of series) {
      if (s.total !== null) {
        windowCents += s.total;
        hasWindow = true;
      }
      const periodVal = bucket ? (s.values[at] ?? null) : null;
      if (periodVal !== null) {
        periodCents += periodVal;
        hasPeriod = true;
      }
      if (s.compareTotal !== null) {
        compareCents += s.compareTotal;
        hasCompare = true;
      }
    }
    return {
      window: hasWindow ? windowCents : null,
      period: hasPeriod ? periodCents : null,
      compare: hasCompare ? compareCents : null,
    };
  }, [series, bucket, at]);
  const totalDelta = formatPlotDelta(
    totals.window,
    totals.compare,
    "currency_cents",
  );
  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
            {isSubcategoryView ? "Subcategory breakdown" : "Category breakdown"}
          </h3>
          <p className="text-xs text-muted-foreground">
            Ranked by magnitude across the window · scrub the chart or a trend
            to move the period column
          </p>
        </div>
        <Row gap="xs" align="center" className="flex-wrap">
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
        </Row>
      </div>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="sticky left-0 z-10 bg-sheet">
                Category
              </TableHead>
              <TableHead className="text-right">Window ($)</TableHead>
              <TableHead className="text-right" aria-live="polite">
                {bucket
                  ? `${bucket.label}${bucket.isPartial ? " · partial" : ""} ($)`
                  : "Period ($)"}
              </TableHead>
              {compare !== "none" ? (
                <TableHead className="text-right">
                  vs {compare === "prior_year" ? "prior yr" : "prior"} ($)
                </TableHead>
              ) : null}
              <TableHead className="text-right">Share</TableHead>
              <TableHead>Trend</TableHead>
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
              const showRoleBadge =
                s.role === "unresolved" ||
                (s.role === "other" && !name.toLowerCase().startsWith("other"));
              return (
                <TableRow
                  key={s.id}
                  onClick={inspectable ? () => onInspect(s) : undefined}
                  className={cn(
                    inspectable &&
                      "cursor-pointer focus-within:bg-muted/40 hover:bg-muted/40",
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
                      {showRoleBadge ? (
                        <PlotSeriesRoleBadge series={s} />
                      ) : null}
                    </Row>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {formatCentsUnitless(s.total)}
                    <SuggestedSpendNote
                      amount={
                        s.meta?.suggestedCents === undefined
                          ? null
                          : s.meta.suggestedCents / 100
                      }
                    />
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {formatCentsUnitless(value)}
                  </TableCell>
                  {compare !== "none" ? (
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {delta ? (
                        <span className={deltaClass(delta.direction)}>
                          {delta.text.replace("$", "")}
                          {delta.pctText ? ` (${delta.pctText})` : ""}
                          <SeriesCompareNote series={[s]} />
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
                          className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-well sm:block"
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
          {series.length > 0 ? (
            <TableFooter>
              <TableRow>
                <TableCell className="sticky left-0 z-10 bg-well font-semibold text-foreground-strong">
                  Total
                </TableCell>
                <TableCell className="text-right font-mono text-xs font-semibold text-foreground-strong tabular-nums">
                  {formatCentsUnitless(totals.window)}
                </TableCell>
                <TableCell className="text-right font-mono text-xs font-semibold text-foreground-strong tabular-nums">
                  {formatCentsUnitless(totals.period)}
                </TableCell>
                {compare !== "none" ? (
                  <TableCell className="text-right font-mono text-xs font-semibold tabular-nums">
                    {totalDelta ? (
                      <span className={deltaClass(totalDelta.direction)}>
                        {totalDelta.text.replace("$", "")}
                        {totalDelta.pctText ? ` (${totalDelta.pctText})` : ""}
                        <SeriesCompareNote series={series} />
                      </span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                ) : null}
                <TableCell className="text-right font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                  {positiveDenominator > 0 ? "100%" : "—"}
                </TableCell>
                <TableCell />
                <TableCell />
              </TableRow>
            </TableFooter>
          ) : null}
        </Table>
      </div>
    </Panel>
  );
}
