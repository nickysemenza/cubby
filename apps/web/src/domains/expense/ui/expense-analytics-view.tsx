import { COST_TYPE_LABELS } from "@cubby/schemas/expense-fields";
import {
  type CostType,
  type ExpenseCumulativePoint,
  type ExpenseFilters,
  expenseFiltersSchema,
  type ExpenseProjectAggregate,
  type Trade,
} from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { z } from "zod";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import {
  RecordChartLabel,
  useRecordEmojiById,
} from "~/entity/components/record-mark";
import { getEntityFilters } from "~/entity/filter-manifest";
import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
  soleValue,
} from "~/entity/filters";
import { useEntityMetadata } from "~/entity/metadata";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { RankedBarBreakdown, SpendTrend } from "~/ui/data-ink/kit";
import { getCostTypeColor } from "~/ui/data-ink/status-tone";
import {
  type IndexedSection,
  IndexedSections,
} from "~/ui/data-ink/table/indexed-sections";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { BuildingIcon } from "~/ui/icons/building.gen";
import { PurchasesIcon } from "~/ui/icons/purchases.gen";
import { TrendIcon } from "~/ui/icons/trend.gen";
import { VendorIcon } from "~/ui/icons/vendor.gen";
import { buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { MoneyFlowSankey } from "./charts/money-flow-sankey";
import { MonthlySpend } from "./charts/monthly-spend";
import { postingMonths } from "./charts/posting-months";
import { SpendingCategoryBreakdown } from "./charts/spending-category-breakdown";
import type { AggregateMatrixCell } from "./charts/trade-cost-aggregate";
import {
  TradeBarsAggregate,
  TradeCostMatrixAggregate,
} from "./charts/trade-cost-aggregate";
import {
  DEFAULT_EXPENSE_ANALYZE_CONFIG,
  type ExpenseAnalyzeConfig,
  expenseAnalyzeConfigFromSearch,
  expenseAnalyzeSearchFields,
  expenseAnalyzeSearchPatch,
  normalizeExpenseAnalyzeConfig,
} from "./expense-analyze-config";

const expenseAnalyzeSearchSchema = z.object(expenseAnalyzeSearchFields);
const dateSearch = (search: {
  date?: string;
  dateFrom?: string;
  dateTo?: string;
}) => ({ date: search.date, dateFrom: search.dateFrom, dateTo: search.dateTo });
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";

import { AllocationShareNote } from "./allocation-share-note";
import { ExpenseSummaryStrip } from "./expense-summary-strip";
import { ExpenseTimeline } from "./expense-timeline";

const route = getRouteApi("/_authenticated/(generated)/finance/expenses/");

// The analytics route itself is lazy from the Ledger route, and Analyze is a
// second, table-heavy chunk inside it. That keeps the default charts useful
// while avoiding an eager RTable/layout payload for people who only inspect
// the chart summary.
const ExpenseAggregateExplorer = lazy(() =>
  import("./expense-aggregate-explorer").then((module) => ({
    default: module.ExpenseAggregateExplorer,
  })),
);

function parseExpenseFilters<TSearch extends object>(
  queryClient: QueryClient,
  search: TSearch,
): ExpenseFilters {
  const specs = getEntityFilters(queryClient, "expense");
  return expenseFiltersSchema.parse(
    buildFiltersFromManifest(specs, filterGetterFromSearch(specs, search)),
  );
}

/**
 * `view=analytics` — chart-first read over `expense.analytics`'s
 * server-side aggregates (see packages/schemas/src/project.ts's
 * `expenseAnalyticsOut`).
 *
 * Filters are read straight off the route's URL search params through the
 * expense filter manifest — the SAME specs the ledger table syncs its column
 * filters through — and a Trade × Cost Type matrix click here writes back to
 * those same params (switching to Ledger afterwards shows the matching rows).
 * The Ledger's opening Mine filter is not in the URL, so without a filter
 * these totals stay household-wide.
 */
export function ExpenseAnalyticsView() {
  const queryClient = useQueryClient();
  useEntityMetadata("expense");
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const filters = useMemo(
    () => parseExpenseFilters(queryClient, search),
    [search, queryClient],
  );
  // The generated search carries the analyzer keys as plain strings (the
  // slot's `searchKeys`); the analyzer's own enums validate them here.
  const analyzeConfig = useMemo(
    () =>
      expenseAnalyzeConfigFromSearch(
        { ...expenseAnalyzeSearchSchema.parse(search), ...dateSearch(search) },
        filters,
      ),
    [filters, search],
  );
  const handleAnalyzeConfigChange = useCallback(
    (next: ExpenseAnalyzeConfig) => {
      const normalized = normalizeExpenseAnalyzeConfig(next, filters);
      void navigate({
        search: (prev) => ({
          ...prev,
          ...expenseAnalyzeSearchPatch(normalized),
        }),
      });
    },
    [filters, navigate],
  );

  // A matrix cell is one (trade, costType) pair, so it can only mirror a
  // single-valued filter. With several trades selected nothing is highlighted
  // — deliberately, rather than arbitrarily lighting up the first one.
  const soleTrade = soleValue(filters.trade);
  const activeCell: AggregateMatrixCell | null =
    soleTrade &&
    (!Array.isArray(filters.costType) || filters.costType.length <= 1)
      ? { trade: soleTrade, costType: soleValue(filters.costType) ?? null }
      : null;

  const handleCellClick = useCallback(
    (trade: Trade, costType: CostType | null) => {
      const clear =
        activeCell?.trade === trade && activeCell.costType === costType;
      void navigate({
        search: (prev) => ({
          ...prev,
          trade: clear ? undefined : trade,
          costType: clear || costType === null ? undefined : costType,
        }),
        replace: true,
      });
    },
    // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members and scalar keys govern this hook.
    [navigate, activeCell],
  );
  const handleOpenLedger = useCallback(
    (filter: Record<string, string>) => {
      void navigate({
        search: (prev) => ({
          ...prev,
          // A project bucket is one exact project; otherwise the Ledger
          // keeps the default sub-project subtree.
          includeSubProjects: filter.project
            ? "false"
            : prev.includeSubProjects,
          includeSubSpendingCategories: filter.spendingCategory
            ? "false"
            : prev.includeSubSpendingCategories,
          includeSubProductCategories: filter.productCategory
            ? "false"
            : prev.includeSubProductCategories,
          // Exact month bounds supersede a relative date preset.
          date: filter.dateFrom || filter.dateTo ? undefined : prev.date,
          // These totals cover everyone; Mine must not narrow their rows.
          filters: "none",
          ...filter,
          view: "table" as const,
        }),
      });
    },
    [navigate],
  );

  return (
    <Stack gap="md">
      <Row
        justify="between"
        align="center"
        className="flex-wrap gap-2 rounded-well border border-hairline bg-well/60 px-3 py-2 text-xs"
      >
        <span className="text-muted-foreground">
          Covers everyone&apos;s expenses, narrowed by any filter you set in the
          Ledger. For category trends over time, subcategory drill-down, and
          period comparisons:
        </span>
        <Row gap="xs">
          <Link
            to="/finance/spending"
            search={{
              from: filters.dateFrom,
              to: filters.dateTo,
            }}
            className={buttonVariants({ size: "sm", variant: "secondary" })}
          >
            Open Spending hub →
          </Link>
          <Link
            to="/explore"
            search={{
              preset: "finance-spending-by-category",
              from: filters.dateFrom,
              to: filters.dateTo,
            }}
            className={buttonVariants({ size: "sm", variant: "ghost" })}
          >
            Explore
          </Link>
        </Row>
      </Row>
      <ExpenseAnalytics
        filters={filters}
        analyzeConfig={analyzeConfig}
        onAnalyzeConfigChange={handleAnalyzeConfigChange}
        activeCell={activeCell}
        onCellClick={handleCellClick}
        onOpenLedger={handleOpenLedger}
      />
    </Stack>
  );
}

/**
 * The same analytics over one project and its sub-project subtree. Drill-downs
 * open the Ledger with that project scope, so the rows behind a bucket are one
 * click away.
 */
export function ProjectExpenseAnalytics({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  useEntityMetadata("expense");
  const scope = useMemo(() => ({ project: projectId }), [projectId]);
  const filters = useMemo(
    () => parseExpenseFilters(queryClient, scope),
    [scope, queryClient],
  );
  const [analyzeConfig, setAnalyzeConfig] = useState(
    DEFAULT_EXPENSE_ANALYZE_CONFIG,
  );
  const openLedger = useCallback(
    (filter: Record<string, string>) =>
      void navigate({
        to: "/finance/expenses",
        search: {
          ...scope,
          includeSubProjects: filter.project ? "false" : undefined,
          includeSubSpendingCategories: filter.spendingCategory
            ? "false"
            : undefined,
          includeSubProductCategories: filter.productCategory
            ? "false"
            : undefined,
          ...filter,
          view: "table",
        },
      }),
    [navigate, scope],
  );
  return (
    <ExpenseAnalytics
      embedded
      filters={filters}
      analyzeConfig={analyzeConfig}
      onAnalyzeConfigChange={(next) =>
        setAnalyzeConfig(normalizeExpenseAnalyzeConfig(next, filters))
      }
      activeCell={null}
      onCellClick={(trade, costType) =>
        openLedger(costType ? { trade, costType } : { trade })
      }
      onOpenLedger={openLedger}
    />
  );
}

function ExpenseAnalytics({
  embedded = false,
  filters,
  analyzeConfig,
  onAnalyzeConfigChange,
  activeCell,
  onCellClick,
  onOpenLedger,
}: {
  embedded?: boolean;
  filters: ExpenseFilters;
  analyzeConfig: ExpenseAnalyzeConfig;
  onAnalyzeConfigChange: (next: ExpenseAnalyzeConfig) => void;
  activeCell: AggregateMatrixCell | null;
  onCellClick: (trade: Trade, costType: CostType | null) => void;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const [selectedCostType, setSelectedCostType] = useState<string | null>(null);
  const hydrated = useHydrated();
  const query = useQuery(expense.analytics.queryOptions(filters));
  const data = hydrated ? query.data : undefined;
  const visualization = visualizationState({
    data,
    isLoading: !hydrated || query.isLoading,
    error: hydrated ? query.error : null,
    empty: data?.summary.count === 0,
    onRetry: () => void query.refetch(),
  });

  if (!data || visualization.status !== "ready") {
    return (
      <Visualization state={visualization} message="No expenses to analyze." />
    );
  }

  const {
    summary,
    byCostType,
    tradeCostMatrix,
    monthly,
    cumulative,
    byProject,
    byVendor,
  } = data;

  return (
    <Visualization state={visualization}>
      <Stack gap="lg">
        {!embedded && (
          <ExpenseSummaryStrip
            basis={
              filters.projectId || filters.projectPresenceFilter
                ? "allocation"
                : "ledger"
            }
            summary={summary}
          />
        )}
        {summary.unpricedCount > 0 && (
          <p className="my-0 text-sm text-muted-foreground">
            {countLabel(summary.unpricedCount, "expense")} without a recorded
            amount. Dollar totals reflect priced entries, including recorded
            credits.
          </p>
        )}
        {!embedded && <ExpenseTimeline data={data} />}
        <AllocationShareNote
          filters={filters}
          net={summary.net}
          onOpenLedger={onOpenLedger}
        />

        <ExpenseAnalyticsSections
          embedded={embedded}
          sections={[
            {
              id: "analyze",
              title: "Analyze",
              description:
                "Complete server-calculated buckets over the same filters as the Ledger. No raw rows are grouped in the browser.",
              content: (
                <Suspense fallback={<Skeleton className="h-[300px] w-full" />}>
                  <ExpenseAggregateExplorer
                    filters={filters}
                    config={analyzeConfig}
                    onConfigChange={onAnalyzeConfigChange}
                    onOpenLedger={onOpenLedger}
                  />
                </Suspense>
              ),
            },
            {
              id: "spending-category",
              title: "Spending by category",
              description:
                "Net per root category. Tax, shipping, and fees follow the items they were charged on; Uncategorized and Unclassified close the total. Click a bar to open its rows in the Ledger.",
              content: (
                <SpendingCategoryBreakdown
                  filters={filters}
                  onOpenLedger={onOpenLedger}
                />
              ),
            },
            {
              id: "cost-type",
              pairs: true,
              title: "Spending by Cost Type",
              description:
                "Tax, shipping, and fees follow the items they were charged on.",
              content: (
                <RankedBarBreakdown
                  data={byCostType.map((row) => ({
                    ...row,
                    label: COST_TYPE_LABELS[row.costType],
                  }))}
                  valueKey="net"
                  labelKey="label"
                  idKey="costType"
                  color={(row) => getCostTypeColor(row.costType)}
                  tooltipDetail={(row) => countLabel(row.count, "expense")}
                  selectedKey={selectedCostType ?? undefined}
                  onClick={(row) =>
                    setSelectedCostType((current) =>
                      current === row.costType ? null : row.costType,
                    )
                  }
                  emptyIcon={PurchasesIcon}
                  emptyTitle="No expense data."
                />
              ),
            },
            {
              id: "trade",
              pairs: true,
              title: "Spending by Trade",
              description: selectedCostType ? (
                <button
                  type="button"
                  className="underline underline-offset-2 transition-colors hover:text-foreground"
                  onClick={() => setSelectedCostType(null)}
                >
                  Clear selection
                </button>
              ) : (
                "Tax, shipping, and fees follow the items they were charged on."
              ),
              content: (
                <TradeBarsAggregate
                  tradeCostMatrix={
                    selectedCostType
                      ? tradeCostMatrix.filter(
                          (row) => row.costType === selectedCostType,
                        )
                      : tradeCostMatrix
                  }
                />
              ),
            },
            {
              id: "trade-cost-type",
              title: "Trade × Cost Type",
              description:
                "Tax, shipping, and fees follow the items they were charged on. Click a cell to filter the Ledger view.",
              content: (
                <TradeCostMatrixAggregate
                  tradeCostMatrix={tradeCostMatrix}
                  onCellClick={onCellClick}
                  activeCell={activeCell}
                />
              ),
            },
            ...(!embedded
              ? [
                  {
                    id: "monthly-spend",
                    title: "Monthly Spend",
                    description:
                      "Net spend per calendar month — recurring installments and spend rhythm show up as a repeating pattern. Negative months (refunds, credits) render below the axis.",
                    content: <MonthlySpend monthly={monthly} />,
                  },
                ]
              : []),
            {
              id: "cumulative-spend",
              title: "Cumulative Spend",
              description: "Running net total across the filtered set.",
              content: <CumulativeSpendTrend cumulative={cumulative} />,
            },
            {
              id: "money-flow",
              title: "Money flow",
              description:
                "Who paid, through which project, into which root category. Net per path; Credits net inside their path. Click a band to open its rows in the Ledger.",
              content: (
                <MoneyFlowSankey
                  filters={filters}
                  onOpenLedger={onOpenLedger}
                />
              ),
            },
            {
              id: "by-project",
              pairs: true,
              count: byProject.length,
              title: "By Project",
              description: "Net spend per project.",
              content: <ProjectRankedBars byProject={byProject} />,
            },
            {
              id: "by-vendor",
              pairs: true,
              count: byVendor.length,
              title: "By Vendor",
              description:
                "Net spend per vendor. Expenses with no vendor recorded are excluded, so these bars total less than Net above.",
              content: (
                <RankedBarBreakdown
                  data={byVendor}
                  valueKey="net"
                  labelKey="vendorName"
                  emptyIcon={VendorIcon}
                  emptyTitle="No vendor-linked expenses."
                />
              ),
            },
          ]}
        />
      </Stack>
    </Visualization>
  );
}

/**
 * The Expenses page reads the sections as bands. A project record already
 * draws this whole view inside its own Analytics band, so there they are
 * sub-sections on that band's content edge: a second gutter would break it.
 */
function ExpenseAnalyticsSections({
  sections,
  embedded,
}: {
  sections: IndexedSection[];
  embedded: boolean;
}) {
  return embedded ? (
    <Stack gap="md">
      {sections.map((section) => (
        <Section
          key={section.id}
          title={section.title}
          headingAs="h3"
          compact
          count={section.count}
          caption={section.description}
        >
          {section.content}
        </Section>
      ))}
    </Stack>
  ) : (
    <IndexedSections
      groups={[
        { id: "detail-group-analytics", title: "Expense analytics", sections },
      ]}
    />
  );
}

function CumulativeSpendTrend({
  cumulative,
}: {
  cumulative: ExpenseCumulativePoint[];
}) {
  const points = useMemo(() => {
    let running = 0;
    return postingMonths(cumulative).map(({ month, row }) => {
      if (row) running = row.cumulativeNet;
      return { x: monthLabel(month), y: running };
    });
  }, [cumulative]);

  if (points.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={TrendIcon}
        message="No dated expense data."
      />
    );
  }

  const ys = points.map((p) => p.y);
  const minY = Math.min(0, ...ys);
  const maxY = Math.max(0, ...ys);

  return (
    <SpendTrend
      data={[
        {
          id: "Cumulative net",
          color: "var(--brand-domain-finance)",
          data: points,
        },
      ]}
      yMin={minY < 0 ? minY * 1.1 : 0}
      yMax={Math.max(maxY * 1.1, 10)}
      rows={[...cumulative].reverse().map((p) => ({
        key: p.month,
        label: monthLabel(p.month),
        value: p.cumulativeNet,
        color:
          p.cumulativeNet < 0
            ? "var(--positive)"
            : "var(--brand-domain-finance)",
      }))}
      rowsLabel="Cumulative net spend by month"
      total={null}
    />
  );
}

function ProjectRankedBars({
  byProject,
}: {
  byProject: ExpenseProjectAggregate[];
}) {
  const { emojiById } = useRecordEmojiById("project");
  const identityById = useMemo(
    () =>
      new Map<string, { name: string; emoji: string | null }>(
        byProject.map((row) => [
          row.projectId,
          {
            name: row.projectName,
            emoji: emojiById.get(row.projectId) ?? null,
          },
        ]),
      ),
    [byProject, emojiById],
  );

  return (
    <RankedBarBreakdown
      data={byProject}
      valueKey="net"
      labelKey="projectName"
      idKey="projectId"
      margin={{ top: 10, right: 40, bottom: 32, left: 180 }}
      formatAxisLabel={(row) => {
        const emoji = identityById.get(row.projectId)?.emoji;
        return emoji ? `${emoji} ${row.projectName}` : row.projectName;
      }}
      renderLabel={(row) => (
        <RecordChartLabel
          entity="project"
          identity={
            identityById.get(row.projectId) ?? {
              name: row.projectName,
              emoji: null,
            }
          }
        />
      )}
      emptyIcon={BuildingIcon}
      emptyTitle="No project-linked expenses."
    />
  );
}
