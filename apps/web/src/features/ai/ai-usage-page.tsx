import type {
  AiUsageEntry,
  AiUsageRecentFilters,
  AiUsageSummaryRow,
  AiUsageTransport,
} from "@cubby/schemas/ai";
import { AI_USAGE_TRANSPORT_LABELS as transportLabels } from "@cubby/schemas/telemetry";
import { mapRecord, parseShortcode, recordKeys } from "@cubby/shared";
import { useDebouncedValue } from "@tanstack/react-pacer";
import {
  hashKey,
  keepPreviousData,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { type ReactNode, useId, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { categoryReference } from "~/entity/presentation/category-reference";
import RTable from "~/entity/table/table";
import {
  AiUsageChart,
  AiUsageChartPlaceholder,
  type UsageChartDimension,
  type UsageChartMeasure,
  type UsageChartSelection,
  usageChartDimensions,
} from "~/features/ai/ai-usage-chart";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import {
  formatCount,
  formatAiCost as formatUsageCost,
  formatAiCostSubtotal,
} from "~/lib/number-format";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import { useTableColumnLayout } from "~/ui/data-table/column-layout";
import {
  type CubbyColumnCollection,
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-table/table-features";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QuerySection } from "~/ui/feedback/query-section";
import { Grid } from "~/ui/layout/grid";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordList } from "~/ui/records/record-list";
import { Badge } from "~/ui/reui/badge";
import { AiCost } from "~/ui/values/ai-cost";
import { DateDisplay } from "~/ui/values/date-display";

const supportedEntityKinds = [
  "product",
  "location",
  "recipe",
  "ingredient",
  "inventory",
] as const;

type SupportedEntityKind = (typeof supportedEntityKinds)[number];
type AiUsageStatus = AiUsageEntry["status"];

const statusLabels = {
  succeeded: "Succeeded",
  failed: "Failed",
} satisfies Record<AiUsageStatus, string>;

type UsageTotals = Pick<
  AiUsageSummaryRow,
  | "inputTokens"
  | "outputTokens"
  | "chargedCost"
  | "standardCost"
  | "chargedUnpricedCount"
  | "standardUnpricedCount"
  | "failedWithoutUsageCount"
  | "savings"
  | "savingsByReason"
  | "comparedCalls"
  | "durationMs"
> & { calls: number };

const SAVINGS_REASON_LABELS = {
  plan: "plan",
  subscriberCredit: "credits",
  cache: "cache",
  discount: "discount",
} satisfies Record<keyof AiUsageSummaryRow["savingsByReason"], string>;

function isSupportedEntityKind(
  value: string | null,
): value is SupportedEntityKind {
  return supportedEntityKinds.some((entityKind) => entityKind === value);
}

function isTransport(value: string): value is AiUsageTransport {
  return Object.hasOwn(transportLabels, value);
}

function isStatus(value: string): value is AiUsageStatus {
  return Object.hasOwn(statusLabels, value);
}

const TRANSPORT_OPTIONS: readonly PickerOption[] = [
  { value: "", label: "All transports" },
  ...Object.entries(transportLabels).map(([value, label]) => ({
    value,
    label,
  })),
];

const STATUS_OPTIONS: readonly PickerOption[] = [
  { value: "", label: "All statuses" },
  ...Object.entries(statusLabels).map(([value, label]) => ({ value, label })),
];

function formatTokens(value: number | null | undefined): string {
  return formatCount(value ?? 0);
}

function formatMs(value: number): string {
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function usageTotals(rows: AiUsageSummaryRow[]): UsageTotals {
  return rows.reduce<UsageTotals>(
    (totals, row) => ({
      calls: totals.calls + row.count,
      inputTokens: totals.inputTokens + row.inputTokens,
      outputTokens: totals.outputTokens + row.outputTokens,
      chargedCost: totals.chargedCost + row.chargedCost,
      standardCost: totals.standardCost + row.standardCost,
      chargedUnpricedCount:
        totals.chargedUnpricedCount + row.chargedUnpricedCount,
      standardUnpricedCount:
        totals.standardUnpricedCount + row.standardUnpricedCount,
      failedWithoutUsageCount:
        totals.failedWithoutUsageCount + row.failedWithoutUsageCount,
      savings: totals.savings + row.savings,
      savingsByReason: mapRecord(
        recordKeys(SAVINGS_REASON_LABELS),
        (reason) =>
          totals.savingsByReason[reason] + row.savingsByReason[reason],
      ),
      comparedCalls: totals.comparedCalls + row.comparedCalls,
      durationMs: totals.durationMs + row.durationMs,
    }),
    {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      chargedCost: 0,
      standardCost: 0,
      chargedUnpricedCount: 0,
      standardUnpricedCount: 0,
      failedWithoutUsageCount: 0,
      savings: 0,
      savingsByReason: { plan: 0, subscriberCredit: 0, cache: 0, discount: 0 },
      comparedCalls: 0,
      durationMs: 0,
    },
  );
}

function savingsBreakdown(totals: UsageTotals): string {
  const parts = recordKeys(SAVINGS_REASON_LABELS)
    .filter((reason) => totals.savingsByReason[reason] !== 0)
    .map(
      (reason) =>
        `${SAVINGS_REASON_LABELS[reason]} ${formatUsageCost(totals.savingsByReason[reason])}`,
    );
  return [
    ...parts,
    `${totals.comparedCalls} of ${totals.calls} calls compared`,
  ].join(" · ");
}

function unpricedDetail(unpriced: number, totals: UsageTotals): string {
  return totals.failedWithoutUsageCount > 0
    ? `${unpriced} calls unpriced · ${totals.failedWithoutUsageCount} failed without usage`
    : `${unpriced} calls unpriced`;
}

function UsageMetric({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
}) {
  return (
    <div className="border border-border bg-card p-4">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold">{value}</div>
      {detail ? (
        <div className="text-xs text-muted-foreground">{detail}</div>
      ) : null}
    </div>
  );
}

/** Exported for the UUID-boundary regression test; not part of the page's public surface. */
export function UsageEntityLink({
  row,
}: {
  row: Pick<AiUsageEntry, "entityKind" | "entityId">;
}) {
  if (!row.entityKind || !row.entityId) {
    return <span className="text-muted-foreground">-</span>;
  }
  if (!isSupportedEntityKind(row.entityKind)) {
    return <span className="text-muted-foreground">{row.entityKind}</span>;
  }

  // AiUsage.entityId is recorded from queue/side-effect payloads that carry
  // private uuids, while EntityRefLink (byId) expects a public shortcode.
  // Never send a uuid into that boundary.
  if (parseShortcode(row.entityId)?.type !== row.entityKind) {
    return (
      <span className="text-muted-foreground">
        {row.entityKind} · {row.entityId.slice(0, 8)}
      </span>
    );
  }

  return (
    categoryReference(row.entityKind, row.entityId) ?? (
      <EntityRefLink entity={row.entityKind} id={row.entityId} />
    )
  );
}

function UsageSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="border border-border bg-card p-4"
    >
      <h2
        id={headingId}
        className="mb-2 text-xs font-semibold text-muted-foreground"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

function useUsageTable<TRow extends RowData>({
  data,
  columns,
  getRowId,
  enableSorting,
}: {
  data: TRow[];
  columns: CubbyColumnCollection<TRow>;
  getRowId: (row: TRow) => string;
  enableSorting: boolean;
}) {
  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
  });
  return useCubbyTable({
    data,
    columns: tableColumns,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
    },
    meta: { defaultLayout },
    getRowId,
    manualFiltering: true,
    manualPagination: true,
    enableSorting,
    enableRowSelection: false,
    enableCellSelection: false,
  });
}

const noSummaryRows: AiUsageSummaryRow[] = [];
const noRecentRows: AiUsageEntry[] = [];

/** SQL grouping identity, shared with the row-reconciliation regression. */
export function aiUsageSummaryRowId(
  row: Pick<
    AiUsageSummaryRow,
    | "day"
    | "feature"
    | "provider"
    | "model"
    | "transport"
    | "operation"
    | "jobKind"
    | "jobId"
    | "cacheStatus"
    | "applicationCacheStatus"
  >,
): string {
  return JSON.stringify([
    row.day,
    row.feature,
    row.provider,
    row.model,
    row.transport,
    row.operation,
    row.jobKind,
    row.jobId,
    row.cacheStatus,
    row.applicationCacheStatus,
  ]);
}

function SummaryTable({
  rows,
  error,
  onRetry,
}: {
  rows: AiUsageSummaryRow[] | undefined;
  error: unknown;
  onRetry: () => Promise<void>;
}) {
  const columns = useMemo(() => {
    const helper = createCubbyColumnHelper<AiUsageSummaryRow>();
    return createCubbyColumnCollection<AiUsageSummaryRow>((add) => {
      add(
        helper.accessor("day", {
          header: "Day",
          size: 120,
          meta: { mono: true, mobile: { slot: "subtitle", priority: 0 } },
        }),
      );
      add(
        helper.accessor("feature", {
          header: "Feature",
          size: 180,
          meta: { mobile: { slot: "title", priority: 0 } },
        }),
      );
      add(
        helper.accessor("provider", {
          header: "Provider",
          size: 120,
          meta: { mobile: { slot: "meta", priority: 10 } },
        }),
      );
      add(
        helper.accessor("model", {
          header: "Model",
          size: 180,
          meta: { mono: true, mobile: { slot: "meta", priority: 20 } },
        }),
      );
      add(
        helper.accessor((row) => transportLabels[row.transport], {
          id: "transport",
          header: "Transport",
          size: 110,
          meta: { mobile: { slot: "meta", priority: 30 } },
        }),
      );
      add(
        helper.accessor("operation", {
          header: "Operation",
          size: 200,
          meta: { mono: true, mobile: { slot: "meta", priority: 40 } },
        }),
      );
      add(
        helper.accessor((row) => row.applicationCacheStatus ?? "-", {
          id: "applicationCacheStatus",
          header: "App cache",
          size: 100,
          meta: { mobile: { slot: "meta", priority: 60 } },
        }),
      );
      add(
        helper.accessor((row) => row.cacheStatus ?? "-", {
          id: "cacheStatus",
          header: "Analysis cache",
          size: 120,
          meta: { mobile: { slot: "meta", priority: 70 } },
        }),
      );
      add(
        helper.accessor("count", {
          header: "Calls",
          size: 90,
          meta: { numeric: true, mobile: { slot: "trailing", priority: 0 } },
          cell: ({ getValue }) => formatTokens(getValue()),
        }),
      );
      add(
        helper.accessor("inputTokens", {
          header: "Input",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 80 } },
          cell: ({ getValue }) => formatTokens(getValue()),
        }),
      );
      add(
        helper.accessor("outputTokens", {
          header: "Output",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 90 } },
          cell: ({ getValue }) => formatTokens(getValue()),
        }),
      );
      add(
        helper.accessor("chargedCost", {
          header: "Charged / standard",
          size: 180,
          meta: { numeric: true, mobile: { slot: "trailing", priority: 10 } },
          cell: ({ row }) => <AiCost cost={row.original} />,
        }),
      );
      add(
        helper.accessor("durationMs", {
          header: "Duration",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 100 } },
          cell: ({ getValue }) => formatMs(getValue()),
        }),
      );
    });
  }, []);
  const table = useUsageTable({
    data: rows ?? noSummaryRows,
    columns,
    getRowId: aiUsageSummaryRowId,
    enableSorting: true,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Usage by feature, model, and day"
      withoutImages="Rows are usage tallies."
      embedded
      showColumnMenu
      error={error}
      refreshControls={{ onRefresh: onRetry, isRefreshing: false }}
      emptyState="No AI usage recorded"
    />
  );
}

function RecentTable({
  rows,
  isLoading,
  error,
  onRetry,
  filtered,
  toolbar,
}: {
  rows: AiUsageEntry[] | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => Promise<void>;
  filtered: boolean;
  toolbar: ReactNode;
}) {
  const columns = useMemo(() => {
    const helper = createCubbyColumnHelper<AiUsageEntry>();
    return createCubbyColumnCollection<AiUsageEntry>((add) => {
      add(
        helper.accessor("createdAt", {
          header: "Created",
          size: 170,
          meta: { mono: true, mobile: { slot: "subtitle", priority: 0 } },
          cell: ({ getValue }) => <DateDisplay timestamp={getValue()} />,
        }),
      );
      add(
        helper.accessor("feature", {
          header: "Feature",
          size: 180,
          meta: { mobile: { slot: "meta", priority: 10 } },
        }),
      );
      add(
        helper.accessor((row) => `${row.provider} / ${row.model}`, {
          id: "providerModel",
          header: "Provider / model",
          size: 220,
          meta: { mono: true, mobile: { slot: "meta", priority: 20 } },
        }),
      );
      add(
        helper.accessor((row) => transportLabels[row.transport], {
          id: "transport",
          header: "Transport",
          size: 110,
          meta: { mobile: { slot: "meta", priority: 30 } },
        }),
      );
      add(
        helper.accessor("status", {
          header: "Status",
          size: 110,
          meta: { mobile: { slot: "trailing", priority: 0 } },
          cell: ({ getValue }) => (
            <Badge
              variant={getValue() === "failed" ? "destructive" : "outline"}
            >
              {statusLabels[getValue()]}
            </Badge>
          ),
        }),
      );
      add(
        helper.accessor("operation", {
          header: "Operation",
          size: 220,
          meta: { mono: true, mobile: { slot: "title", priority: 0 } },
        }),
      );
      add(
        helper.accessor((row) => row.applicationCacheStatus ?? "-", {
          id: "applicationCacheStatus",
          header: "App cache",
          size: 100,
          meta: { mobile: { slot: "meta", priority: 60 } },
        }),
      );
      add(
        helper.accessor((row) => row.cacheStatus ?? "-", {
          id: "cacheStatus",
          header: "Analysis cache",
          size: 120,
          meta: { mobile: { slot: "meta", priority: 70 } },
        }),
      );
      add(
        helper.display({
          id: "entity",
          header: "Entity",
          size: 200,
          meta: { mobile: { slot: "meta", priority: 40 } },
          cell: ({ row }) => <UsageEntityLink row={row.original} />,
        }),
      );
      add(
        helper.accessor("inputTokens", {
          header: "Input",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 80 } },
          cell: ({ getValue }) => formatTokens(getValue()),
        }),
      );
      add(
        helper.accessor("outputTokens", {
          header: "Output",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 90 } },
          cell: ({ getValue }) => formatTokens(getValue()),
        }),
      );
      add(
        helper.accessor("chargedCost", {
          header: "Charged / standard",
          size: 180,
          meta: { numeric: true, mobile: { slot: "trailing", priority: 10 } },
          cell: ({ row }) => <AiCost cost={row.original} />,
        }),
      );
      add(
        helper.accessor("durationMs", {
          header: "Duration",
          size: 100,
          meta: { numeric: true, mobile: { slot: "meta", priority: 100 } },
          cell: ({ getValue }) => formatMs(getValue()),
        }),
      );
    });
  }, []);
  const table = useUsageTable({
    data: rows ?? noRecentRows,
    columns,
    getRowId: (row) => row.id,
    // Rows arrive newest-first from a server-limited window; a local sort
    // would only reorder that window.
    enableSorting: false,
  });

  return (
    <RTable
      table={table}
      ariaLabel="Recent AI calls"
      withoutImages="Rows are model calls."
      embedded
      showColumnMenu
      additionalToolbarContent={toolbar}
      isLoading={isLoading}
      error={error}
      refreshControls={{ onRefresh: onRetry, isRefreshing: false }}
      emptyState={
        filtered ? "No recent calls match these filters." : "No recent calls"
      }
    />
  );
}

function DimensionSelect({
  label,
  allLabel,
  options,
  value,
  onChange,
}: {
  label: string;
  allLabel: string;
  options: string[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const choices = useMemo<PickerOption[]>(
    () => [
      { value: "", label: allLabel },
      ...options.map((option) => ({ value: option, label: option })),
    ],
    [allLabel, options],
  );
  return (
    <Picker
      label={label}
      className="w-44"
      options={choices}
      value={value ?? ""}
      onValueChange={(next) => onChange(next || undefined)}
    />
  );
}

/** The summary window the Usage tab opens with; the route loader starts it. */
export const AI_USAGE_DEFAULT_DAYS = 7;

const USAGE_METRICS = [
  "Calls",
  "Tokens",
  "Charged cost",
  "Standard cost",
  "Savings",
  "Provider time",
] as const;

export function AiUsagePage() {
  const [days, setDays] = useState(AI_USAGE_DEFAULT_DAYS);
  const [recentLimit, setRecentLimit] = useState(50);
  const [filters, setFilters] = useState<Omit<AiUsageRecentFilters, "query">>(
    {},
  );
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery] = useDebouncedValue(queryText.trim(), { wait: 300 });
  const recentFilters = useMemo<AiUsageRecentFilters>(
    () => ({ ...filters, query: debouncedQuery || undefined }),
    [filters, debouncedQuery],
  );
  const filtered = Object.values(recentFilters).some(Boolean);
  const filterOptionsQuery = useQuery(ai.usageFilterOptions.queryOptions());
  // Filters travel to the server so they apply before the row limit; a local
  // filter over the newest rows would hide older matches.
  const recentQuery = useQuery({
    ...ai.usageRecent.queryOptions({
      limit: recentLimit,
      filters: filtered ? recentFilters : undefined,
    }),
    placeholderData: keepPreviousData,
  });
  const refreshRecent = async () => {
    await Promise.all([recentQuery.refetch(), filterOptionsQuery.refetch()]);
  };
  const [chartDimension, setChartDimension] =
    useState<UsageChartDimension>("feature");
  const [chartMeasure, setChartMeasure] =
    useState<UsageChartMeasure>("charged");
  const [chartSelection, setChartSelection] =
    useState<UsageChartSelection | null>(null);
  const setFilter = <K extends keyof typeof filters>(
    key: K,
    value: (typeof filters)[K],
  ) => setFilters((current) => ({ ...current, [key]: value }));

  const recentToolbar = (
    <Row gap="sm" align="center" wrap>
      <Input
        aria-label="Search recent calls"
        placeholder="Search calls…"
        className="w-48"
        value={queryText}
        onChange={(event) => setQueryText(event.target.value)}
      />
      <Picker
        mode="choose"
        label="Transport"
        className="w-40"
        options={TRANSPORT_OPTIONS}
        value={filters.transport ?? ""}
        onValueChange={(value) =>
          setFilter(
            "transport",
            value != null && isTransport(value) ? value : undefined,
          )
        }
      />
      <Picker
        mode="choose"
        label="Status"
        className="w-36"
        options={STATUS_OPTIONS}
        value={filters.status ?? ""}
        onValueChange={(value) =>
          setFilter(
            "status",
            value != null && isStatus(value) ? value : undefined,
          )
        }
      />
      <DimensionSelect
        label="Provider"
        allLabel="All providers"
        options={filterOptionsQuery.data?.provider ?? []}
        value={filters.provider}
        onChange={(value) => setFilter("provider", value)}
      />
      <DimensionSelect
        label="Model"
        allLabel="All models"
        options={filterOptionsQuery.data?.model ?? []}
        value={filters.model}
        onChange={(value) => setFilter("model", value)}
      />
      <DimensionSelect
        label="Feature"
        allLabel="All features"
        options={filterOptionsQuery.data?.feature ?? []}
        value={filters.feature}
        onChange={(value) => setFilter("feature", value)}
      />
      <Button
        type="button"
        variant="outline"
        onClick={refreshRecent}
        disabled={recentQuery.isFetching || filterOptionsQuery.isFetching}
      >
        Refresh recent calls
      </Button>
      {filtered ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setFilters({});
            setQueryText("");
          }}
        >
          Clear
        </Button>
      ) : null}
    </Row>
  );

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Row gap="sm" wrap>
          {[7, 30, 90].map((value) => (
            <Button
              key={value}
              type="button"
              variant={days === value ? "secondary" : "outline"}
              onClick={() => setDays(value)}
            >
              {value}d
            </Button>
          ))}
        </Row>
        <Row gap="sm" align="center" wrap>
          <span className="text-sm text-muted-foreground">Recent calls</span>
          {[25, 50, 100, 200].map((value) => (
            <Button
              key={value}
              type="button"
              variant={recentLimit === value ? "secondary" : "outline"}
              onClick={() => setRecentLimit(value)}
            >
              {value}
            </Button>
          ))}
        </Row>
      </Row>

      {/* A new window mounts a fresh boundary, so the previous window's
          figures never stand in for the selected one. */}
      <QuerySection
        key={hashKey(ai.usageSummary.queryKey({ days }))}
        title="AI usage summary"
        fallback={<UsageSummaryPlaceholder />}
      >
        <UsageSummary
          days={days}
          dimension={chartDimension}
          onDimensionChange={setChartDimension}
          measure={chartMeasure}
          onMeasureChange={setChartMeasure}
          selection={chartSelection}
          onSelect={setChartSelection}
        />
      </QuerySection>

      <UsageSection title="Recent calls">
        {filterOptionsQuery.error ? (
          <ErrorDisplay
            error={filterOptionsQuery.error}
            onRetry={async () => {
              await filterOptionsQuery.refetch();
            }}
          />
        ) : null}
        <RecentTable
          rows={recentQuery.error ? undefined : recentQuery.data?.items}
          isLoading={recentQuery.isLoading}
          error={recentQuery.error}
          onRetry={refreshRecent}
          filtered={filtered}
          toolbar={recentToolbar}
        />
      </UsageSection>
    </Stack>
  );
}

/** The window's figures, daily chart and grouped table, from one summary read. */
function UsageSummary({
  days,
  dimension,
  onDimensionChange,
  measure,
  onMeasureChange,
  selection,
  onSelect,
}: {
  days: number;
  dimension: UsageChartDimension;
  onDimensionChange: (dimension: UsageChartDimension) => void;
  measure: UsageChartMeasure;
  onMeasureChange: (measure: UsageChartMeasure) => void;
  selection: UsageChartSelection | null;
  onSelect: (selection: UsageChartSelection | null) => void;
}) {
  const summaryQuery = useSuspenseQuery(ai.usageSummary.queryOptions({ days }));
  const summaryRows = summaryQuery.error ? undefined : summaryQuery.data.items;
  const totals = useMemo(() => usageTotals(summaryRows ?? []), [summaryRows]);
  const selectedSummaryRows = useMemo(
    () =>
      selection
        ? summaryRows?.filter(
            (row) => row[selection.dimension] === selection.value,
          )
        : summaryRows,
    [summaryRows, selection],
  );
  return (
    <>
      {!summaryQuery.error ? (
        <Grid cols="summary">
          <UsageMetric label="Calls" value={formatTokens(totals.calls)} />
          <UsageMetric
            label="Tokens"
            value={formatTokens(totals.inputTokens + totals.outputTokens)}
            detail={`${formatTokens(totals.inputTokens)} in / ${formatTokens(
              totals.outputTokens,
            )} out`}
          />
          <UsageMetric
            label="Charged cost"
            value={formatAiCostSubtotal(
              totals.chargedCost,
              totals.chargedUnpricedCount,
              totals.calls,
            )}
            detail={unpricedDetail(totals.chargedUnpricedCount, totals)}
          />
          <UsageMetric
            label="Standard cost"
            value={formatAiCostSubtotal(
              totals.standardCost,
              totals.standardUnpricedCount,
              totals.calls,
            )}
            detail={unpricedDetail(totals.standardUnpricedCount, totals)}
          />
          <UsageMetric
            label="Savings"
            value={
              totals.comparedCalls > 0
                ? formatUsageCost(totals.savings)
                : "unavailable"
            }
            detail={savingsBreakdown(totals)}
          />
          <UsageMetric
            label="Provider time"
            value={formatMs(totals.durationMs)}
          />
        </Grid>
      ) : null}

      <UsageSection title="Cost by day">
        {summaryQuery.error ? (
          <ErrorDisplay
            error={summaryQuery.error}
            onRetry={async () => {
              await summaryQuery.refetch();
            }}
          />
        ) : (
          <AiUsageChart
            rows={summaryRows ?? []}
            days={days}
            dimension={dimension}
            onDimensionChange={onDimensionChange}
            measure={measure}
            onMeasureChange={onMeasureChange}
            selection={selection}
            onSelect={onSelect}
          />
        )}
      </UsageSection>

      <UsageSection title="Usage by feature / model / day">
        {selection ? (
          <Row gap="sm" align="center">
            <Badge variant="secondary">
              {usageChartDimensions[selection.dimension]}: {selection.value}
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onSelect(null)}
            >
              Clear
            </Button>
          </Row>
        ) : null}
        <SummaryTable
          rows={selectedSummaryRows}
          error={summaryQuery.error}
          onRetry={async () => {
            await summaryQuery.refetch();
          }}
        />
      </UsageSection>
    </>
  );
}

/** The summary's figure cards, chart frame and table rows as static boxes. */
function UsageSummaryPlaceholder() {
  return (
    <>
      <Grid cols="summary" aria-busy aria-label="Loading AI usage">
        {USAGE_METRICS.map((label) => (
          <UsageMetric
            key={label}
            label={label}
            value={<Skeleton className="my-1 h-6 w-20" />}
          />
        ))}
      </Grid>
      <UsageSection title="Cost by day">
        <AiUsageChartPlaceholder />
      </UsageSection>
      <UsageSection title="Usage by feature / model / day">
        <RecordList
          aria-label="Usage by feature, model, and day"
          state={{ status: "pending", rows: 6 }}
        />
      </UsageSection>
    </>
  );
}
