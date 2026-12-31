import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type {
  ExpenseAnalyzeAggregate,
  ExpenseAnalyzeColumnDimension,
  ExpenseAnalyzeComparison,
  ExpenseAnalyzeOut,
  ExpenseAnalyzeReadyOut,
  ExpenseAnalyzeRowDimension,
  ExpenseFilters,
} from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import type { CellData, SortingState } from "@tanstack/react-table";
import { cn } from "cn";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { RecordBucketLabel } from "~/entity/components/record-labels";
import RTable from "~/entity/table/table";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { copyText } from "~/lib/clipboard";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { addSuggested } from "~/lib/suggested-spend";
import { RelationalMatrix } from "~/ui/data-ink/matrix/relational-matrix";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnDef,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  canSwapExpenseAnalyzeAxes,
  DEFAULT_EXPENSE_ANALYZE_CONFIG,
  type ExpenseAnalyzeConfig,
  type ExpenseAnalyzeMetric,
  type ExpenseAnalyzeProjection,
  canCompareExpenseAnalysis,
  normalizeExpenseAnalyzeConfig,
  swapExpenseAnalyzeAxes,
} from "./expense-analyze-config";
import {
  expenseAnalyzeCsv,
  expenseAnalyzeCsvFilename,
} from "./expense-analyze-csv";
import { signedCredits } from "./expense-summary-metrics";
import { type SuggestedBasis, SuggestedSpendNote } from "./suggested-spend";

const METRICS: readonly { value: ExpenseAnalyzeMetric; label: string }[] = [
  { value: "net", label: "Net" },
  { value: "actual", label: "Actual" },
  { value: "committed", label: "Committed" },
  { value: "credits", label: "Credits" },
  { value: "count", label: "Count" },
];

const ROW_DIMENSIONS: readonly {
  value: ExpenseAnalyzeRowDimension;
  label: string;
}[] = [
  { value: "trade", label: "Trade" },
  { value: "costType", label: "Cost category" },
  { value: "month", label: "Month" },
  { value: "spendingCategory", label: "Spending category" },
  { value: "productCategory", label: "Item category" },
  { value: "project", label: "Project" },
  { value: "vendor", label: "Vendor" },
];

/** Axes whose buckets name records, so their labels lead with the record mark. */
const BUCKET_ENTITY = {
  spendingCategory: "spendingCategory",
  productCategory: "productCategory",
  project: "project",
} as const satisfies Partial<
  Record<ExpenseAnalyzeRowDimension, ShortcodeEntity>
>;
const isBucketEntityDimension = (
  dimension: ExpenseAnalyzeRowDimension | null,
): dimension is keyof typeof BUCKET_ENTITY =>
  dimension !== null && Object.hasOwn(BUCKET_ENTITY, dimension);
const bucketEntity = (dimension: ExpenseAnalyzeRowDimension | null) =>
  isBucketEntityDimension(dimension) ? BUCKET_ENTITY[dimension] : null;

const COLUMN_DIMENSIONS: readonly {
  value: ExpenseAnalyzeColumnDimension;
  label: string;
}[] = [
  { value: "trade", label: "Trade" },
  { value: "costType", label: "Cost category" },
  { value: "month", label: "Month" },
  { value: "spendingCategory", label: "Spending category" },
  { value: "productCategory", label: "Item category" },
  { value: "vendor", label: "Vendor" },
];

const PROJECTIONS: readonly {
  value: ExpenseAnalyzeProjection;
  label: string;
}[] = [
  { value: "current", label: "Current" },
  { value: "previous", label: "Previous" },
  { value: "delta", label: "Delta" },
  { value: "percent", label: "Delta %" },
];

const EMPTY_AGGREGATE: ExpenseAnalyzeAggregate = {
  actual: 0,
  committed: 0,
  credits: 0,
  net: 0,
  count: 0,
  unpricedCount: 0,
};

function ExpenseAnalysisResult({
  isLoading,
  isError,
  data,
  filters,
  metric,
  projection,
  onRetry,
  onOpenLedger,
}: {
  isLoading: boolean;
  isError: boolean;
  data: ExpenseAnalyzeOut | undefined;
  filters: ExpenseFilters;
  metric: ExpenseAnalyzeMetric;
  projection: ExpenseAnalyzeProjection;
  onRetry: () => void;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  if (isLoading) {
    return (
      <output aria-label="Loading analysis" className="block">
        <Skeleton className="h-52 w-full rounded-sheet" />
      </output>
    );
  }
  if (isError) {
    return (
      <Row
        align="center"
        gap="sm"
        className="border border-destructive/30 p-4 text-sm"
      >
        Couldn&apos;t load this analysis.
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </Row>
    );
  }
  if (data?.status === "too_large") {
    return (
      <div className="border border-border p-4 text-sm">
        This analysis has at least {formatCount(data.observedAtLeast)} buckets,
        beyond its {formatCount(data.limit)} bucket limit. Narrow the Ledger
        filters and try again.
      </div>
    );
  }
  if (!data) return null;
  if (data.rows.length === 0) {
    return (
      <EmptyState size="inline">
        No aggregate buckets match the current Ledger filters.
      </EmptyState>
    );
  }
  if (data.columnDimension) {
    return (
      <ExpenseAnalyzeCrossTab
        data={data}
        filters={filters}
        metric={metric}
        projection={
          data.comparison.mode === "previousPeriod" ? projection : "current"
        }
        onOpenLedger={onOpenLedger}
      />
    );
  }
  return (
    <ExpenseAnalyzeOneDimension
      key={data.comparison.mode}
      data={data}
      filters={filters}
      comparison={data.comparison.mode}
      metric={metric}
      onOpenLedger={onOpenLedger}
    />
  );
}

function selectedOptionValue<TValue extends string>(
  value: string,
  options: readonly { value: TValue }[],
): TValue | undefined {
  return options.find((option) => option.value === value)?.value;
}

type ExpenseAnalyzeRequest = Parameters<typeof expense.analyze.queryOptions>[0];
type ExpenseAnalyzeQuery = ReturnType<typeof expense.analyze.queryOptions>;

interface ExpenseAnalysisDownload {
  filename: string;
  content: string;
}

export interface ExpenseAggregateExplorerOperations {
  analyze: (request: ExpenseAnalyzeRequest) => ExpenseAnalyzeQuery;
  browser: {
    copyText: (value: string) => Promise<boolean>;
    downloadCsv: (download: ExpenseAnalysisDownload) => void;
  };
}

function downloadExpenseAnalysisCsv({
  filename,
  content,
}: ExpenseAnalysisDownload) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

const productionOperations: ExpenseAggregateExplorerOperations = {
  analyze: expense.analyze.queryOptions,
  browser: { copyText, downloadCsv: downloadExpenseAnalysisCsv },
};

export interface ExpenseAnalyzeTableRow {
  id: string;
  label: string;
  emoji: string | null;
  filter: Record<string, string>;
  current: ExpenseAnalyzeAggregate;
  previous: ExpenseAnalyzeAggregate | null;
}

export function initialExpenseAnalyzeSorting(
  comparison: ExpenseAnalyzeComparison,
): SortingState {
  return [{ id: comparison === "none" ? "net" : "current", desc: true }];
}

export function expenseAnalyzeDrilldownFilter(
  data: ExpenseAnalyzeReadyOut,
  projection: ExpenseAnalyzeProjection,
  axisFilter: Record<string, string>,
  filters: Pick<ExpenseFilters, "dateFrom" | "dateTo"> = {},
): Record<string, string> | null {
  if (projection === "current") {
    const { dateFrom, dateTo } = axisFilter;
    return {
      ...axisFilter,
      ...(dateFrom && filters.dateFrom && filters.dateFrom > dateFrom
        ? { dateFrom: filters.dateFrom }
        : {}),
      ...(dateTo && filters.dateTo && filters.dateTo < dateTo
        ? { dateTo: filters.dateTo }
        : {}),
    };
  }
  if (projection !== "previous" || !data.comparison.previousRange) return null;
  return { ...axisFilter, ...data.comparison.previousRange };
}

function addAggregate(
  left: ExpenseAnalyzeAggregate,
  right: ExpenseAnalyzeAggregate,
): ExpenseAnalyzeAggregate {
  return {
    actual: left.actual + right.actual,
    committed: left.committed + right.committed,
    credits: left.credits + right.credits,
    net: left.net + right.net,
    count: left.count + right.count,
    unpricedCount: left.unpricedCount + right.unpricedCount,
    suggestedNet: addSuggested(left.suggestedNet, right.suggestedNet),
  };
}

type CellTotals = {
  current: ExpenseAnalyzeAggregate;
  previous: ExpenseAnalyzeAggregate | null;
};

/**
 * A metric as it reads, so the parts add up to net: the server's credits are a
 * magnitude and show negative. Everything drawn, sorted or compared reads this.
 */
function metricValue(
  aggregate: ExpenseAnalyzeAggregate,
  metric: ExpenseAnalyzeMetric,
): number {
  return metric === "credits"
    ? signedCredits(aggregate.credits)
    : aggregate[metric];
}

const metricPair = (
  { current, previous }: CellTotals,
  metric: ExpenseAnalyzeMetric,
): [current: number, previous: number | null] => [
  metricValue(current, metric),
  previous && metricValue(previous, metric),
];

/** Money coming back takes the credit green wherever its amount shows. */
const creditTone = (value: number | null, metric: ExpenseAnalyzeMetric) =>
  metric === "credits" && value !== null && value < 0
    ? "text-positive"
    : undefined;

function valueForProjection(
  current: number,
  previous: number | null,
  projection: ExpenseAnalyzeProjection,
) {
  if (projection === "current") return current;
  if (projection === "previous") return previous;
  if (previous === null) return null;
  if (projection === "delta") return current - previous;
  if (previous === 0) return current === 0 ? null : Number.POSITIVE_INFINITY;
  return (current - previous) / Math.abs(previous);
}

/** `suggestedNet` is a part of net, so only a current net can name it. */
function expenseAnalyzeSuggestedBasis(
  metric: ExpenseAnalyzeMetric,
  projection: ExpenseAnalyzeProjection,
): SuggestedBasis {
  if (projection === "previous") return "previous";
  if (projection !== "current") return "comparison";
  return metric === "net" ? "currentAmount" : "current";
}

function formatMetric(value: number | null, metric: ExpenseAnalyzeMetric) {
  if (value === null) return "—";
  return metric === "count" ? formatCount(value) : formatCurrency(value);
}

export function formatExpenseAnalyzeValue(
  current: number,
  previous: number | null,
  metric: ExpenseAnalyzeMetric,
  projection: ExpenseAnalyzeProjection,
) {
  const value = valueForProjection(current, previous, projection);
  if (projection !== "percent") return formatMetric(value, metric);
  if (value === null) return "—";
  if (value === Number.POSITIVE_INFINITY) return "New";
  return formatPercent(value, { signDisplay: "exceptZero" });
}

export { canCompareExpenseAnalysis } from "./expense-analyze-config";

export function buildExpenseAnalyzeTableRows(
  data: ExpenseAnalyzeReadyOut,
): ExpenseAnalyzeTableRow[] {
  const currentByRow = new Map<string, ExpenseAnalyzeAggregate>();
  const previousByRow = new Map<string, ExpenseAnalyzeAggregate>();
  for (const cell of data.cells) {
    currentByRow.set(
      cell.rowKey,
      addAggregate(
        currentByRow.get(cell.rowKey) ?? EMPTY_AGGREGATE,
        cell.current,
      ),
    );
    if (cell.previous) {
      previousByRow.set(
        cell.rowKey,
        addAggregate(
          previousByRow.get(cell.rowKey) ?? EMPTY_AGGREGATE,
          cell.previous,
        ),
      );
    }
  }
  return data.rows.map((bucket) => ({
    id: bucket.key,
    label: bucket.label,
    emoji: bucket.emoji,
    filter: bucket.filter,
    current: currentByRow.get(bucket.key) ?? EMPTY_AGGREGATE,
    previous: previousByRow.get(bucket.key) ?? null,
  }));
}

function tailLabel(data: ExpenseAnalyzeReadyOut) {
  if (data.columnDimension || data.rowDimension === "month")
    return "Not represented in this grid";
  if (data.rowDimension === "project") return "Unattributed to a project";
  if (data.rowDimension === "vendor") return "Unattributed to a vendor";
  if (data.rowDimension === "trade") return "Charges not allocated to an item";
  return "Not represented in this grid";
}

function hasExcludedBuckets(dimension: ExpenseAnalyzeRowDimension | null) {
  return (
    dimension === "project" ||
    dimension === "vendor" ||
    dimension === "trade" ||
    dimension === "spendingCategory"
  );
}

function hasAllocatedBuckets(dimension: ExpenseAnalyzeRowDimension | null) {
  return dimension !== null && dimension !== "month" && dimension !== "vendor";
}

export function expenseAnalyzeGridTotalFilter(
  data: ExpenseAnalyzeReadyOut,
  filters: Pick<ExpenseFilters, "dateFrom" | "dateTo"> = {},
): Record<string, string> | null {
  if (
    hasExcludedBuckets(data.rowDimension) ||
    hasExcludedBuckets(data.columnDimension)
  ) {
    return null;
  }
  if (data.rowDimension !== "month" && data.columnDimension !== "month") {
    return {};
  }
  const buckets = data.rowDimension === "month" ? data.rows : data.columns;
  const dateFrom =
    filters.dateFrom ??
    buckets.find(({ filter }) => filter.dateFrom)?.filter.dateFrom;
  const dateTo =
    filters.dateTo ??
    buckets.findLast(({ filter }) => filter.dateTo)?.filter.dateTo;
  return dateFrom && dateTo ? { dateFrom, dateTo } : null;
}

function AnalyzeLedgerValue({
  children,
  filter,
  label,
  onOpenLedger,
  className,
}: {
  children: React.ReactNode;
  filter: Record<string, string> | null;
  label: string;
  onOpenLedger: (filter: Record<string, string>) => void;
  className?: string;
}) {
  if (!filter) return <span className={className}>{children}</span>;
  return (
    <button
      type="button"
      className={cn(
        "underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      aria-label={label}
      onClick={() => onOpenLedger(filter)}
    >
      {children}
    </button>
  );
}

function ReconciliationNote({
  data,
  filters,
  metric,
  onOpenLedger,
}: {
  data: ExpenseAnalyzeReadyOut;
  filters: ExpenseFilters;
  metric: ExpenseAnalyzeMetric;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const causeEntries: [
    string,
    ExpenseAnalyzeReadyOut["reconciliation"]["causes"]["unallocated"],
  ][] = [
    ["Not allocated to an item", data.reconciliation.causes.unallocated],
    ["Unattributed project", data.reconciliation.causes.unattributedProject],
    ["Unattributed vendor", data.reconciliation.causes.unattributedVendor],
  ];
  const causes = causeEntries.filter(
    ([, value]) =>
      value.current[metric] !== 0 || (value.previous?.[metric] ?? 0) !== 0,
  );
  const renderPeriodTotals = (
    label: string,
    value: {
      current: ExpenseAnalyzeAggregate;
      previous: ExpenseAnalyzeAggregate | null;
    },
    filter: Record<string, string> | null,
  ) => (
    <>
      {label}{" "}
      <AnalyzeLedgerValue
        filter={
          filter &&
          expenseAnalyzeDrilldownFilter(data, "current", filter, filters)
        }
        label={`Open current-period ${label.toLowerCase()} in the Ledger`}
        onOpenLedger={onOpenLedger}
      >
        {formatMetric(metricValue(value.current, metric), metric)}
      </AnalyzeLedgerValue>
      {value.previous && (
        <>
          {" "}
          (previous{" "}
          <AnalyzeLedgerValue
            filter={
              filter && expenseAnalyzeDrilldownFilter(data, "previous", filter)
            }
            label={`Open previous-period ${label.toLowerCase()} in the Ledger`}
            onOpenLedger={onOpenLedger}
          >
            {formatMetric(metricValue(value.previous, metric), metric)}
          </AnalyzeLedgerValue>
          )
        </>
      )}
    </>
  );
  const periodDetails = (value: {
    current: ExpenseAnalyzeAggregate;
    previous: ExpenseAnalyzeAggregate | null;
  }) =>
    formatMetric(metricValue(value.current, metric), metric) +
    (value.previous
      ? ` (previous ${formatMetric(metricValue(value.previous, metric), metric)})`
      : "");
  const gridFilter = expenseAnalyzeGridTotalFilter(data, filters);

  return (
    <Stack gap="xs" className="text-xs text-muted-foreground">
      <p>
        {renderPeriodTotals("Scope total", data.totals.scope, {})} ·{" "}
        {renderPeriodTotals("Grid total", data.totals.grid, gridFilter)} ·{" "}
        {tailLabel(data).toLowerCase()}{" "}
        {periodDetails(data.reconciliation.tail)}.
      </p>
      {causes.length > 0 && (
        <p>
          Explanations (may overlap):{" "}
          {causes
            .map(([label, value]) => `${label} ${periodDetails(value)}`)
            .join(" · ")}
          .
        </p>
      )}
    </Stack>
  );
}

const helper = createCubbyColumnHelper<ExpenseAnalyzeTableRow>();

function ExpenseAnalyzeOneDimension({
  data,
  filters,
  comparison,
  metric,
  onOpenLedger,
}: {
  data: ExpenseAnalyzeReadyOut;
  filters: ExpenseFilters;
  comparison: ExpenseAnalyzeComparison;
  metric: ExpenseAnalyzeMetric;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>(() =>
    initialExpenseAnalyzeSorting(comparison),
  );
  const rows = useMemo(() => buildExpenseAnalyzeTableRows(data), [data]);
  const columns = useMemo(() => {
    const numericMeta = { numeric: true, mono: true } as const;
    const tail = data.reconciliation.tail;
    const netNote = (row: ExpenseAnalyzeTableRow) =>
      data.rowDimension === "spendingCategory" && (
        <SuggestedSpendNote
          amount={row.current.suggestedNet}
          className="whitespace-normal"
        />
      );
    const addRegularColumn = (
      add: <TValue extends CellData>(
        definition: CubbyColumnDef<ExpenseAnalyzeTableRow, TValue>,
      ) => void,
      accessor: ExpenseAnalyzeMetric,
      label: string,
    ) =>
      add(
        helper.accessor((row) => metricValue(row.current, accessor), {
          id: accessor,
          header: label,
          size: accessor === "count" ? 88 : 128,
          minSize: accessor === "count" ? 72 : 104,
          meta: numericMeta,
          cell: (info) => (
            <>
              <AnalyzeLedgerValue
                filter={expenseAnalyzeDrilldownFilter(
                  data,
                  "current",
                  info.row.original.filter,
                  filters,
                )}
                label={`Open current-period Ledger rows for ${info.row.original.label}`}
                onOpenLedger={onOpenLedger}
                className={cn(
                  "w-full text-right",
                  creditTone(info.getValue(), accessor),
                )}
              >
                {formatMetric(info.getValue(), accessor)}
              </AnalyzeLedgerValue>
              {accessor === "net" && netNote(info.row.original)}
            </>
          ),
          footer: () =>
            formatMetric(metricValue(tail.current, accessor), accessor),
        }),
      );
    const compareColumn = (
      id: string,
      header: string,
      projection: ExpenseAnalyzeProjection,
    ) =>
      helper.accessor(
        (row) => valueForProjection(...metricPair(row, metric), projection),
        {
          id,
          header,
          size: projection === "percent" ? 96 : 122,
          minSize: projection === "percent" ? 84 : 100,
          meta: numericMeta,
          cell: (info) => {
            const display =
              projection === "percent"
                ? formatExpenseAnalyzeValue(
                    ...metricPair(info.row.original, metric),
                    metric,
                    projection,
                  )
                : formatMetric(info.getValue(), metric);
            return (
              <>
                <AnalyzeLedgerValue
                  filter={expenseAnalyzeDrilldownFilter(
                    data,
                    projection,
                    info.row.original.filter,
                    filters,
                  )}
                  label={`Open ${projection}-period Ledger rows for ${info.row.original.label}`}
                  onOpenLedger={onOpenLedger}
                  className={cn(
                    "w-full text-right",
                    (projection === "current" || projection === "previous") &&
                      creditTone(info.getValue(), metric),
                  )}
                >
                  {display}
                </AnalyzeLedgerValue>
                {projection === "current" &&
                  metric === "net" &&
                  netNote(info.row.original)}
              </>
            );
          },
          footer: () =>
            formatExpenseAnalyzeValue(
              ...metricPair(tail, metric),
              metric,
              projection,
            ),
        },
      );
    const labelColumn = helper.accessor("label", {
      header: "Label",
      size: 260,
      minSize: 160,
      cell: (info) => (
        <RecordBucketLabel
          entity={bucketEntity(data.rowDimension)}
          id={info.row.original.id}
          emoji={info.row.original.emoji}
        >
          {info.getValue()}
          {data.rowDimension === "spendingCategory" && (
            // The row's label speaks for every number in the row.
            <SuggestedSpendNote
              basis={comparison === "none" ? "current" : "comparison"}
              amount={info.row.original.current.suggestedNet}
              previous={info.row.original.previous?.suggestedNet}
            />
          )}
        </RecordBucketLabel>
      ),
      footer: () => tailLabel(data),
    });
    return createCubbyColumnCollection<ExpenseAnalyzeTableRow>((add) => {
      add(labelColumn);
      if (comparison === "none") {
        for (const { value, label } of METRICS)
          addRegularColumn(add, value, label);
        return;
      }
      add(compareColumn("current", "Current", "current"));
      add(compareColumn("previous", "Previous", "previous"));
      add(compareColumn("delta", "Delta", "delta"));
      add(compareColumn("percent", "Delta %", "percent"));
    });
  }, [comparison, data, filters, metric, onOpenLedger]);
  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
  });
  const table = useCubbyTable({
    data: rows,
    columns: tableColumns,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
      pagination: { pageIndex: 0, pageSize: 500 },
    },
    meta: { defaultLayout },
    getRowId: (row) => row.id,
    state: { sorting },
    onSortingChange: setSorting,
  });

  return (
    <Stack gap="sm">
      <RTable
        table={table}
        embedded
        showColumnMenu
        ariaLabel="Expense analysis"
        withoutImages="Rows are aggregate groups of expenses."
        emptyState="No aggregate buckets match the current ledger filters."
      />
      <ReconciliationNote
        data={data}
        filters={filters}
        metric={comparison === "none" ? "net" : metric}
        onOpenLedger={onOpenLedger}
      />
    </Stack>
  );
}

function cellLookup(data: ExpenseAnalyzeReadyOut) {
  return new Map(
    data.cells.map((cell) => [`${cell.rowKey}:${cell.columnKey ?? ""}`, cell]),
  );
}

const EMPTY_CELL_TOTALS: CellTotals = {
  current: EMPTY_AGGREGATE,
  previous: null,
};

function recordCellTotals(
  totals: Map<string, CellTotals>,
  key: string,
  cell: CellTotals,
) {
  const previous = totals.get(key) ?? EMPTY_CELL_TOTALS;
  totals.set(key, {
    current: addAggregate(previous.current, cell.current),
    previous: cell.previous
      ? addAggregate(previous.previous ?? EMPTY_AGGREGATE, cell.previous)
      : previous.previous,
  });
}

function ExpenseAnalyzeCrossTab({
  data,
  filters,
  metric,
  projection,
  onOpenLedger,
}: {
  data: ExpenseAnalyzeReadyOut;
  filters: ExpenseFilters;
  metric: ExpenseAnalyzeMetric;
  projection: ExpenseAnalyzeProjection;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const cells = useMemo(() => cellLookup(data), [data]);
  const { rowTotals, columnTotals } = useMemo(() => {
    const rowTotals = new Map<string, CellTotals>();
    const columnTotals = new Map<string, CellTotals>();
    for (const cell of data.cells) {
      recordCellTotals(rowTotals, cell.rowKey, cell);
      if (cell.columnKey !== null)
        recordCellTotals(columnTotals, cell.columnKey, cell);
    }
    return { rowTotals, columnTotals };
  }, [data.cells]);
  const suggestedBasis = expenseAnalyzeSuggestedBasis(metric, projection);
  const exactGridFilter = expenseAnalyzeGridTotalFilter(data, filters);
  const showRowCountTotal =
    metric !== "count" || !hasAllocatedBuckets(data.columnDimension);
  const showColumnCountTotal =
    metric !== "count" || !hasAllocatedBuckets(data.rowDimension);
  const heatMax = useMemo(() => {
    const values = data.cells
      .map((cell) =>
        valueForProjection(...metricPair(cell, metric), projection),
      )
      .filter(
        (value): value is number => value !== null && Number.isFinite(value),
      )
      .map(Math.abs);
    return Math.max(...values, 0);
  }, [data.cells, metric, projection]);
  const display = (totals: CellTotals) =>
    formatExpenseAnalyzeValue(
      ...metricPair(totals, metric),
      metric,
      projection,
    );
  const toneOf = (totals: CellTotals) =>
    projection === "current" || projection === "previous"
      ? creditTone(
          valueForProjection(...metricPair(totals, metric), projection),
          metric,
        )
      : undefined;
  const heatClass = (totals: CellTotals) => {
    const value = valueForProjection(...metricPair(totals, metric), projection);
    if (value === null || !Number.isFinite(value) || heatMax === 0)
      return undefined;
    const strength = Math.abs(value) / heatMax;
    const tone =
      strength > 0.66
        ? "bg-primary/15"
        : strength > 0.33
          ? "bg-primary/10"
          : "bg-primary/5";
    // Every credit is below zero, which is money back and nothing to warn about.
    return value < 0 && metric !== "credits"
      ? tone.replace("bg-primary", "bg-destructive")
      : tone;
  };

  return (
    <Stack gap="sm">
      <RelationalMatrix
        caption="Expense analysis"
        cornerLabel="Rows"
        columns={data.columns.map((column) => ({
          key: column.key,
          exportLabel: column.label,
          data: column,
        }))}
        rows={data.rows.map((row) => ({
          id: row.key,
          depth: 0,
          hasChildren: false,
          childCount: 0,
          expanded: false,
          matched: true,
          data: { ...row, total: rowTotals.get(row.key) ?? EMPTY_CELL_TOTALS },
        }))}
        rowIndent={false}
        columnHeaderLayout="horizontal"
        hideToolbar
        bareCells
        fixedLayout={{ rowHeader: 260, column: 124, trailing: 124 }}
        getRowExportLabel={(row) => row.data.label}
        renderColumnHeader={(column) => (
          <RecordBucketLabel
            entity={bucketEntity(data.columnDimension)}
            id={column.key}
            emoji={column.data.emoji}
            size={12}
          >
            {column.data.label}
          </RecordBucketLabel>
        )}
        renderRowHeader={(row) => (
          <RecordBucketLabel
            entity={bucketEntity(data.rowDimension)}
            id={row.id}
            emoji={row.data.emoji}
          >
            {row.data.label}
            {data.rowDimension === "spendingCategory" && (
              <SuggestedSpendNote
                basis={suggestedBasis}
                amount={row.data.total.current.suggestedNet}
                previous={row.data.total.previous?.suggestedNet}
              />
            )}
          </RecordBucketLabel>
        )}
        getCell={(row, column) => {
          const cell = cells.get(`${row.id}:${column.key}`);
          if (!cell) return null;
          const drilldown = expenseAnalyzeDrilldownFilter(
            data,
            projection,
            { ...row.data.filter, ...column.data.filter },
            filters,
          );
          const label = display(cell);
          const className = cn(
            "block w-full px-2 py-2 text-right font-mono text-xs tabular-nums",
            heatClass(cell),
            toneOf(cell),
          );
          return {
            numericValue: valueForProjection(
              ...metricPair(cell, metric),
              projection,
            ),
            exportText: label,
            content: drilldown ? (
              <button
                type="button"
                className={cn(
                  className,
                  "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
                onClick={() => onOpenLedger(drilldown)}
              >
                {label}
              </button>
            ) : (
              <span className={className}>{label}</span>
            ),
          };
        }}
        trailingColumns={[
          {
            key: "total",
            header: "Total",
            align: "right",
            stickyRight: "right-0",
            exportValue: (row) => {
              const { total } = row.data;
              return showRowCountTotal ? display(total) : "";
            },
            cell: (row) => {
              const { total } = row.data;
              if (!showRowCountTotal) {
                return (
                  <span className="block w-full px-2 py-2 text-right">—</span>
                );
              }
              return (
                <AnalyzeLedgerValue
                  filter={
                    hasExcludedBuckets(data.columnDimension) ||
                    (data.columnDimension === "month" && !exactGridFilter)
                      ? null
                      : expenseAnalyzeDrilldownFilter(
                          data,
                          projection,
                          {
                            ...(data.columnDimension === "month"
                              ? exactGridFilter
                              : {}),
                            ...row.data.filter,
                          },
                          filters,
                        )
                  }
                  label={`Open ${projection}-period Ledger rows for ${row.data.label}`}
                  onOpenLedger={onOpenLedger}
                  className={cn(
                    "block w-full px-2 py-2 text-right font-mono text-xs tabular-nums",
                    toneOf(total),
                  )}
                >
                  {display(total)}
                </AnalyzeLedgerValue>
              );
            },
          },
        ]}
        footer={[
          {
            key: "grid-total",
            label: "Grid total",
            emphasis: "rule",
            cell: (columnKey) => {
              const total = columnTotals.get(columnKey) ?? EMPTY_CELL_TOTALS;
              const column = data.columns.find(
                (candidate) => candidate.key === columnKey,
              );
              if (!column) return "—";
              return (
                <>
                  {showColumnCountTotal ? (
                    <AnalyzeLedgerValue
                      filter={
                        hasExcludedBuckets(data.rowDimension) ||
                        (data.rowDimension === "month" && !exactGridFilter)
                          ? null
                          : expenseAnalyzeDrilldownFilter(
                              data,
                              projection,
                              {
                                ...(data.rowDimension === "month"
                                  ? exactGridFilter
                                  : {}),
                                ...column.filter,
                              },
                              filters,
                            )
                      }
                      label={`Open ${projection}-period Ledger rows for ${column.label}`}
                      onOpenLedger={onOpenLedger}
                      className={cn("w-full text-right", toneOf(total))}
                    >
                      {display(total)}
                    </AnalyzeLedgerValue>
                  ) : (
                    "—"
                  )}
                  {data.columnDimension === "spendingCategory" && (
                    <SuggestedSpendNote
                      basis={suggestedBasis}
                      amount={total.current.suggestedNet}
                      previous={total.previous?.suggestedNet}
                    />
                  )}
                </>
              );
            },
            pinnedCell: () => (
              <AnalyzeLedgerValue
                filter={
                  exactGridFilter
                    ? expenseAnalyzeDrilldownFilter(
                        data,
                        projection,
                        exactGridFilter,
                        filters,
                      )
                    : null
                }
                label={`Open ${projection}-period grid total in the Ledger`}
                onOpenLedger={onOpenLedger}
                className={cn("w-full text-right", toneOf(data.totals.grid))}
              >
                {display(data.totals.grid)}
              </AnalyzeLedgerValue>
            ),
          },
        ]}
      />
      <ReconciliationNote
        data={data}
        filters={filters}
        metric={metric}
        onOpenLedger={onOpenLedger}
      />
      <p className="text-xs text-muted-foreground">
        {projection === "delta" || projection === "percent"
          ? "Delta views combine two periods. Show Current or Previous to open exact Ledger rows."
          : `Click a populated cell to open its exact ${projection === "previous" ? "previous-period" : "current-period"} Ledger rows.`}
        {(!showRowCountTotal || !showColumnCountTotal) &&
          " Some count totals are omitted because one expense can appear in multiple allocation buckets."}
      </p>
    </Stack>
  );
}

export function ExpenseAggregateExplorer({
  filters,
  config,
  onConfigChange,
  onOpenLedger,
  operations = productionOperations,
}: {
  filters: ExpenseFilters;
  config: ExpenseAnalyzeConfig;
  onConfigChange: (config: ExpenseAnalyzeConfig) => void;
  onOpenLedger: (filter: Record<string, string>) => void;
  operations?: ExpenseAggregateExplorerOperations;
}) {
  const { rowDimension, columnDimension, comparison, metric, projection } =
    config;
  const rowsId = useId();
  const columnsId = useId();
  const metricId = useId();
  const compareId = useId();
  const projectionId = useId();
  const comparisonAllowed = canCompareExpenseAnalysis(
    filters,
    rowDimension,
    columnDimension,
  );
  const query = useQuery(
    operations.analyze({
      filters,
      rowDimension,
      columnDimension,
      comparison,
    }),
  );
  const resetConfig = normalizeExpenseAnalyzeConfig(
    DEFAULT_EXPENSE_ANALYZE_CONFIG,
    filters,
  );
  const isReset =
    config.rowDimension === resetConfig.rowDimension &&
    config.columnDimension === resetConfig.columnDimension &&
    config.metric === resetConfig.metric &&
    config.comparison === resetConfig.comparison &&
    config.projection === resetConfig.projection;

  const columnOptions = useMemo(
    (): PickerOption[] => [
      { value: "none", label: "None" },
      ...COLUMN_DIMENSIONS.map((dimension) => ({
        ...dimension,
        ...(dimension.value === rowDimension && {
          disabledReason: "Already the row axis",
        }),
      })),
    ],
    [rowDimension],
  );
  const handleColumnDimension = (value: string) => {
    const next =
      value === "none" ? null : selectedOptionValue(value, COLUMN_DIMENSIONS);
    if (next === undefined) return;
    onConfigChange({ ...config, columnDimension: next });
  };
  const handleRowDimension = (value: ExpenseAnalyzeRowDimension) => {
    onConfigChange({ ...config, rowDimension: value });
  };
  const downloadReady = query.data?.status === "ready";
  const handleDownload = () => {
    if (query.data?.status !== "ready") return;
    operations.browser.downloadCsv({
      filename: expenseAnalyzeCsvFilename(query.data),
      content: expenseAnalyzeCsv(query.data),
    });
  };
  const handleCopyLink = async () => {
    if (await operations.browser.copyText(window.location.href)) {
      toast.success("Analysis link copied");
      return;
    }
    toast.error("Couldn't copy the analysis link");
  };

  return (
    <Stack gap="md">
      {query.data?.status === "ready" &&
        query.data.totals.scope.current.unpricedCount > 0 && (
          <Description>
            Dollar totals exclude unknown amounts. Unpriced entries remain in
            their categories and Ledger results.
          </Description>
        )}
      <Row align="center" gap="xs" className="flex-wrap">
        <label htmlFor={rowsId} className="text-xs">
          Rows
        </label>
        <Picker
          mode="choose"
          inputId={rowsId}
          label="Rows"
          options={ROW_DIMENSIONS}
          value={rowDimension}
          onValueChange={(value) => {
            const next = selectedOptionValue(value ?? "", ROW_DIMENSIONS);
            if (next) handleRowDimension(next);
          }}
          className="w-44"
        />
        <label htmlFor={columnsId} className="ml-2 text-xs">
          Columns
        </label>
        <Picker
          mode="choose"
          inputId={columnsId}
          label="Columns"
          options={columnOptions}
          value={columnDimension ?? "none"}
          onValueChange={(value) => handleColumnDimension(value ?? "none")}
          className="w-44"
        />
        {(columnDimension || comparison !== "none") && (
          <>
            <label htmlFor={metricId} className="ml-2 text-xs">
              Metric
            </label>
            <Picker
              mode="choose"
              inputId={metricId}
              label="Metric"
              options={METRICS}
              value={metric}
              onValueChange={(value) => {
                const next = selectedOptionValue(value ?? "", METRICS);
                if (next) onConfigChange({ ...config, metric: next });
              }}
              className="w-36"
            />
          </>
        )}
        {columnDimension && comparison !== "none" && (
          <>
            <label htmlFor={projectionId} className="ml-2 text-xs">
              Show
            </label>
            <Picker
              mode="choose"
              inputId={projectionId}
              label="Show"
              options={PROJECTIONS}
              value={projection}
              onValueChange={(value) => {
                const next = selectedOptionValue(value ?? "", PROJECTIONS);
                if (next) onConfigChange({ ...config, projection: next });
              }}
              className="w-32"
            />
          </>
        )}
        <label
          htmlFor={compareId}
          className={cn(
            "ml-2 flex items-center gap-2 text-xs",
            !comparisonAllowed && "text-muted-foreground",
          )}
          title={
            comparisonAllowed
              ? undefined
              : "Comparison needs a bounded date range and cannot use Month as an axis."
          }
        >
          Compare previous period
          <Switch
            id={compareId}
            checked={comparison === "previousPeriod"}
            disabled={!comparisonAllowed}
            onCheckedChange={(checked) =>
              onConfigChange({
                ...config,
                comparison: checked ? "previousPeriod" : "none",
              })
            }
          />
        </label>
        <Button
          variant="outline"
          size="sm"
          disabled={!canSwapExpenseAnalyzeAxes(config)}
          title={
            canSwapExpenseAnalyzeAxes(config)
              ? "Swap rows and columns"
              : "Swap needs two column-compatible dimensions"
          }
          onClick={() => onConfigChange(swapExpenseAnalyzeAxes(config))}
        >
          <TransferIcon />
          Swap
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={isReset}
          onClick={() => onConfigChange(DEFAULT_EXPENSE_ANALYZE_CONFIG)}
        >
          <ResetIcon />
          Reset
        </Button>
        <Button variant="outline" size="sm" onClick={handleCopyLink}>
          <CopyIcon />
          Copy link
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!downloadReady}
          onClick={handleDownload}
        >
          <DownloadIcon />
          Download CSV
        </Button>
      </Row>

      <ExpenseAnalysisResult
        isLoading={query.isLoading}
        isError={query.isError}
        data={query.data}
        filters={filters}
        metric={metric}
        projection={projection}
        onRetry={() => void query.refetch()}
        onOpenLedger={onOpenLedger}
      />
    </Stack>
  );
}
