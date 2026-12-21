import { COST_TYPE_LABELS, type CostType } from "@cubby/schemas/expense-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type {
  ProjectShortcode,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState, type ReactNode } from "react";

import {
  suggestedFooterRows,
  suggestedSpendText,
} from "~/domains/expense/ui/suggested-spend";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { EntityIcon } from "~/entity/entities";
import { entityListFor } from "~/entity/entity-list";
import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { useEntityMetadata } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { useTradeOptions } from "~/entity/presentation/trade-options";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { heatBucket } from "~/ui/data-ink/heat-scale";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import { MatrixSlicePanel } from "~/ui/data-ink/matrix/matrix-slice-panel";
import {
  collectBranchIds,
  flattenMatrixTree,
  type MatrixTreeNode,
} from "~/ui/data-ink/matrix/matrix-tree";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixSelection,
} from "~/ui/data-ink/matrix/relational-matrix";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { TreeExpandAllButton } from "~/ui/data-ink/table/tree-node-cell";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Stack } from "~/ui/surfaces/stack";

import {
  rollupProjectMatrixCells,
  UNASSIGNED_COLUMN_KEY,
} from "../project-matrix-rollup";

type ProjectMatrixAxis = "trade" | "vendor" | "spendingCategory" | "costType";
type ProjectRow = ListRowOf<"project">;

interface ProjectMatrixColumnData {
  key: string;
  label: string;
  emoji: string | null;
  icon: ReactNode;
  isUnassigned: boolean;
}

const AXIS_OPTIONS = [
  { value: "trade", label: "Trades" },
  { value: "vendor", label: "Vendors" },
  { value: "spendingCategory", label: "Spending" },
  { value: "costType", label: "Cost types" },
] as const;

const DEFAULT_VENDOR_COLUMN_CAP = 20;
const SLICE_PAGE_SIZE = 20;

function formatAxisColumnLabel(
  axis: ProjectMatrixAxis,
  key: string,
  fallbackLabel: string,
  tradeLabels: ReadonlyMap<string, string>,
): string {
  if (key === UNASSIGNED_COLUMN_KEY) {
    switch (axis) {
      case "trade":
        return "No trade";
      case "vendor":
        return "No vendor";
      case "spendingCategory":
        return "Unclassified";
      case "costType":
        return "Unspecified";
    }
  }
  if (axis === "costType" && Object.hasOwn(COST_TYPE_LABELS, key)) {
    return COST_TYPE_LABELS[key as CostType];
  }
  if (axis === "trade") {
    return tradeLabels.get(key) ?? fallbackLabel;
  }
  return fallbackLabel;
}

function ProjectMatrixSliceExpenses({
  axis,
  projectIds,
  columnKey,
  projectById,
}: {
  axis: ProjectMatrixAxis;
  projectIds: readonly ProjectShortcode[] | null;
  columnKey: string | null;
  projectById: ReadonlyMap<string, ProjectRow>;
}) {
  const isUnassigned = columnKey === UNASSIGNED_COLUMN_KEY;

  const filters = useMemo(() => {
    const next: Record<string, unknown> = {};
    if (projectIds && projectIds.length > 0) {
      next.projectId = [...projectIds];
    } else {
      next.projectPresenceFilter = "has";
    }
    if (columnKey) {
      switch (axis) {
        case "trade":
          if (isUnassigned) next.tradePresenceFilter = "none";
          else next.trade = [columnKey];
          break;
        case "vendor":
          if (!isUnassigned) next.vendorId = [columnKey as VendorShortcode];
          break;
        case "spendingCategory":
          if (isUnassigned) next.spendingCategoryPresenceFilter = "none";
          else {
            next.spendingCategoryId = [columnKey as SpendingCategoryShortcode];
            next.includeSubSpendingCategories = true;
          }
          break;
        case "costType":
          if (!isUnassigned) next.costType = [columnKey];
          break;
      }
    }
    return next;
  }, [axis, projectIds, columnKey, isUnassigned]);

  const query = useQuery({
    ...entityListFor("expense").queryOptions({
      filters: filters as never,
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "date", direction: "desc" }],
    }),
  });

  const ledgerSearch = useMemo(() => {
    const search: Record<string, string> = { view: "table" };
    if (projectIds && projectIds.length > 0) {
      search.project = projectIds.join(",");
    }
    if (columnKey) {
      const value = isUnassigned ? FILTER_NONE : columnKey;
      switch (axis) {
        case "trade":
          search.trade = value;
          break;
        case "vendor":
          if (!isUnassigned) search.vendor = value;
          break;
        case "spendingCategory":
          search.spendingCategory = value;
          if (!isUnassigned) search.includeSubSpendingCategories = "true";
          break;
        case "costType":
          if (!isUnassigned) search.costType = value;
          break;
      }
    }
    return search;
  }, [axis, projectIds, columnKey, isUnassigned]);

  const rows = query.data?.items;
  const totalCount = query.data?.meta.totalCount;

  return (
    <Stack gap="sm">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <Description className="text-xs">
          {totalCount != null && rows
            ? totalCount > rows.length
              ? `Showing the latest ${rows.length} of ${formatCount(totalCount)} matching expenses.`
              : `${formatCount(totalCount)} matching ${totalCount === 1 ? "expense" : "expenses"}`
            : "Loading matching expenses…"}
        </Description>
        <Link
          to="/finance/expenses"
          search={ledgerSearch}
          className="inline-flex items-center gap-1 text-link hover:underline"
        >
          Open Ledger
          <ExternalLinkIcon aria-hidden="true" className="size-3" />
        </Link>
      </div>

      {query.isError && (
        <ErrorDisplay
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      )}
      {query.isPending && <Description>Loading expenses…</Description>}
      {rows && (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No expenses match this project slice."
          columns={[
            {
              id: "date",
              header: "Date",
              cell: (row) =>
                row.date ? <DateDisplay start={row.date} /> : "—",
            },
            {
              id: "expense",
              header: "Expense",
              cell: (row) => (
                <EntityRefLink entity="expense" id={row.id} name={row.name} />
              ),
            },
            {
              id: "project",
              header: "Project",
              cell: (row) => {
                const pid = fieldValueOf(row.fields.projectId);
                if (!pid) return "—";
                const proj = projectById.get(pid);
                return (
                  <EntityRefLink entity="project" id={pid} name={proj?.name} />
                );
              },
            },
            {
              id: "cost",
              header: "Amount",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) =>
                row.cost != null ? <CurrencyValue value={row.cost} /> : "—",
            },
          ]}
        />
      )}
    </Stack>
  );
}

function ProjectMatrixWorkspace() {
  const [axis, setAxis] = useState<ProjectMatrixAxis>("trade");
  const [search, setSearch] = useState("");
  const [onlyWithSpend, setOnlyWithSpend] = useState(true);
  const [showAllColumns, setShowAllColumns] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<
    Map<string, boolean>
  >(() => new Map());
  const [selection, setSelection] = useState<RelationalMatrixSelection | null>(
    null,
  );

  const tradeOptions = useTradeOptions();
  const expenseMeta = useEntityMetadata("expense");
  const tradeLabels = useMemo(
    () => new Map(tradeOptions.map((opt) => [opt.value, opt.label])),
    [tradeOptions],
  );
  const tradeIcons = useMemo(
    () => new Map(tradeOptions.map((opt) => [opt.value, opt.icon])),
    [tradeOptions],
  );
  const costTypeIcons = useMemo(() => {
    const options =
      expenseMeta.fields.fields.find((field) => field.key === "costType")
        ?.control?.options ?? [];
    return new Map<string, ReactNode>(
      options.map((opt) => [
        opt.value,
        <OptionGlyph
          key={opt.value}
          name={optionGlyphName(opt.glyph) ?? "shapes"}
          weight="regular"
          className="size-3.5 shrink-0 text-muted-foreground"
        />,
      ]),
    );
  }, [expenseMeta.fields.fields]);

  const projectsQuery = useAllEntityRecords("project");
  const matrixQuery = useQuery(
    expense.analyze.queryOptions({
      filters: {},
      rowDimension: "project",
      columnDimension: axis,
      spendingCategoryRollup: axis === "spendingCategory" ? "root" : "none",
    }),
  );

  const projectById = useMemo(
    () =>
      new Map<string, ProjectRow>(
        projectsQuery.records.map((row) => [row.id, row]),
      ),
    [projectsQuery.records],
  );

  const rollup = useMemo(() => {
    const projectNodes = projectsQuery.records.map((row) => ({
      id: row.id,
      parentProjectId: row.parentProjectId ?? null,
    }));
    const cells =
      matrixQuery.data?.status === "ready" ? matrixQuery.data.cells : [];
    return rollupProjectMatrixCells({ projects: projectNodes, cells });
  }, [projectsQuery.records, matrixQuery.data]);

  const treeNodes = useMemo(
    (): MatrixTreeNode<ProjectRow>[] =>
      projectsQuery.records.map((row) => ({
        id: row.id,
        parentId: row.parentProjectId ?? null,
        data: row,
      })),
    [projectsQuery.records],
  );

  const branchIds = useMemo(() => collectBranchIds(treeNodes), [treeNodes]);
  const defaultExpandedIds = useMemo(
    () =>
      new Set(
        treeNodes
          .filter((node) => node.parentId == null)
          .map((node) => node.id),
      ),
    [treeNodes],
  );
  const expandedIds = useMemo(() => {
    const next = new Set<string>();
    for (const id of branchIds) {
      if (expandedOverrides.get(id) ?? defaultExpandedIds.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [branchIds, expandedOverrides, defaultExpandedIds]);
  const allExpanded =
    branchIds.length > 0 && branchIds.every((id) => expandedIds.has(id));

  const queryTerm = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      flattenMatrixTree(treeNodes, {
        expandedIds,
        expandMatchingAncestors: queryTerm.length > 0,
        predicate:
          queryTerm.length > 0 || onlyWithSpend
            ? (node) => {
                if (
                  queryTerm &&
                  !node.data.name.toLowerCase().includes(queryTerm) &&
                  !node.data.id.toLowerCase().includes(queryTerm)
                ) {
                  return false;
                }
                if (onlyWithSpend) {
                  const total = rollup.projectTotals.get(node.id);
                  return Boolean(
                    total && (total.netCents !== 0 || total.count > 0),
                  );
                }
                return true;
              }
            : undefined,
        compare: (a, b) => {
          const aTotal = Math.abs(
            rollup.projectTotals.get(a.id)?.netCents ?? 0,
          );
          const bTotal = Math.abs(
            rollup.projectTotals.get(b.id)?.netCents ?? 0,
          );
          return bTotal !== aTotal
            ? bTotal - aTotal
            : a.data.name.localeCompare(b.data.name);
        },
      }),
    [treeNodes, expandedIds, queryTerm, onlyWithSpend, rollup.projectTotals],
  );

  const { columns, totalColumnCount } = useMemo(() => {
    const serverColumns =
      matrixQuery.data?.status === "ready" ? matrixQuery.data.columns : [];
    const metaByKey = new Map(
      serverColumns.map((col) => [
        col.key,
        { label: col.label, emoji: col.emoji ?? null },
      ]),
    );
    const orderedKeys = [...rollup.columnTotals.entries()]
      .filter(([, metric]) => metric.netCents !== 0 || metric.count > 0)
      .toSorted(([aKey, aMetric], [bKey, bMetric]) => {
        if (aKey === UNASSIGNED_COLUMN_KEY) return 1;
        if (bKey === UNASSIGNED_COLUMN_KEY) return -1;
        return Math.abs(bMetric.netCents) - Math.abs(aMetric.netCents);
      })
      .map(([key]) => key);

    const cappedKeys =
      axis === "vendor" && !showAllColumns
        ? orderedKeys.slice(0, DEFAULT_VENDOR_COLUMN_CAP)
        : orderedKeys;

    const list: RelationalMatrixColumn<ProjectMatrixColumnData>[] =
      cappedKeys.map((key) => {
        const meta = metaByKey.get(key);
        const label = formatAxisColumnLabel(
          axis,
          key,
          meta?.label ?? key,
          tradeLabels,
        );
        const isUnassigned = key === UNASSIGNED_COLUMN_KEY;
        const icon: ReactNode = isUnassigned ? (
          <WarningIcon
            aria-hidden="true"
            className="size-3 shrink-0 text-warning-ink"
          />
        ) : axis === "trade" ? (
          (tradeIcons.get(key) ?? null)
        ) : axis === "costType" ? (
          (costTypeIcons.get(key) ?? null)
        ) : axis === "vendor" && !meta?.emoji ? (
          <EntityIcon
            entity="vendor"
            size={12}
            className="shrink-0 text-muted-foreground"
          />
        ) : null;
        return {
          key,
          title: label,
          exportLabel: label,
          data: {
            key,
            label,
            emoji: meta?.emoji ?? null,
            icon,
            isUnassigned,
          },
        };
      });

    return { columns: list, totalColumnCount: orderedKeys.length };
  }, [
    matrixQuery.data,
    rollup.columnTotals,
    axis,
    showAllColumns,
    tradeLabels,
    tradeIcons,
    costTypeIcons,
  ]);

  const footer = useMemo((): CrossTabFooterRow[] => {
    return [
      {
        key: "totals",
        label: "Project total ($)",
        pinnedCell: (pinnedKey) =>
          pinnedKey === "total"
            ? formatCurrency(rollup.grandTotalCents / 100, 0)
            : null,
        cell: (columnKey) => {
          const metric = rollup.columnTotals.get(columnKey);
          if (!metric || (metric.netCents === 0 && metric.count === 0)) {
            return null;
          }
          return formatCompactMatrixCurrency(metric.netCents / 100);
        },
      },
      ...suggestedFooterRows(rollup.columnTotals),
    ];
  }, [rollup.columnTotals, rollup.grandTotalCents]);

  const selectedProject = selection?.rowId
    ? (projectById.get(selection.rowId) ?? null)
    : null;
  const selectedColumn = selection?.columnKey
    ? (columns.find((col) => col.key === selection.columnKey) ?? null)
    : null;
  const selectedSubtreeIds = selectedProject
    ? ((rollup.subtreeIdsByProject.get(selectedProject.id) ?? [
        selectedProject.id,
      ]) as ProjectShortcode[])
    : null;

  const isLoading =
    (projectsQuery.isLoading && projectsQuery.records.length === 0) ||
    (matrixQuery.isLoading && !matrixQuery.data);
  const error = projectsQuery.error ?? matrixQuery.error;

  return (
    <Stack gap="md">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Picker
            mode="segmented"
            label="Project matrix column axis"
            options={AXIS_OPTIONS}
            value={axis}
            onValueChange={(value) => {
              if (
                value === "trade" ||
                value === "vendor" ||
                value === "spendingCategory" ||
                value === "costType"
              ) {
                setAxis(value);
                setSelection(null);
                setShowAllColumns(false);
              }
            }}
          />
          {axis === "vendor" &&
            totalColumnCount > DEFAULT_VENDOR_COLUMN_CAP && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowAllColumns((current) => !current)}
              >
                {showAllColumns
                  ? `Top ${DEFAULT_VENDOR_COLUMN_CAP} vendors`
                  : `Show all ${totalColumnCount} vendors`}
              </Button>
            )}
        </div>

        <TreeExpandAllButton
          allExpanded={allExpanded}
          hasExpandable={branchIds.length > 0}
          onToggleAll={() =>
            setExpandedOverrides(
              new Map(branchIds.map((id) => [id, !allExpanded])),
            )
          }
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter projects…"
          className="h-8 max-w-64 min-w-44"
          aria-label="Filter projects"
        />
        <Button
          type="button"
          size="xs"
          variant={onlyWithSpend ? "default" : "outline"}
          onClick={() => setOnlyWithSpend((current) => !current)}
        >
          Only with spend
        </Button>
        <Description className="text-xs">
          Click any cell, project row, or column header to inspect contributing
          expenses below.
        </Description>
      </div>

      {error && (
        <ErrorDisplay
          error={error}
          onRetry={() => {
            void projectsQuery.refetch();
            void matrixQuery.refetch();
          }}
        />
      )}

      {matrixQuery.data?.status === "too_large" && (
        <Description>
          This project matrix exceeded its cell budget. Narrow the scope in the
          Expense Ledger.
        </Description>
      )}

      {isLoading ? (
        <Description>Loading project matrix…</Description>
      ) : (
        <RelationalMatrix
          caption="Projects hierarchy crossed with allocated expenses"
          cornerLabel="Project"
          rows={rows}
          columns={columns}
          valueModeLabel="$"
          hasActiveFilter={queryTerm.length > 0}
          getRowExportLabel={(row) => row.data.name}
          leadingColumns={[
            {
              key: "total",
              header: "Total",
              align: "right",
              exportValue: (row) => {
                const metric = rollup.projectTotals.get(row.id);
                return metric ? formatCurrency(metric.netCents / 100, 0) : "";
              },
              cell: (row) => {
                const metric = rollup.projectTotals.get(row.id);
                if (!metric || (metric.netCents === 0 && metric.count === 0)) {
                  return (
                    <span className="text-muted-foreground opacity-55">—</span>
                  );
                }
                return formatCurrency(metric.netCents / 100, 0);
              },
            },
          ]}
          renderRowHeader={(row) => {
            const emoji = fieldValueOf(row.data.fields.emoji);
            return (
              <span className="flex min-w-0 items-center gap-1.5">
                {emoji && <span aria-hidden="true">{emoji}</span>}
                <span className="truncate">{row.data.name}</span>
              </span>
            );
          }}
          onToggleRowExpand={(id) =>
            setExpandedOverrides((current) => {
              const next = new Map(current);
              const currentlyExpanded =
                current.get(id) ?? defaultExpandedIds.has(id);
              next.set(id, !currentlyExpanded);
              return next;
            })
          }
          renderColumnHeader={(col) => (
            <span className="inline-flex min-w-0 items-center gap-1">
              {col.data.emoji ? (
                <span aria-hidden="true">{col.data.emoji}</span>
              ) : (
                col.data.icon
              )}
              <span className="truncate">{col.data.label}</span>
            </span>
          )}
          getCell={(row, col) => {
            const metric = rollup.splitsByProject.get(row.id)?.get(col.key);
            if (!metric || (metric.netCents === 0 && metric.count === 0)) {
              return null;
            }
            const compactLabel = formatCompactMatrixCurrency(
              metric.netCents / 100,
            );
            const fullLabel = formatCurrency(metric.netCents / 100, 0);
            const isCredit = metric.netCents < 0;
            const suggested = suggestedSpendText(
              metric.suggestedCents === undefined
                ? null
                : metric.suggestedCents / 100,
            );
            const suggestedDetail = suggested ? ` · ${suggested}` : "";
            const bucket =
              col.data.isUnassigned || isCredit
                ? undefined
                : heatBucket(Math.abs(metric.netCents), rollup.maxAbsCellCents);
            return {
              content: compactLabel,
              exportText: fullLabel,
              numericValue: metric.netCents / 100,
              tone: isCredit
                ? "positive"
                : col.data.isUnassigned
                  ? "warning"
                  : undefined,
              marker: col.data.isUnassigned ? "override" : undefined,
              heatBucket: bucket,
              title: `${row.data.name} × ${col.data.label}: ${formatCurrency(metric.netCents / 100, 2, { fixedCents: true })} (${formatCount(metric.count)} expenses${suggestedDetail})`,
              ariaLabel: `${row.data.name} in ${col.data.label}: ${fullLabel}${suggestedDetail}`,
            };
          }}
          selection={selection}
          onClearSelection={() => setSelection(null)}
          onSelect={(next) =>
            setSelection((current) =>
              current &&
              current.rowId === next.rowId &&
              current.columnKey === next.columnKey
                ? null
                : next,
            )
          }
          footer={footer}
          emptyMessage="No projects match the current filter."
        />
      )}

      {selection && (selection.rowId || selection.columnKey) && (
        <MatrixSlicePanel
          title={
            <span className="flex flex-wrap items-center gap-1.5">
              {selectedProject ? (
                <EntityRefLink
                  entity="project"
                  id={selectedProject.id}
                  name={selectedProject.name}
                />
              ) : (
                <Badge variant="secondary" size="sm">
                  All projects
                </Badge>
              )}
              <span aria-hidden="true" className="text-muted-foreground">
                ×
              </span>
              {selectedColumn ? (
                axis === "vendor" && !selectedColumn.data.isUnassigned ? (
                  <EntityRefLink
                    entity="vendor"
                    id={selectedColumn.key}
                    name={selectedColumn.data.label}
                  />
                ) : axis === "spendingCategory" &&
                  !selectedColumn.data.isUnassigned ? (
                  <EntityRefLink
                    entity="spendingCategory"
                    id={selectedColumn.key}
                    name={selectedColumn.data.label}
                  />
                ) : (
                  <Badge
                    variant={
                      selectedColumn.data.isUnassigned ? "warning" : "secondary"
                    }
                    size="sm"
                  >
                    {selectedColumn.data.label}
                  </Badge>
                )
              ) : (
                <Badge variant="secondary" size="sm">
                  All {AXIS_OPTIONS.find((opt) => opt.value === axis)?.label}
                </Badge>
              )}
            </span>
          }
          onClose={() => setSelection(null)}
        >
          <ProjectMatrixSliceExpenses
            key={`${axis}:${selection.rowId ?? "*"}:${selection.columnKey ?? "*"}`}
            axis={axis}
            projectIds={selectedSubtreeIds}
            columnKey={selection.columnKey}
            projectById={projectById}
          />
        </MatrixSlicePanel>
      )}
    </Stack>
  );
}

export function ProjectMatrixPage() {
  return (
    <Page variant="list" title="Project matrix" layout="full">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 md:px-6">
        <ProjectMatrixWorkspace />
      </div>
    </Page>
  );
}
