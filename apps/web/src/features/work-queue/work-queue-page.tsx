import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  workExecutorOptions,
  workFamilyOptions,
  workQueueLayout,
  workQueueList,
  workCauseQueueInput,
  type WorkCauseQueueOutput,
  type WorkQueueRow,
  type WorkQueueView,
  workRecordTypeOptions,
} from "@cubby/schemas/work-queue";
import { memberCanWork } from "@cubby/schemas/work-queue-policy";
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
import { DataTableToolbar } from "~/entity/table/data-table-toolbar";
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

const NO_REASONS: WorkCauseQueueOutput["reasons"] = [];
type QueueFilters = Omit<
  z.input<typeof workCauseQueueInput>,
  "limit" | "cursor"
>;
// A work row is identified by its key, independently of its record.
type QueueTableRow = Omit<WorkQueueRow, "id"> & {
  id: string;
  recordId: WorkQueueRow["id"];
};
type QueueTablePage = Omit<WorkCauseQueueOutput, "items"> & {
  items: QueueTableRow[];
  meta: ListQueryResponse<QueueTableRow>["meta"];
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
  return workCauseQueueInput.parse(
    buildFiltersFromManifest(specs, state.getColumnFilterValues),
  );
};
const queueQueryPlan: ListQueryOptionsFn<
  QueueFilters,
  QueueTableRow,
  QueueTablePage
> = ({ filters, pagination, cursor }) => {
  const input = workCauseQueueInput.parse({
    ...filters,
    limit: pagination.pageSize || 25,
    cursor,
  });
  const options = workQueue.queue.queryOptions(input);
  return {
    queryKey: options.queryKey,
    meta: options.meta,
    execute: async (signal, consistency) => {
      const result = await workQueue.queue.call(input, { signal, consistency });
      return {
        ...result,
        meta: {
          ...pagination,
          totalCount: input.cause ? result.totalCount : undefined,
          hasNextPage: result.nextCursor !== null,
          nextCursor: result.nextCursor,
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
function combineCausePages(
  pages: readonly QueueTablePage[] | undefined,
): WorkCauseQueueOutput | undefined {
  const first = pages?.[0];
  const last = pages?.at(-1);
  if (!pages || !first || !last) return undefined;
  const causes = [
    ...new Map(
      pages.flatMap((page) =>
        page.causes.map((cause) => [cause.key, cause] as const),
      ),
    ).values(),
  ];
  const coverage = {
    incompleteSources: [
      ...new Map(
        pages.flatMap((page) =>
          (page.coverage.incompleteSources ?? []).map(
            (entry) => [entry.source, entry] as const,
          ),
        ),
      ).values(),
    ],
    incompleteProjectIds: [
      ...new Set(
        pages.flatMap((page) => page.coverage.incompleteProjectIds ?? []),
      ),
    ],
    incompleteDiagnosticSources: [
      ...new Map(
        pages.flatMap((page) =>
          (page.coverage.incompleteDiagnosticSources ?? []).map(
            (entry) => [entry.key, entry] as const,
          ),
        ),
      ).values(),
    ],
  };
  const partialReason = pages.find((page) => page.partialReason)?.partialReason;
  return {
    ...first,
    causes,
    coverage,
    partialReason,
    nextCursor: last.nextCursor,
    totalCount:
      last.nextCursor || partialReason
        ? undefined
        : causes.reduce((sum, cause) => sum + (cause.count ?? 0), 0),
    items: [],
  };
}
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
          render={<Link to="/work/suggestions" search={suggestions} />}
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
  reasons: WorkCauseQueueOutput["reasons"],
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
  search: Partial<Pick<WorkQueueSearch, "layout" | "view" | "cause" | "order">>;
}) {
  return (
    <Page title="Work queue" listChrome="workbench" layout="full" canvas>
      <WorkQueue
        layout={search.layout}
        cause={search.cause}
        order={search.order}
      />
    </Page>
  );
}

function WorkQueue({
  cause,
  order,
  layout = "summary",
}: {
  cause?: string;
  order?: "valuable" | "oldest";
  layout?: z.infer<typeof workQueueLayout>;
}) {
  const navigate = useNavigate();
  const records = layout === "table" && Boolean(cause);
  const label = "Work queue";
  const setLayout = useCallback(
    (next: z.infer<typeof workQueueLayout>) =>
      void navigate({
        to: ".",
        search: (prev) => ({ ...prev, layout: next }),
        replace: true,
      }),
    [navigate],
  );
  const inspection = useEntityPreview(undefined, PREVIEW_OPTIONS);
  const tableState = useTableState({
    initialSort: "date",
    initialSortDesc: false,
    filterSpecs: FILTER_SPECS,
    urlSync: true,
    readUrlState: true,
    syncPaginationToUrl: false,
  });
  const queueFilters = useCallback(
    (state: TableStateReturn) => ({
      ...buildQueueFilters(state, FILTER_SPECS),
      cause: records ? cause : undefined,
      order: order ?? "valuable",
    }),
    [cause, order, records],
  );
  const list = useInfiniteTableList({
    queryOptions: queueQueryPlan,
    buildFilters: queueFilters,
    tableState,
    summaryOnly: !records,
  });
  const firstPage = list.pages?.[0];
  const summary = useMemo(
    () => (records ? undefined : combineCausePages(list.pages)),
    [records, list.pages],
  );
  const view = buildQueueFilters(tableState, FILTER_SPECS).view;
  const sessionVisibleRecords = useMemo(
    () =>
      [
        ...new Set(
          list.data.flatMap((row) =>
            row.recordId && memberCanWork(row) ? [row.recordId] : [],
          ),
        ),
      ].slice(0, 100),
    [list.data],
  );
  const claims = useQuery({
    ...run.memberSessionAssignments.queryOptions({
      records: sessionVisibleRecords,
    }),
    enabled:
      (view === "agent" || view === "external") &&
      sessionVisibleRecords.length > 0,
  });
  const reasons = firstPage?.reasons ?? NO_REASONS;
  const ownerRoster = useDeferredEntityRosters(OWNER_ROSTER).owner;
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<QueueTableRow>((add) =>
        queueColumns(reasons, ownerRoster, true, 160).visit((column) =>
          add({ ...column, enableSorting: false }),
        ),
      ),
    [reasons, ownerRoster],
  );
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
    filterFields: FILTER_FIELDS,
    scrollRestorationId: label,
  });
  const { setColumnFilters } = tableState;
  const rows = table.getRowModel().rows;
  const selectedRows = table.getFilteredSelectedRowModel().rows;
  const session = useMutation(run.memberSessionStart.mutationOptions());
  const canStartSession =
    selectedRows.length > 0 &&
    selectedRows.every((row) => memberCanWork(row.original));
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
    if (isInspectorOpen || !records) return;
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
  }, [isInspectorOpen, navigate, records]);

  const isLoading = useHydratedLoading(list.isLoading);
  const isTransitioning = list.infiniteScroll.isTransitioning;
  const hasFilters = tableState.columnFilters.length > 0;
  const coverage = summary?.coverage ?? firstPage?.coverage;
  const setView = (next: WorkQueueView | undefined) => {
    void navigate({
      to: ".",
      search: (previous) => ({ ...previous, cause: undefined }),
      replace: true,
    });
    tableState.setColumnFilters((previous) => [
      ...previous.filter((filter) => filter.id !== "view"),
      ...(next ? [{ id: "view", value: next }] : []),
    ]);
  };
  const tabsTarget = usePageWorkbenchTarget("tabs", true);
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
    ([cause, type]: readonly string[]) => {
      if (!cause) return;
      if (type)
        setColumnFilters((previous) =>
          withGroupFilters(previous, [{ id: "entity", value: [type] }]),
        );
      void navigate({
        to: ".",
        search: (previous) => ({ ...previous, cause, layout: "table" }),
      });
    },
    [navigate, setColumnFilters],
  );
  const orderPicker = (
    <Picker
      mode="segmented"
      label="Order within cause"
      compact
      value={order ?? "valuable"}
      options={[
        { value: "valuable", label: "Valuable" },
        { value: "oldest", label: "Oldest" },
      ]}
      onValueChange={(value) => {
        if (value !== "valuable" && value !== "oldest") return;
        void navigate({
          to: ".",
          search: (previous) => ({ ...previous, order: value }),
          replace: true,
        });
      }}
    />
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
      {hasIncompleteWorkInputs(coverage)
        ? "No known work while inputs are incomplete."
        : hasFilters
          ? "No work matches these filters."
          : "Nothing here."}
    </EmptyState>
  );

  return (
    <>
      <WorkInputStatus meta={coverage} />
      {view === "agent" ||
      (view === "external" &&
        (sessionVisibleRecords.length > 0 || session.data)) ? (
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
                  !canStartSession ||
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
            Select up to 20 eligible records to start. Claims expire without a
            heartbeat.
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
                count: undefined,
                active: view === undefined,
                onSelect: () => setView(undefined),
              },
              // The member's review rows are Today's Needs you.
              ...workQueueList.views
                .filter((tab) => tab.key !== "human")
                .map((tab) => ({
                  key: tab.key,
                  label: tab.label,
                  count: undefined,
                  active: view === tab.key,
                  onSelect: () => setView(tab.key),
                })),
            ]}
          />,
          tabsTarget,
        )}
      {!records ? (
        <>
          <DataTableToolbar
            table={table}
            showViewOptions={false}
            actions={layoutPicker}
            isTransitioning={isTransitioning}
            portalWorkbenchUtilities
          />
          <WorkQueueSummary
            data={summary}
            pivot={layout === "pivot"}
            isLoading={isLoading}
            isTransitioning={isTransitioning}
            error={list.error}
            onRetry={() => {
              void list.refreshControls.onRefresh();
            }}
            onDrill={drill}
          />
          {list.infiniteScroll.hasNextPage && (
            <div className="px-3.5 pb-4 md:px-4">
              <Button
                variant="outline"
                size="sm"
                disabled={list.infiniteScroll.isFetchingNextPage}
                onClick={list.infiniteScroll.fetchNextPage}
              >
                {list.infiniteScroll.isFetchingNextPage
                  ? "Counting causes…"
                  : "Load more causes"}
              </Button>
            </div>
          )}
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
              actions={
                <>
                  {layoutPicker}
                  {orderPicker}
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
