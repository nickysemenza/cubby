import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { ListGroupSummary } from "@cubby/schemas/pagination";
import {
  type WorkAction,
  workExecutorOptions,
  workFamilyOptions,
  workQueueInput,
  workQueueLayout,
  workQueueList,
  type WorkQueueOut,
  type WorkQueueRow,
  type WorkQueueView,
  workRecordTypeOptions,
} from "@cubby/schemas/work-queue";
import { CURRENT_MEMBER_FILTER } from "@cubby/shared";
import { TrayIcon } from "@phosphor-icons/react/dist/csr/Tray";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import type { z } from "zod";

import { verbBulkAction } from "~/entity/actions/action-verb-ui";
import { createDataQualityColumn } from "~/entity/display/list-field-renderers";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { withGroupFilters } from "~/entity/entity-list/group-drill-down";
import {
  buildFiltersFromManifest,
  type FilterSpecCore,
  nullableSentinelOptions,
} from "~/entity/filters";
import {
  type DeferredEntityRoster,
  useDeferredEntityRosters,
} from "~/entity/hooks/use-deferred-reference-filter-options";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { useInfiniteTableList } from "~/entity/hooks/use-infinite-table-list";
import { MemberSessionAction } from "~/entity/machinery/member-session-action";
import { Page, usePageWorkbenchTarget } from "~/entity/page/page";
import {
  createCurrencyColumn,
  createImageColumn,
  createPlainDateColumn,
  createSelectColumn,
} from "~/entity/table/column-helpers";
import { DataTableToolbar, GroupMenu } from "~/entity/table/data-table-toolbar";
import { ViewTabs } from "~/entity/table/data-table-views";
import RTable from "~/entity/table/table";
import {
  type ListQueryOptionsFn,
  type ListQueryResponse,
} from "~/entity/table/use-paginated-table-core";
import {
  useTableState,
  type TableStateReturn,
} from "~/entity/table/use-table-state";
import { WorkActions } from "~/entity/work-queue/work-actions";
import { ownerLabel, OwnerPill } from "~/entity/work-queue/work-queue-display";
import { MemberSessionPanel } from "~/features/run/member-session-panel";
import {
  hasIncompleteWorkInputs,
  WorkInputStatus,
} from "~/features/work-queue/work-input-status";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyShortcodes } from "~/lib/clipboard";
import { formatCount } from "~/lib/number-format";
import {
  deferredFilterOptionSource,
  deferredRosterControls,
  type RuntimeFilterOptionSource,
} from "~/ui/combobox/filter-option-types";
import { Picker } from "~/ui/combobox/picker";
import type { BulkActionsConfig } from "~/ui/data-table/bulk-actions.types";
import { BulkActionBar } from "~/ui/data-table/bulk/bulk-action-bar";
import { tableMoneyTotals } from "~/ui/data-table/bulk/table-money";
import { textCellData } from "~/ui/data-table/cell-data";
import { countedGroupPage } from "~/ui/data-table/counted-group-page";
import type { FilterBarField } from "~/ui/data-table/filter-bar-core";
import {
  buildSelectColumn,
  reconcileRowSelection,
} from "~/ui/data-table/row-selection";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyRow,
} from "~/ui/data-table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-table/table-meta";
import { useBulkActions } from "~/ui/data-table/use-bulk-actions";
import type { GroupConfig } from "~/ui/data-table/use-grouped-list";
import { useTableConfig } from "~/ui/data-table/use-table-config";
import { EmptyState } from "~/ui/feedback/empty-state";
import { useHydratedLoading } from "~/ui/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";

import type { WorkQueueSearch } from "./work-queue-search";
import { WorkQueueSummary } from "./work-queue-summary";
import {
  suggestionsSearch,
  workRowHref,
  WorkRowLink,
  workRowType,
} from "./work-row-link";

const NO_GROUPS: NonNullable<QueueTablePage["meta"]["groups"]> = [];
const NO_REASONS: WorkQueueOut["meta"]["reasons"] = [];
type QueueInput = z.output<typeof workQueueInput>;
type QueueFilters = Omit<QueueInput, "pageIndex" | "pageSize" | "sort">;
// A work row is identified by its key, independently of its record.
type QueueTableRow = Omit<WorkQueueRow, "id"> & {
  id: string;
  recordId: WorkQueueRow["id"];
};
type QueueTablePage = Omit<WorkQueueOut, "items" | "meta"> & {
  items: QueueTableRow[];
  meta: ListQueryResponse<QueueTableRow>["meta"] &
    Pick<
      WorkQueueOut["meta"],
      | "viewCounts"
      | "reasons"
      | "summary"
      | "incompleteSources"
      | "incompleteProjectIds"
      | "incompleteDiagnosticSources"
    > & {
      totalCount: number;
      /** Each section's declared group actions, by its raw key. */
      groupActions: Readonly<Record<string, readonly WorkAction[]>>;
    };
};
const helper = createCubbyColumnHelper<QueueTableRow>();
const PREVIEW_OPTIONS = { responsiveInspector: true };
/** Search and the saved view ride beside the list's declared filters. */
const FILTER_SPECS: readonly FilterSpecCore[] = [
  { columnId: "name", field: "query", urlKey: "query", kind: "text" },
  { columnId: "view", kind: "text" },
  ...workQueueList.specs,
];
const HIDDEN_COLUMNS = { family: false, date: false };
/** Columns a single-valued filter, or the view's own filters, hold constant. */
const SCOPED_COLUMNS = ["entity", "family", "executor", "reason"] as const;
const fixedColumns = (scope: Partial<QueueFilters>): readonly string[] => {
  const viewFilters = Object.keys(
    workQueueList.views.find((view) => view.key === scope.view)?.filters ?? {},
  );
  return SCOPED_COLUMNS.filter((id) => {
    const value = scope[id];
    return value === undefined
      ? viewFilters.includes(id)
      : !Array.isArray(value) || value.length === 1;
  });
};
const COPY_ACTIONS: BulkActionsConfig<QueueTableRow> = {
  actions: [
    verbBulkAction<QueueTableRow>("copyCodes", {
      id: "copy-shortcodes",
      preserveSelection: true,
      onExecute: async (rows) => ({
        success: await copyShortcodes([
          ...new Set(
            rows.flatMap(({ original }) =>
              original.recordId ? [original.recordId] : [],
            ),
          ),
        ]),
      }),
    }),
  ],
};
const buildQueueFilters = (
  state: TableStateReturn,
  specs: readonly FilterSpecCore[],
): QueueFilters => {
  const {
    pageIndex: _pageIndex,
    pageSize: _pageSize,
    sort: _sort,
    ...filters
  } = workQueueInput.parse(
    buildFiltersFromManifest(specs, state.getColumnFilterValues),
  );
  return filters;
};
const queueQueryPlan: ListQueryOptionsFn<
  QueueFilters,
  QueueTableRow,
  QueueTablePage
> = ({ filters, pagination, sort }) => {
  const input = workQueueInput.parse({
    ...filters,
    ...pagination,
    sort: workQueueInput.shape.sort.safeParse(sort).data,
  });
  const options = workQueue.queue.queryOptions(input);
  return {
    queryKey: options.queryKey,
    meta: options.meta,
    execute: async (signal, consistency) => {
      const result = await workQueue.queue.call(input, { signal, consistency });
      const grouping = result.meta.groups
        ? countedGroupPage({
            groups: result.meta.groups,
            ids: result.items.map((row) => row.key),
            offset: result.meta.pageIndex * result.meta.pageSize,
            totalCount: result.meta.totalCount,
          })
        : {};
      return {
        ...result,
        meta: {
          ...result.meta,
          hasNextPage:
            result.meta.pageSize > 0 &&
            (result.meta.pageIndex + 1) * result.meta.pageSize <
              result.meta.totalCount,
          groups: undefined,
          ...grouping,
          groupActions: Object.fromEntries(
            (result.meta.groups ?? []).map((group) => [
              group.key,
              group.actions,
            ]),
          ),
        },
        items: result.items.map((row) => ({
          ...row,
          recordId: row.id,
          id: row.key,
        })),
      };
    },
  };
};
const queueRowId = (row: QueueTableRow) => row.id;
const canSelect = (row: CubbyRow<QueueTableRow>) =>
  row.original.recordId !== null;
const previewRow = (row: CubbyRow<QueueTableRow>) => ({
  id: row.id,
  original: { id: row.original.recordId, entityKind: row.original.entity },
});
const canPreview = (row: CubbyRow<QueueTableRow>) =>
  row.original.recordId !== null &&
  row.original.entity !== null &&
  row.original.entity !== "run" &&
  isBrowserRoutedEntity(row.original.entity);
const rowSource = (row: QueueTableRow): WorkQueueRow => ({
  ...row,
  id: row.recordId,
});
/**
 * The row actions' painted width: each xs button's label (11px text, about
 * 6px a character) plus its 12px padding, 4px gaps and the cell's padding.
 */
const actionsWidth = (rows: readonly QueueTableRow[]) =>
  Math.max(
    48,
    ...rows.map((row) => {
      const labels = [
        ...row.actions.map((action) => action.label),
        suggestionsSearch(rowSource(row))
          ? "Review"
          : workRowHref(rowSource(row))
            ? "Open"
            : "",
      ].filter(Boolean);
      return (
        labels.reduce((width, label) => width + label.length * 6 + 16, 0) + 16
      );
    }),
  );

const TYPE_OPTIONS = [
  ...nullableSentinelOptions().map((option) => ({
    ...option,
    label: option.value === FILTER_NONE ? "Problem" : option.label,
  })),
  ...workRecordTypeOptions,
];
const OWNER_ROSTER: readonly DeferredEntityRoster[] = [
  { key: "owner", target: "ledgerParty" },
];
const multiselect = { filterType: "multiselect" as const, exclude: true };

const FILTER_FIELDS: readonly FilterBarField[] = [
  {
    key: "view",
    label: "View",
    type: "select",
    options: workQueueList.views.map(({ key, label }) => ({
      value: key,
      label,
    })),
  },
];

const GROUP_MENU = workQueueList.grouping.map((choice) => ({
  key: choice.key,
  columnId: choice.filter?.columnId ?? choice.key,
  label: choice.label,
  reason: choice.reason,
}));
/** A section's key is its filter's value; Owner sections have no filter. */
const sectionFilter = (
  choice: GroupConfig["choice"],
  group: ListGroupSummary,
) => {
  const key = group.path[0];
  if (!choice.filter || key === undefined) return undefined;
  if (key === FILTER_NONE && !choice.filter.noValue) return undefined;
  return { id: choice.filter.columnId, value: [key] };
};

/** The row's declared actions, then its own Open or Review. */
function WorkRowActions({ work }: { work: QueueTableRow }) {
  const source = rowSource(work);
  const suggestions = suggestionsSearch(source);
  const href = workRowHref(source);
  return (
    <span className="flex items-center justify-end gap-1">
      <WorkActions
        actions={work.actions}
        target={{ scope: "item", row: source }}
      />
      {suggestions ? (
        <Button
          variant="ghost"
          size="xs"
          nativeButton={false}
          render={<Link to="/" search={suggestions} />}
        >
          Review
        </Button>
      ) : href ? (
        <Button
          variant="ghost"
          size="xs"
          nativeButton={false}
          render={<Link to={href} />}
        >
          Open
        </Button>
      ) : null}
    </span>
  );
}

function queueColumns(
  reasons: WorkQueueOut["meta"]["reasons"],
  ownerRoster: RuntimeFilterOptionSource | undefined,
  /** A reason's records in place carry no batch selection. */
  selectable: boolean,
  actionsSize: number,
) {
  const ownerOptions = deferredFilterOptionSource(ownerRoster);
  return createCubbyColumnCollection<QueueTableRow>((add) => {
    if (selectable) add(buildSelectColumn<QueueTableRow>());
    add(
      createImageColumn(helper, {
        rowEntity: (row) => row.entity ?? undefined,
      }),
    );
    add(
      helper.accessor((row) => row.entity ?? FILTER_NONE, {
        cell: (info) => workRowType(info.row.original) ?? "Problem",
        id: "entity",
        header: "Type",
        size: 120,
        meta: attachCubbyColumnMeta<QueueTableRow>({
          mobile: { slot: "subtitle", priority: 0 },
          cellData: textCellData<QueueTableRow>(
            "text",
            (row) => workRowType(row) ?? "Problem",
          ),
          filterConfig: {
            placeholder: "Filter type",
            ...multiselect,
            options: TYPE_OPTIONS,
          },
        }),
      }),
    );
    add(
      helper.accessor((row) => row.name, {
        id: "name",
        header: "Record",
        size: 280,
        cell: (info) => <WorkRowLink row={rowSource(info.row.original)} />,
        meta: attachCubbyColumnMeta<QueueTableRow>({
          entityColumnRole: "identity",
          mobile: { slot: "title", renderTitle: true, interactive: true },
          cellData: textCellData<QueueTableRow>("text", (row) => row.name),
          filterConfig: { placeholder: "Search work", filterType: "text" },
        }),
      }),
    );
    add(createCurrencyColumn(helper, "amount", { header: "Amount" }));
    // Quality is stated after the page is read, so the server cannot sort it.
    createDataQualityColumn(helper).visit((column) =>
      add({ ...column, enableSorting: false }),
    );
    add(
      helper.accessor((row) => row.reasonKeys, {
        id: "reason",
        enableSorting: false,
        header: "Reason",
        size: 360,
        cell: (info) => (
          <span className="block truncate" title={info.row.original.reason}>
            {info.row.original.reason}
          </span>
        ),
        meta: attachCubbyColumnMeta<QueueTableRow>({
          prose: true,
          mobile: { slot: "meta", priority: 0 },
          cellData: textCellData<QueueTableRow>("text", (row) => row.reason),
          filterConfig: {
            placeholder: "Filter reason",
            ...multiselect,
            options: [...reasons],
          },
        }),
      }),
    );
    add(
      helper.accessor((row) => row.owners.map((owner) => owner.id), {
        id: "owner",
        header: "Owner",
        size: 190,
        cell: (info) => (
          <OwnerPill
            owners={info.row.original.owners}
            shared={info.row.original.shared}
          />
        ),
        meta: attachCubbyColumnMeta<QueueTableRow>({
          mobile: { slot: "trailing", priority: 1, interactive: true },
          cellData: textCellData<QueueTableRow>("text", ownerLabel),
          filterConfig: {
            placeholder: "Filter owner",
            referenceEntity: "ledgerParty",
            ...multiselect,
            // Shared work lists every member, so Me matches it too; No
            // value is Unresolved.
            options: [
              ...nullableSentinelOptions(),
              { value: CURRENT_MEMBER_FILTER, label: "Me" },
              ...(ownerOptions?.options ?? []),
            ],
            ...deferredRosterControls(ownerOptions),
          },
        }),
      }),
    );
    add(
      createSelectColumn(helper, "executor", {
        header: "Executor",
        size: 120,
        options: workExecutorOptions,
        filterConfig: {
          placeholder: "Filter executor",
          ...multiselect,
          options: workExecutorOptions,
        },
      }),
    );
    add(
      createSelectColumn(helper, "family", {
        header: "Family",
        size: 130,
        options: workFamilyOptions,
        filterConfig: {
          placeholder: "Filter family",
          ...multiselect,
          options: workFamilyOptions,
        },
      }),
    );
    add(createPlainDateColumn(helper, "date", { header: "Date" }));
    add(
      helper.display({
        id: "actions",
        header: "",
        enableSorting: false,
        enableHiding: false,
        enableCellSelection: false,
        size: actionsSize,
        cell: (info) => <WorkRowActions work={info.row.original} />,
        meta: {
          entityColumnRole: "action",
          mobile: { slot: "actions", priority: 100, interactive: true },
        },
      }),
    );
  });
}

/** The queue projects canonical work; filters never write assignment or source state. */
export function WorkQueuePage({
  search,
}: {
  search: Partial<Pick<WorkQueueSearch, "layout" | "view" | "group">>;
}) {
  return (
    <Page title="Work queue" listChrome="workbench" layout="full" canvas>
      <WorkQueue
        layout={search.layout}
        view={workQueueInput.shape.view.safeParse(search.view).data}
        groupBy={
          search.group ?? (search.view === PROBLEMS_VIEW ? "reason" : undefined)
        }
      />
    </Page>
  );
}

const PROBLEMS_VIEW = "problems";

/**
 * The queue, or (`scope`) one reason's records opened in place from the
 * Summary ledger: the same query and canonical actions, as a bare table whose
 * rows inspect in a sheet.
 */
function WorkQueue({
  scope: fixedScope,
  groupBy,
  layout: routeLayout,
  view: routeView,
}: {
  scope?: QueueFilters;
  groupBy?: string;
  layout?: z.infer<typeof workQueueLayout>;
  /** The route's view, whose declared order the table opens with. */
  view?: WorkQueueView;
}) {
  const navigate = useNavigate();
  const embedded = fixedScope !== undefined;
  const label = embedded ? "Work for this reason" : "Work queue";
  const layout = embedded ? "table" : (routeLayout ?? "summary");
  const setLayout = useCallback(
    (next: z.infer<typeof workQueueLayout>) =>
      void navigate({
        to: ".",
        search: (prev) => ({ ...prev, layout: next }),
        replace: true,
      }),
    [navigate],
  );
  // Problems opens grouped by Reason, where its group actions (Delete all,
  // backfills, Open in list) live; `none` keeps an explicit ungrouping.
  const group = embedded ? undefined : groupBy;
  const inspection = useEntityPreview(
    undefined,
    embedded ? undefined : PREVIEW_OPTIONS,
  );
  const openingSort = workQueueList.defaultSortOf(routeView);
  const tableState = useTableState({
    initialSort: openingSort.orderBy,
    initialSortDesc: openingSort.direction === "desc",
    filterSpecs: FILTER_SPECS,
    urlSync: !embedded,
    readUrlState: !embedded,
    syncPaginationToUrl: false,
  });
  const activeGroup = workQueueList.grouping.find(
    (choice) => choice.key === group && !choice.reason,
  );
  const queueFilters = useCallback(
    (state: TableStateReturn) => ({
      ...buildQueueFilters(state, FILTER_SPECS),
      ...fixedScope,
      group: workQueueInput.shape.group.safeParse(activeGroup?.key).data,
    }),
    [activeGroup, fixedScope],
  );
  const list = useInfiniteTableList({
    queryOptions: queueQueryPlan,
    buildFilters: queueFilters,
    tableState,
    summaryOnly: layout !== "table",
  });
  const firstPage = list.pages?.[0];
  const sessionVisibleRecords = useMemo(
    () =>
      [
        ...new Set(
          list.data.flatMap((row) => (row.recordId ? [row.recordId] : [])),
        ),
      ].slice(0, 100),
    [list.data],
  );
  const agentView =
    buildQueueFilters(tableState, FILTER_SPECS).view === "agent";
  const claims = useQuery({
    ...run.memberSessionAssignments.queryOptions({
      records: sessionVisibleRecords,
    }),
    enabled: agentView && sessionVisibleRecords.length > 0,
  });
  const reasons = firstPage?.meta.reasons ?? NO_REASONS;
  const ownerRoster = useDeferredEntityRosters(OWNER_ROSTER).owner;
  // A reason opened in place states its scope once, in its row: the columns
  // that scope holds constant leave its table, as does an Owner every loaded
  // row shares, and the actions take their content's width.
  // Keyed by its column ids: the scope object is rebuilt on every render.
  const fixedKey = fixedScope && fixedColumns(fixedScope).join(" ");
  const fixed = useMemo(
    () =>
      fixedKey === undefined
        ? undefined
        : new Set(fixedKey.split(" ").filter(Boolean)),
    [fixedKey],
  );
  const drillRows = embedded ? list.data : undefined;
  const actionsSize = drillRows ? actionsWidth(drillRows) : 160;
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<QueueTableRow>((add) => {
        queueColumns(reasons, ownerRoster, !embedded, actionsSize).visit(
          (column) =>
            add({
              ...column,
              // Never offer a filter the scope would override.
              enableColumnFilter:
                column.id && fixed?.has(column.id)
                  ? false
                  : column.enableColumnFilter,
            }),
        );
      }),
    [reasons, ownerRoster, embedded, actionsSize, fixed],
  );
  const columnVisibility = useMemo(() => {
    if (!fixed || !drillRows) return undefined;
    // A column empty on every loaded row, or the same across several, says
    // nothing in a drill; the reason heading already names what rows share.
    const constant = (
      value: (row: QueueTableRow) => string | number | null | undefined,
    ) => {
      const values = new Set(
        drillRows.map((row) => JSON.stringify(value(row) ?? null)),
      );
      return values.size <= 1 && (drillRows.length > 1 || values.has("null"));
    };
    return {
      ...HIDDEN_COLUMNS,
      ...Object.fromEntries([...fixed].map((id) => [id, false])),
      ...(constant(ownerLabel) ? { owner: false } : {}),
      ...(constant((row) => row.entity) ? { entity: false } : {}),
      ...(constant((row) => row.executor) ? { executor: false } : {}),
      ...(constant((row) => row.amount) ? { amount: false } : {}),
    };
  }, [fixed, drillRows]);
  const selection = useBulkActions({ config: COPY_ACTIONS });
  const { clearSelection, onRowSelectionChange } = selection;
  const scope = JSON.stringify(queueFilters(tableState));
  const queryScope = JSON.stringify([scope, tableState.sorting]);
  const activeQueryScope = useRef(queryScope);
  activeQueryScope.current = queryScope;
  const previousScope = useRef(scope);
  useEffect(() => {
    if (previousScope.current === scope) return;
    previousScope.current = scope;
    clearSelection();
  }, [scope, clearSelection]);
  const availableRowIds = useMemo(
    () =>
      new Set(
        list.data.filter((row) => row.recordId !== null).map((row) => row.id),
      ),
    [list.data],
  );
  useEffect(() => {
    if (list.infiniteScroll.isTransitioning) return;
    onRowSelectionChange((current) =>
      reconcileRowSelection(current, availableRowIds),
    );
  }, [
    availableRowIds,
    list.infiniteScroll.isTransitioning,
    onRowSelectionChange,
  ]);
  const setGroup = useCallback(
    (next: string | null) => {
      void navigate({
        to: ".",
        search: (prev) => ({
          ...prev,
          group: next ?? (prev.view === PROBLEMS_VIEW ? "none" : undefined),
        }),
        replace: true,
      });
    },
    [navigate],
  );
  const table = useTableConfig({
    data: list.data,
    columns,
    tableState,
    totalCount: list.data.length,
    getRowId: queueRowId,
    enableRowSelection: canSelect,
    rowSelection: selection.rowSelection,
    onRowSelectionChange: selection.onRowSelectionChange,
    initialColumnVisibility: HIDDEN_COLUMNS,
    columnVisibility,
    filterFields: embedded ? [] : FILTER_FIELDS,
    scrollRestorationId: embedded
      ? `${label}:${JSON.stringify(fixedScope)}`
      : label,
    grouping: {
      choices: GROUP_MENU,
      active: activeGroup?.key ?? null,
      onChange: setGroup,
    },
  });
  const groups = firstPage?.meta.groups ?? NO_GROUPS;
  const groupActions = firstPage?.meta.groupActions;
  const { setColumnFilters } = tableState;
  const groupConfig = useMemo<GroupConfig | undefined>(
    () =>
      activeGroup
        ? {
            choice: activeGroup,
            groups,
            memberships: list.memberships ?? [],
            canFilter: (section) =>
              sectionFilter(activeGroup, section) !== undefined,
            onFilter: (section) => {
              const filter = sectionFilter(activeGroup, section);
              if (filter)
                setColumnFilters((previous) => [
                  ...previous.filter(({ id }) => id !== filter.id),
                  filter,
                ]);
            },
            header: (section) => {
              const key = section.path[0];
              const actions = key ? groupActions?.[key] : undefined;
              return actions?.length && key
                ? {
                    actions: (
                      <WorkActions
                        actions={actions}
                        target={{
                          scope: "group",
                          reason: key,
                          count: section.count,
                        }}
                      />
                    ),
                  }
                : {};
            },
          }
        : undefined,
    [activeGroup, groups, groupActions, list.memberships, setColumnFilters],
  );
  const rows = table.getRowModel().rows;
  const selectedRows = table.getFilteredSelectedRowModel().rows;
  const session = useMutation(run.memberSessionStart.mutationOptions());
  const sessionRecords = [
    ...new Set(
      selectedRows.flatMap((row) =>
        row.original.recordId ? [row.original.recordId] : [],
      ),
    ),
  ];
  const [isSelectingAll, setIsSelectingAll] = useState(false);
  const selectAllMatching = useCallback(async () => {
    setIsSelectingAll(true);
    try {
      const all = await list.infiniteScroll.loadAllPages();
      if (activeQueryScope.current !== queryScope) return;
      table.setRowSelection(
        Object.fromEntries(
          all
            .filter((row) => row.recordId !== null)
            .map((row) => [row.id, true]),
        ),
      );
      if (list.totalCount !== undefined && all.length < list.totalCount)
        toast.warning(
          `Selected the first ${formatCount(all.length)} of ${formatCount(list.totalCount)} — too many to select at once. Narrow the filters to cover the rest.`,
        );
    } finally {
      setIsSelectingAll(false);
    }
  }, [list.infiniteScroll, list.totalCount, queryScope, table]);

  // The current row: the inspected record, else the row J/K last reached.
  // Clicking inspects; rows without a record open through their own link.
  const [cursor, setCursor] = useState<string | null>(null);
  const currentRowId = inspection.preview?.rowKey ?? cursor ?? undefined;
  const { inspectRow, isInspectorOpen } = inspection;
  const selectRow = useCallback(
    (row: CubbyRow<QueueTableRow>) => {
      setCursor(row.id);
      if (canPreview(row)) inspectRow(previewRow(row));
    },
    [inspectRow],
  );
  const currentHref = (() => {
    const row = rows.find((candidate) => candidate.id === currentRowId);
    return row ? workRowHref(rowSource(row.original)) : undefined;
  })();
  // J/K walk the loaded rows until the inspector opens and owns them;
  // Enter opens the current row's full page, as its link would.
  const keyState = useRef({ rows, currentRowId, currentHref });
  keyState.current = { rows, currentRowId, currentHref };
  useEffect(() => {
    if (isInspectorOpen || embedded || layout !== "table") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        (event.target instanceof Element &&
          event.target.closest(
            "a, button, input, textarea, select, [contenteditable], [role=combobox], [role=listbox], [role=menu], [role=dialog]",
          ))
      )
        return;
      const state = keyState.current;
      const key = event.key.toLowerCase();
      if (key === "j" || key === "k") {
        event.preventDefault();
        const index = state.rows.findIndex(
          (row) => row.id === state.currentRowId,
        );
        const next =
          state.rows[index === -1 ? 0 : index + (key === "j" ? 1 : -1)];
        if (!next) return;
        setCursor(next.id);
        // The current-row marker lands with the next commit.
        requestAnimationFrame(() =>
          document
            .querySelector("tr.table-record-row[data-current='true']")
            ?.scrollIntoView({ block: "nearest" }),
        );
      } else if (event.key === "Enter" && state.currentHref) {
        event.preventDefault();
        void navigate({ to: state.currentHref });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isInspectorOpen, navigate, embedded, layout]);

  const isLoading = useHydratedLoading(list.isLoading);
  const isTransitioning = list.infiniteScroll.isTransitioning;
  const hasFilters = tableState.columnFilters.length > 0;
  const meta = firstPage?.meta;
  const viewCounts = firstPage?.meta.viewCounts;
  const view = buildQueueFilters(tableState, FILTER_SPECS).view;
  const setView = (next: WorkQueueView | undefined) => {
    const sort = workQueueList.defaultSortOf(next);
    tableState.setSorting([
      { id: sort.orderBy, desc: sort.direction === "desc" },
    ]);
    tableState.setColumnFilters((previous) => [
      ...previous.filter((filter) => filter.id !== "view"),
      ...(next ? [{ id: "view", value: next }] : []),
    ]);
  };
  const tabsTarget = usePageWorkbenchTarget("tabs", !embedded);
  const PreviewSheet = inspection.PreviewSheet;
  const layoutPicker = (
    <Picker
      mode="segmented"
      label="Work queue layout"
      compact
      options={[
        { value: "summary", label: "Summary" },
        { value: "pivot", label: "Pivot" },
        { value: "table", label: "Records" },
      ]}
      value={layout}
      onValueChange={(value) => {
        const next = workQueueLayout.safeParse(value).data;
        if (next) setLayout(next);
      }}
    />
  );
  const drill = useCallback(
    (path: readonly string[]) => {
      setColumnFilters((previous) =>
        withGroupFilters(
          previous,
          path.map((key, depth) => ({
            id: depth === 0 ? "reason" : "entity",
            value: [key],
          })),
        ),
      );
      setLayout("table");
    },
    [setColumnFilters, setLayout],
  );

  const emptyState = (
    <EmptyState
      size="page"
      icon={TrayIcon}
      className="py-10"
      action={
        hasFilters ? (
          <Button variant="outline" onClick={() => table.resetColumnFilters()}>
            Clear filters
          </Button>
        ) : undefined
      }
    >
      {hasIncompleteWorkInputs(firstPage?.meta)
        ? "No known work while inputs are incomplete."
        : hasFilters
          ? "No work matches these filters."
          : "Nothing here."}
    </EmptyState>
  );

  if (embedded)
    return (
      <>
        <RTable
          table={table}
          ariaLabel={label}
          embedded
          toolbarMode="none"
          isLoading={isLoading}
          error={list.error}
          infiniteScroll={list.infiniteScroll}
          refreshControls={list.refreshControls}
          onRowClick={selectRow}
          getMobileDetailsHref={(row) => workRowHref(rowSource(row))}
          emptyState={emptyState}
        />
        <PreviewSheet />
      </>
    );

  return (
    <>
      <WorkInputStatus meta={firstPage?.meta} />
      {view === "agent" ? (
        <div className="flex flex-wrap items-center gap-3 px-3.5 pt-2 md:px-4">
          {session.data ? (
            <MemberSessionPanel
              code={session.data.run}
              onReset={() => session.reset()}
            />
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={
                  !sessionRecords.length ||
                  sessionRecords.length > 20 ||
                  session.isPending
                }
                onClick={() => session.mutate({ records: sessionRecords })}
              >
                Start Member session
              </Button>
              <MemberSessionAction />
            </>
          )}
          {session.error ? (
            <span role="alert" className="text-xs text-destructive">
              {session.error.message}
            </span>
          ) : null}
          <p className="text-xs text-muted-foreground">
            Select up to 20 Agent records in Records to start. The session's
            claims expire without a heartbeat.
          </p>
          {claims.data ? (
            <p className="text-xs text-muted-foreground">
              {formatCount(claims.data.claimed.length)} claimed by your sessions
              among the first {formatCount(sessionVisibleRecords.length)} loaded
              records. Other members' claims are not shown.
            </p>
          ) : claims.isError ? (
            <p className="text-xs text-destructive">
              Couldn't read session claims.
            </p>
          ) : null}
        </div>
      ) : null}
      {tabsTarget &&
        createPortal(
          <ViewTabs
            label="Work views"
            tabs={[
              {
                key: "all",
                label: "All",
                count: viewCounts?.all,
                active: view === undefined,
                onSelect: () => setView(undefined),
              },
              // The member's review rows are Today's Needs you.
              ...workQueueList.views
                .filter((tab) => tab.key !== "human")
                .map((tab) => ({
                  key: tab.key,
                  label: tab.label,
                  count: viewCounts?.[tab.key],
                  active: view === tab.key,
                  onSelect: () => setView(tab.key),
                })),
            ]}
          />,
          tabsTarget,
        )}
      {layout !== "table" ? (
        <>
          <DataTableToolbar
            table={table}
            showViewOptions={false}
            actions={layoutPicker}
            isTransitioning={isTransitioning}
            portalWorkbenchUtilities
          />
          <WorkQueueSummary
            meta={meta}
            pivot={layout === "pivot"}
            isLoading={isLoading}
            isTransitioning={isTransitioning}
            error={list.error}
            onRetry={() => {
              void list.refreshControls.onRefresh();
            }}
            onDrill={drill}
            renderRecords={(reason) => (
              <WorkQueue
                scope={{
                  ...buildQueueFilters(tableState, FILTER_SPECS),
                  reason: [reason],
                }}
              />
            )}
          />
        </>
      ) : (
        // The desktop table fills the viewport from its top; the negative
        // margin cancels the canvas's bottom padding and the card's border so
        // the page itself never scrolls.
        <div className="px-3.5 pt-3.5 md:-mb-6.5 md:px-4 md:pt-4">
          <div className="record-card overflow-hidden p-0!">
            <RTable
              table={table}
              ariaLabel={label}
              isLoading={isLoading}
              error={list.error}
              infiniteScroll={list.infiniteScroll}
              refreshControls={list.refreshControls}
              groupConfig={groupConfig}
              actions={
                <>
                  {layoutPicker}
                  <GroupMenu table={table} />
                </>
              }
              inspectorToggle={
                isInspectorOpen ? null : inspection.inspectorToggle
              }
              desktopInspector={inspection.dockedInspector}
              currentRowId={currentRowId}
              onRowClick={selectRow}
              onRowHover={(row) =>
                canPreview(row) && inspection.onRowHover(previewRow(row))
              }
              onRowHoverEnd={(row) =>
                canPreview(row) && inspection.onRowHoverEnd(previewRow(row))
              }
              getMobileDetailsHref={(row) => workRowHref(rowSource(row))}
              bulkActionBar={
                <BulkActionBar
                  selectedCount={selectedRows.length}
                  selectedRows={selectedRows}
                  moneyTotals={tableMoneyTotals(
                    table.getVisibleLeafColumns(),
                    selectedRows,
                  )}
                  actions={selection.getAvailableActions(selectedRows)}
                  onExecute={selection.executeAction}
                  onClearSelection={clearSelection}
                  isExecuting={selection.isExecuting}
                  currentAction={selection.currentAction}
                  disabled={isTransitioning}
                  selectAllMatching={{
                    totalCount: list.totalCount,
                    loadedCount: list.data.length,
                    onSelectAll: selectAllMatching,
                    isSelectingAll,
                  }}
                />
              }
              emptyState={emptyState}
            />
          </div>
        </div>
      )}
      <PreviewSheet />
    </>
  );
}
