import type {
  AiUsageEntry,
  AiUsageRecentFilters,
  AiUsageSummaryRow,
  AiUsageTransport,
} from "@cubby/schemas/ai";
import { AI_USAGE_TRANSPORT_LABELS as transportLabels } from "@cubby/schemas/telemetry";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { hashKey, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type {
  CellData,
  ColumnFiltersState,
  RowData,
} from "@tanstack/react-table";
import { type ReactNode, useCallback, useId, useMemo, useState } from "react";

import { AiLaddersMatrix } from "~/domains/ai/ui/ai-ladders-matrix";
import {
  AiUsageChart,
  AiUsageChartPlaceholder,
  type UsageChartDimension,
  type UsageChartMeasure,
  type UsageChartSelection,
  usageChartDimensions,
} from "~/domains/ai/ui/ai-usage-chart";
import { AI_USAGE_DEFAULT_DAYS } from "~/domains/system/ui/infra-search";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { AiCost } from "~/ui/data-ink/ai-cost";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  columnFiltersToStringMap,
  type FilterBarField,
  filterStateToBarFilters,
  stringRecordToColumnFilters,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  type CubbyColumnCollection,
  type CubbyColumnDef,
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordList } from "~/ui/domain/record-list";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { NoneValue } from "~/ui/primitives/none-value";
import { QuerySection } from "~/ui/primitives/query-section";
import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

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

const TRANSPORT_OPTIONS: PickerOption[] = Object.entries(transportLabels).map(
  ([value, label]) => ({
    value,
    label,
  }),
);

const STATUS_OPTIONS: PickerOption[] = Object.entries(statusLabels).map(
  ([value, label]) => ({ value, label }),
);

function formatTokens(value: number | null | undefined): string {
  return formatCount(value ?? 0);
}

/** Exported for the UUID-boundary regression test; not part of the page's public surface. */
export function UsageEntityLink({
  row,
}: {
  row: Pick<AiUsageEntry, "entityKind" | "entityId">;
}) {
  if (!row.entityKind || !row.entityId) {
    return <NoneValue />;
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

  return <EntityRefLink entity={row.entityKind} id={row.entityId} />;
}

function UsageSection({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="rounded-sheet border border-border bg-card p-4"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2
          id={headingId}
          className="text-base font-semibold text-foreground-strong"
        >
          {title}
        </h2>
        {aside}
      </div>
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

type SharedUsageRow = Pick<
  AiUsageEntry,
  | "applicationCacheStatus"
  | "cacheStatus"
  | "inputTokens"
  | "outputTokens"
  | "chargedCost"
  | "standardCost"
  | "durationMs"
>;

function transportColumn<TRow extends Pick<AiUsageEntry, "transport">>(
  helper: ReturnType<typeof createCubbyColumnHelper<TRow>>,
) {
  return helper.accessor((row) => transportLabels[row.transport], {
    id: "transport",
    header: "Transport",
    size: 110,
  });
}

function addUsageColumns<
  TRow extends SharedUsageRow,
  TContext extends CellData,
>(
  add: <TValue extends CellData>(column: CubbyColumnDef<TRow, TValue>) => void,
  contextColumn: CubbyColumnDef<TRow, TContext>,
) {
  const helper = createCubbyColumnHelper<TRow>();
  add(
    helper.accessor((row) => row.applicationCacheStatus ?? "—", {
      id: "applicationCacheStatus",
      header: "App cache",
      size: 100,
    }),
  );
  add(
    helper.accessor((row) => row.cacheStatus ?? "—", {
      id: "cacheStatus",
      header: "Analysis cache",
      size: 120,
    }),
  );
  add(contextColumn);
  add(
    helper.accessor((row) => row.inputTokens, {
      id: "inputTokens",
      header: "Input",
      size: 100,
      meta: { numeric: true },
      cell: ({ getValue }) => formatTokens(getValue()),
    }),
  );
  add(
    helper.accessor((row) => row.outputTokens, {
      id: "outputTokens",
      header: "Output",
      size: 100,
      meta: { numeric: true },
      cell: ({ getValue }) => formatTokens(getValue()),
    }),
  );
  add(
    helper.accessor((row) => row.chargedCost, {
      id: "chargedCost",
      header: "Charged / standard",
      size: 180,
      meta: { numeric: true },
      cell: ({ row }) => <AiCost cost={row.original} />,
    }),
  );
  add(
    helper.accessor((row) => row.durationMs, {
      id: "durationMs",
      header: "Duration",
      size: 100,
      meta: { numeric: true },
      cell: ({ getValue }) => formatDuration(getValue()),
    }),
  );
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
          meta: { mono: true },
        }),
      );
      add(
        helper.accessor("feature", {
          header: "Feature",
          size: 180,
        }),
      );
      add(
        helper.accessor("provider", {
          header: "Provider",
          size: 120,
        }),
      );
      add(
        helper.accessor("model", {
          header: "Model",
          size: 180,
          meta: { mono: true },
        }),
      );
      add(transportColumn(helper));
      add(
        helper.accessor("operation", {
          header: "Operation",
          size: 200,
          meta: { mono: true },
        }),
      );
      addUsageColumns(
        add,
        helper.accessor("count", {
          header: "Calls",
          size: 90,
          meta: { numeric: true },
          cell: ({ getValue }) => formatTokens(getValue()),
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
      refreshControls={{ onRefresh: onRetry }}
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
}: {
  rows: AiUsageEntry[] | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => Promise<void>;
  filtered: boolean;
}) {
  const columns = useMemo(() => {
    const helper = createCubbyColumnHelper<AiUsageEntry>();
    return createCubbyColumnCollection<AiUsageEntry>((add) => {
      add(
        helper.accessor("createdAt", {
          header: "Created",
          size: 170,
          meta: { mono: true },
          cell: ({ getValue }) => <DateDisplay timestamp={getValue()} />,
        }),
      );
      add(
        helper.accessor("feature", {
          header: "Feature",
          size: 180,
        }),
      );
      add(
        helper.accessor((row) => `${row.provider} / ${row.model}`, {
          id: "providerModel",
          header: "Provider / model",
          size: 220,
          meta: { mono: true },
        }),
      );
      add(transportColumn(helper));
      add(
        helper.accessor("status", {
          header: "Status",
          size: 110,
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
          meta: { mono: true },
        }),
      );
      addUsageColumns(
        add,
        helper.display({
          id: "entity",
          header: "Entity",
          size: 200,
          cell: ({ row }) => <UsageEntityLink row={row.original} />,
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
      isLoading={isLoading}
      error={error}
      refreshControls={{ onRefresh: onRetry }}
      emptyState={
        filtered ? "No recent calls match these filters." : "No recent calls"
      }
    />
  );
}

const USAGE_WINDOW_OPTIONS: readonly PickerOption[] = [
  AI_USAGE_DEFAULT_DAYS,
  30,
  90,
].map((value) => ({ value: String(value), label: `${formatCount(value)}d` }));
const RECENT_LIMIT_OPTIONS: readonly PickerOption[] = [25, 50, 100, 200].map(
  (value) => ({ value: String(value), label: formatCount(value) }),
);

const USAGE_METRICS = [
  "Calls",
  "Charged cost",
  "Standard API equiv",
  "Savings",
  "Error rate",
] as const;

export function AiUsagePage() {
  const [days, setDays] = useState(AI_USAGE_DEFAULT_DAYS);
  const [recentLimit, setRecentLimit] = useState(50);
  const [recentFilters, setRecentFilters] = useState<AiUsageRecentFilters>({});
  const queryFilters = useMemo<AiUsageRecentFilters>(
    () => ({
      ...recentFilters,
      query: recentFilters.query?.trim() || undefined,
    }),
    [recentFilters],
  );
  const filtered = Object.values(queryFilters).some(Boolean);
  const filterOptionsQuery = useQuery(ai.usageFilterOptions.queryOptions());
  // Filters travel to the server so they apply before the row limit; a local
  // filter over the newest rows would hide older matches.
  const recentQuery = useQuery({
    ...ai.usageRecent.queryOptions({
      limit: recentLimit,
      filters: filtered ? queryFilters : undefined,
    }),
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

  const recentFilterFields = useMemo<FilterBarField[]>(
    () => [
      { key: "query", label: "Recent calls", type: "text" },
      {
        key: "transport",
        label: "Transport",
        type: "select",
        options: TRANSPORT_OPTIONS,
      },
      {
        key: "status",
        label: "Status",
        type: "select",
        options: STATUS_OPTIONS,
      },
      {
        key: "provider",
        label: "Provider",
        type: "select",
        options: (filterOptionsQuery.data?.provider ?? []).map((value) => ({
          value,
          label: value,
        })),
      },
      {
        key: "model",
        label: "Model",
        type: "select",
        options: (filterOptionsQuery.data?.model ?? []).map((value) => ({
          value,
          label: value,
        })),
      },
      {
        key: "feature",
        label: "Feature",
        type: "select",
        options: (filterOptionsQuery.data?.feature ?? []).map((value) => ({
          value,
          label: value,
        })),
      },
    ],
    [
      filterOptionsQuery.data?.feature,
      filterOptionsQuery.data?.model,
      filterOptionsQuery.data?.provider,
    ],
  );

  const externalRecentFilters = useMemo(
    () =>
      filterStateToBarFilters(
        stringRecordToColumnFilters(recentFilters),
        recentFilterFields,
      ),
    [recentFilterFields, recentFilters],
  );

  const commitRecentFilters = useCallback(
    (columnFilters: ColumnFiltersState) => {
      const values = columnFiltersToStringMap(columnFilters);
      const transport = values.get("transport");
      const status = values.get("status");
      setRecentFilters({
        query: values.get("query") || undefined,
        transport: transport && isTransport(transport) ? transport : undefined,
        status: status && isStatus(status) ? status : undefined,
        provider: values.get("provider") || undefined,
        model: values.get("model") || undefined,
        feature: values.get("feature") || undefined,
      });
    },
    [],
  );

  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters: externalRecentFilters,
    fields: recentFilterFields,
    commit: commitRecentFilters,
  });

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Picker
          mode="segmented"
          label="Usage window"
          options={USAGE_WINDOW_OPTIONS}
          value={String(days)}
          onValueChange={(value) => {
            if (value) setDays(Number(value));
          }}
        />
      </Row>

      {/* A new window mounts a fresh boundary, so the previous window's
          figures never stand in for the selected one. */}
      <QuerySection
        key={hashKey(ai.ladderOverview.queryKey({ days }))}
        title="AI ladders and spend"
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

      <UsageSection
        title="Recent calls"
        aside={
          <Row gap="xs" align="center">
            <span aria-hidden className="text-xs text-muted-foreground">
              Limit
            </span>
            <Picker
              mode="segmented"
              compact
              label="Recent calls limit"
              options={RECENT_LIMIT_OPTIONS}
              value={String(recentLimit)}
              onValueChange={(value) => {
                if (value) setRecentLimit(Number(value));
              }}
            />
          </Row>
        }
      >
        <Stack gap="sm">
          {filterOptionsQuery.error ? (
            <InlineLoadFailure
              title="recent call filters"
              error={filterOptionsQuery.error}
              isRetrying={filterOptionsQuery.isFetching}
              onRetry={async () => {
                await filterOptionsQuery.refetch();
              }}
            />
          ) : null}
          <FilterBar
            fields={recentFilterFields}
            filters={draftFilters}
            onChange={handleChange}
            searchKey="query"
            searchPlaceholder="Search calls…"
            trailingSlot={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={refreshRecent}
                disabled={
                  recentQuery.isFetching || filterOptionsQuery.isFetching
                }
              >
                Refresh recent calls
              </Button>
            }
          />
          <RecentTable
            rows={recentQuery.error ? undefined : recentQuery.data?.items}
            isLoading={recentQuery.isLoading}
            error={recentQuery.error}
            onRetry={refreshRecent}
            filtered={filtered}
          />
        </Stack>
      </UsageSection>
    </Stack>
  );
}

/** The window's routing ladders, funding state, daily chart and grouped table, from one overview read. */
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
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const isBreakdownOpen = breakdownOpen || selection !== null;
  const overviewQuery = useSuspenseQuery({
    ...ai.ladderOverview.queryOptions({ days }),
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
  const overview = overviewQuery.data;
  const summaryRows = overviewQuery.error ? undefined : overview.summary;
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
      <section id="ai-funding" aria-label="AI routing ladders and funding">
        <AiLaddersMatrix overview={overview} />
      </section>

      <UsageSection title="Cost by day">
        {overviewQuery.error ? (
          <InlineLoadFailure
            title="AI cost summary"
            error={overviewQuery.error}
            isRetrying={overviewQuery.isFetching}
            onRetry={async () => {
              await overviewQuery.refetch();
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

      <section
        aria-label="Usage by feature, model, and day"
        className="rounded-sheet border border-border bg-card p-4"
      >
        <DisclosureRoot
          state={{
            open: isBreakdownOpen,
            onOpenChange: (next) => {
              setBreakdownOpen(next);
              if (!next && selection) onSelect(null);
            },
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DisclosureTrigger className="text-xs font-semibold text-muted-foreground">
              Usage by feature / model / day (
              {formatCount(selectedSummaryRows?.length ?? 0)} rows)
            </DisclosureTrigger>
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
          </div>
          <DisclosureBody className="pt-3">
            <SummaryTable
              rows={selectedSummaryRows}
              error={overviewQuery.error}
              onRetry={async () => {
                await overviewQuery.refetch();
              }}
            />
          </DisclosureBody>
        </DisclosureRoot>
      </section>
    </>
  );
}

/** The summary's figure strip, chart frame and table rows as static boxes. */
function UsageSummaryPlaceholder() {
  return (
    <>
      <KeyNumbers
        layout="strip"
        label="Loading AI usage"
        items={USAGE_METRICS.map((label) => ({
          id: label,
          label,
          value: null,
          pending: true,
        }))}
      />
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
