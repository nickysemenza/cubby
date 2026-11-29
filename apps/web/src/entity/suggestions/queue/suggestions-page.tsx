import {
  type SuggestionListFamily,
  type SuggestionListFilters,
  type SuggestionListOut,
  type SuggestionListRow,
  suggestionListInput,
  suggestionCountsInput,
} from "@cubby/schemas/suggestion-list";
import { suggestionFilterDeclaration } from "@cubby/schemas/suggestion-list-declarations";
import { countLabel } from "@cubby/shared/pluralize";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import { ProhibitIcon } from "@phosphor-icons/react/dist/csr/Prohibit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { z } from "zod";

import { useDeferredEntityRosters } from "~/entity/hooks/use-deferred-reference-filter-options";
import { useInfiniteTableListScope } from "~/entity/hooks/use-infinite-table-list";
import { Page, usePageCount } from "~/entity/page/page";
import { FindSuggestionsDialog } from "~/entity/suggestions/find-suggestions-dialog";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { useChildListWorkbench } from "~/entity/table/use-child-list-workbench";
import type {
  ListQueryOptionsFn,
  ListQueryResponse,
} from "~/entity/table/use-paginated-table-core";
import {
  useTableState,
  type TableStateReturn,
} from "~/entity/table/use-table-state";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { suggestions } from "~/integrations/tanstack-query/generated/domains/suggestions.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import type { BulkActionsConfig } from "~/ui/data-table/bulk-actions.types";
import {
  selectedValues,
  sideValues,
  withSideValues,
} from "~/ui/data-table/filter-bar-core";
import type { CubbyTable, CubbyRow } from "~/ui/data-table/table-features";
import type { FilterConfig } from "~/ui/data-table/table-meta";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Panel } from "~/ui/layout/panel";
import { Toolbar } from "~/ui/layout/toolbar";
import { Button } from "~/ui/primitives/button";
import { Alert, AlertAction } from "~/ui/reui/alert";

import { useAcceptClean, type CleanTarget } from "./accept-clean";
import { AutomaticChanges } from "./automatic-changes";
import { recordSuggestionScope } from "./record-scope";
import { MobileEvidenceDisclosure } from "./suggestion-actions";
import { SuggestionEvidence } from "./suggestion-evidence";
import { acceptItem, dismissItem, neverSuggestItem } from "./suggestion-review";
import {
  SuggestionReviewProvider,
  useSuggestionReview,
} from "./suggestion-review-context";
import { FAMILY_CHIPS, RecordLink } from "./suggestion-values";
import {
  REFERENCE_ROSTERS,
  VIEW_HIDDEN_COLUMNS,
  buildSuggestionFilters,
  viewColumns,
  viewFilterSpecs,
  viewSetting,
  type SuggestionView,
} from "./suggestion-views";
import { parseRecordParam, type SuggestionsSearch } from "./suggestions-search";
import { SweepStatusLine, useRunningSweep } from "./sweep-status";

type Row = SuggestionListRow;

type ScopeFilters = z.input<typeof suggestionCountsInput>;

/** Record scoping selects subject records or related account/vendor suggestions. */
function scopeFilters(search: SuggestionsSearch): ScopeFilters {
  const record = parseRecordParam(search.record);
  const recordScope: ScopeFilters = record
    ? recordSuggestionScope(record.code)
    : {};
  return {
    ...recordScope,
    ...(search.family ? { family: search.family } : {}),
    ...(search.runId ? { runId: search.runId } : {}),
  };
}

/** The chosen family, or the one a record scope implies. */
const familyOf = (search: SuggestionsSearch) =>
  search.family ?? scopeFilters(search).family ?? "all";

/** Legacy automatic-application URLs redirect before rendering this page. */
const viewOf = (search: SuggestionsSearch): SuggestionView => familyOf(search);

/** A count as a segment's trailing hint; "…" while it loads. */
const countHint = (count: number | undefined, incomplete: boolean) =>
  count === undefined
    ? "…"
    : incomplete
      ? count > 0
        ? `${formatCount(count)}+`
        : "?"
      : formatCount(count);

const STATUS_OPTIONS: PickerOption[] = [
  { value: "pending", label: "Pending" },
  { value: "automatic", label: "Changes by Cubby" },
];

/** Pending work and the changes Cubby made on its own share one workspace. */
function StatusPicker({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label="Suggestion status"
      options={STATUS_OPTIONS}
      value={search.status ?? "pending"}
      onValueChange={(value) =>
        onSearch({ status: value === "automatic" ? value : undefined })
      }
    />
  );
}

type QueryFilters = {
  scope: ScopeFilters;
  view: SuggestionView;
  values: Partial<SuggestionListFilters>;
};

const ORDER_OPTIONS: PickerOption[] = suggestionFilterDeclaration.sorts
  .slice(0, 2)
  .map((sort) => ({ value: sort.key, label: sort.label }));

type SuggestionTablePage = Omit<SuggestionListOut, "meta"> & {
  meta: ListQueryResponse<Row>["meta"] &
    Pick<SuggestionListOut["meta"], "cleanCount">;
};
const queryPlan: ListQueryOptionsFn<QueryFilters, Row, SuggestionTablePage> = ({
  filters,
  pagination,
  sort,
}) => {
  const input = suggestionListInput.parse({
    ...filters.scope,
    ...filters.values,
    sort,
    offset: pagination.pageIndex * pagination.pageSize,
    limit: pagination.pageSize,
  });
  const options = suggestions.list.queryOptions(input);
  return {
    queryKey: options.queryKey,
    meta: options.meta,
    execute: async (signal, consistency) => {
      const result = await suggestions.list.call(input, {
        signal,
        consistency,
      });
      return {
        ...result,
        meta: {
          ...result.meta,
          hasNextPage: result.next !== null,
        },
      };
    },
  };
};

/** `2026-05` → `May 2026`, read in UTC so the month never shifts. */

/**
 * Focus that owns the arrow keys: text entry, a picker, a menu, a dialog,
 * or a segmented group. Review shortcuts never steal keys from them.
 */
const ownsKeys = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
    target.closest(
      "[role=combobox],[role=listbox],[role=menu],[role=menubar],[role=menuitem],[role=option],[role=dialog],[role=alertdialog],[role=group][aria-label],[aria-haspopup]:not([aria-haspopup=false])",
    ) !== null);

/** Brings the keyboard-current row into view without moving focus. */
const revealRow = (container: HTMLElement | null) =>
  requestAnimationFrame(() =>
    container
      ?.querySelector("[data-current=true]")
      ?.scrollIntoView({ block: "nearest" }),
  );

/** The Suggestions page: one table over every family's pending Suggestions. */
export function SuggestionsPage({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>, replace?: boolean) => void;
}) {
  const [finding, setFinding] = useState(false);
  const queryClient = useQueryClient();
  const refreshSuggestions = useCallback(
    () => void invalidateOperationTags(queryClient, ripple.suggestions),
    [queryClient],
  );
  const runningSweep = useRunningSweep(!search.sweep);
  const sweep = search.sweep ?? runningSweep;
  const sweepStatus = sweep ? (
    <SweepStatusLine
      key={sweep}
      runId={sweep}
      // A finished Sweep published new Suggestions: refresh rows and counts.
      onSettled={refreshSuggestions}
    />
  ) : null;
  return (
    <Page
      variant="list"
      listChrome="workbench"
      title="Suggestions"
      layout="full"
      bodyGutter="none"
      workbenchControls={<StatusPicker search={search} onSearch={onSearch} />}
      actions={
        <Button onClick={() => setFinding(true)}>Find suggestions…</Button>
      }
    >
      <FindSuggestionsDialog
        open={finding}
        onOpenChange={setFinding}
        preset={
          search.family === "field" ? { families: [search.family] } : undefined
        }
        onStarted={(runId) => onSearch({ sweep: runId })}
      />
      {search.status === "automatic" ? (
        <div className="flex flex-col gap-2 px-2 py-2 md:px-4">
          {sweepStatus}
          <ScopeChips
            onSearch={onSearch}
            search={{ ...search, runId: undefined }}
          />
          <AutomaticChanges
            key={search.auditFamily ?? "all"}
            auditFamily={search.auditFamily}
            record={parseRecordParam(search.record)?.code}
          />
        </div>
      ) : (
        <SuggestionsTable
          // Each view owns its own columns, filter URL keys and selection.
          key={viewOf(search)}
          search={search}
          onSearch={onSearch}
          status={sweepStatus}
        />
      )}
    </Page>
  );
}

function FamilyChips({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>) => void;
}) {
  const { family: _family, ...scope } = scopeFilters({
    ...search,
    family: undefined,
  });
  const counts = useQuery({
    ...suggestions.counts.queryOptions(scope),
  });
  const count = (family?: SuggestionListFamily) => {
    if (!counts.data) return undefined;
    return counts.data.families
      .filter((row) => !family || row.family === family)
      .reduce((sum, row) => sum + row.pending, 0);
  };
  const incomplete = Boolean(counts.error);
  return (
    <div className="max-w-full">
      {counts.error ? (
        <ErrorDisplay
          error={counts.error}
          title="suggestion counts"
          onRetry={() => void counts.refetch()}
        />
      ) : null}
      <div className="max-w-full overflow-x-auto">
        <Picker
          mode="segmented"
          label="Suggestion families"
          options={[
            {
              value: "all",
              label: "All",
              hint: countHint(count(), incomplete),
            },
            ...FAMILY_CHIPS.map((chip) => ({
              value: chip.family,
              label: chip.label,
              hint: countHint(count(chip.family), incomplete),
            })),
          ]}
          value={familyOf(search)}
          onValueChange={(value) =>
            onSearch({
              family: FAMILY_CHIPS.find((chip) => chip.family === value)
                ?.family,
              group: undefined,
            })
          }
        />
      </div>
    </div>
  );
}

/** The route's record and Run scopes as removable chips, named by their records. */
function ScopeChips({
  search,
  onSearch,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>) => void;
}) {
  const record = parseRecordParam(search.record);
  if (!record && !search.runId) return null;
  const chip = (label: string, link: ReactNode, clear: () => void) => (
    <span className="inline-flex items-center gap-1 rounded-md border bg-card px-1.5 py-0.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {link}
      <RemoveButton
        type="button"
        aria-label={`Clear ${label.toLowerCase()} scope`}
        onClick={clear}
        className="rounded-sm text-muted-foreground"
      />
    </span>
  );
  return (
    <div className="flex flex-wrap gap-1.5">
      {record
        ? chip(
            "Record",
            <RecordLink record={{ entity: record.entity, id: record.code }} />,
            () => onSearch({ record: undefined }),
          )
        : null}
      {search.runId
        ? chip(
            "Run",
            <RecordLink record={{ entity: "run", id: search.runId }} />,
            () => onSearch({ runId: undefined }),
          )
        : null}
    </div>
  );
}

/** The quick filters a view keeps outside the Filters disclosure. */
const QUICK_FILTERS = {
  all: ["strength"],
  field: ["entity", "field", "kind"],

  recommendation: ["relation", "entityKind"],
  transfer_pair: ["clean", "strength", "owner"],
} satisfies Partial<Record<SuggestionView, readonly string[]>>;

function QuickFilters({
  table,
  view,
  tableState,
}: {
  table: CubbyTable<Row>;
  view: SuggestionView;
  tableState: TableStateReturn;
}) {
  return (
    <>
      {(viewSetting(QUICK_FILTERS, view) ?? QUICK_FILTERS.all).map(
        (columnId) => {
          const column = table.getColumn(columnId);
          const config: FilterConfig | undefined =
            column?.columnDef.meta?.filterConfig;
          if (!config?.options || config.freeText) return null;
          const label =
            config.label ??
            (typeof column?.columnDef.header === "string"
              ? column.columnDef.header
              : (column?.columnDef.meta?.presentation?.label ?? "Filter"));
          const options = config.options;
          return (
            <Picker
              key={columnId}
              multiple
              compact
              label={label}
              placeholder={`Any ${label.toLowerCase()}`}
              className="w-full md:w-44"
              options={options}
              isLoading={config.isLoading}
              onSearchChange={config.onSearchChange}
              records={config.records}
              onOpenChange={(open) => {
                if (open)
                  config.onActivate?.(
                    selectedValues(
                      tableState.getColumnFilterValues(columnId) ?? [],
                    ),
                  );
              }}
              values={sideValues(
                tableState.getColumnFilterValues(columnId) ?? [],
                "is",
              )}
              onValuesChange={(values) => {
                const next = withSideValues(
                  tableState.getColumnFilterValues(columnId) ?? [],
                  "is",
                  values,
                );
                tableState.setColumnFilters((previous) => [
                  ...previous.filter((filter) => filter.id !== columnId),
                  ...(next.length ? [{ id: columnId, value: next }] : []),
                ]);
              }}
            />
          );
        },
      )}
    </>
  );
}

function SuggestionsTable({
  search,
  onSearch,
  status,
}: {
  search: SuggestionsSearch;
  onSearch: (patch: Partial<SuggestionsSearch>) => void;
  /** The Sweep line, read in the workbench band's status slot. */
  status: ReactNode;
}) {
  const view = viewOf(search);
  const tableState = useTableState({
    initialSort: "ready",
    initialSortDesc: true,
    filterSpecs: viewFilterSpecs(view),
    urlSync: true,
    syncPaginationToUrl: false,
  });
  const scope = useMemo(() => scopeFilters(search), [search]);
  const buildFilters = useCallback(
    (state: TableStateReturn): QueryFilters => ({
      scope,
      view,
      values: buildSuggestionFilters(view, state),
    }),
    [scope, view],
  );
  const reviewScope = useInfiniteTableListScope({
    queryOptions: queryPlan,
    buildFilters,
    tableState,
  });
  const filters = useMemo(
    () => buildFilters(tableState),
    [buildFilters, tableState],
  );
  return (
    <SuggestionReviewProvider scope={reviewScope}>
      <SuggestionsTableBody
        view={view}
        filters={filters}
        tableState={tableState}
        status={status}
        chips={<FamilyChips search={search} onSearch={onSearch} />}
        scope={<ScopeChips search={search} onSearch={onSearch} />}
        cleanFilters={{
          ...filters.scope,
          ...filters.values,
        }}
      />
    </SuggestionReviewProvider>
  );
}

function SuggestionsTableBody({
  view,
  filters,
  tableState,
  cleanFilters,
  status,
  chips,
  scope,
}: {
  view: SuggestionView;
  filters: QueryFilters;
  tableState: TableStateReturn;
  cleanFilters: NonNullable<CleanTarget["filters"]>;
  status: ReactNode;
  chips: ReactNode;
  scope: ReactNode;
}) {
  const review = useSuggestionReview();
  const rosters = useDeferredEntityRosters(REFERENCE_ROSTERS);
  const columns = useMemo(() => viewColumns(view, rosters), [view, rosters]);
  const bulk: BulkActionsConfig<Row> = {
    actions: [
      {
        id: "dismiss",
        label: "Dismiss",
        icon: <EyeSlashIcon />,
        onExecute: async (rows) => {
          const failures = await review.review(
            rows.map((row) => row.original),
            dismissItem,
          );
          return { success: failures.length === 0 };
        },
      },
      {
        id: "never-suggest",
        label: "Never suggest",
        icon: <ProhibitIcon />,
        tone: "destructive",
        availability: (rows) =>
          rows.every((row) => neverSuggestItem(row.original) !== null)
            ? { status: "available" }
            : {
                status: "disabled",
                reason:
                  "Field suggestions have no lasting suppression; dismiss them instead.",
              },
        onExecute: async (rows) => {
          const failures = await review.review(
            rows.map((row) => row.original),
            neverSuggestItem,
          );
          return { success: failures.length === 0 };
        },
      },
    ],
  };
  const list = useChildListWorkbench({
    read: queryPlan,
    filters,
    columns,
    tableState,
    navigation: { kind: "none" },
    selection: bulk,
    initialColumnVisibility: viewSetting<Record<string, false>>(
      VIEW_HIDDEN_COLUMNS,
      view,
    ),
    scrollRestorationId: `suggestions-${view}`,
    rowContentVersion: review,
  });
  const table = list.model.table;
  const firstPage = list.pages?.[0];
  usePageCount(list.isLoading ? undefined : list.totalCount);
  const rowsById = useMemo(
    () => new Map(list.data.map((row) => [row.id, row.record])),
    [list.data],
  );
  const accept = useAcceptClean((id) => rowsById.get(id));
  const cleanCount = firstPage?.meta.cleanCount ?? 0;

  // Keyboard review: ↑/↓ move, → open evidence, ← close, A accept, D dismiss.
  const [current, setCurrent] = useState<string | undefined>();
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      ownsKeys(event.target) ||
      list.infiniteScroll.isTransitioning
    )
      return;
    const rows = list.data;
    const index = rows.findIndex((row) => row.id === current);
    const row = rows[index];
    const reviewable = row;
    // A settled row leaves the list: the next row (else the previous) stays current.
    const advance = () => {
      const next = rows[index + 1] ?? rows[index - 1];
      setCurrent(next?.id);
    };
    const handled = (() => {
      switch (event.key) {
        case "ArrowDown":
        case "ArrowUp": {
          const next =
            rows[
              Math.min(
                rows.length - 1,
                Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)),
              )
            ];
          if (next) setCurrent(next.id);
          revealRow(event.currentTarget);
          return true;
        }
        case "ArrowRight":
          if (row) review.toggleOpen(row.id, true);
          return Boolean(row);
        case "ArrowLeft":
          if (row) review.toggleOpen(row.id, false);
          return Boolean(row);
        case "a":
        case "A":
          if (reviewable) {
            void review.review([reviewable], (target) => acceptItem(target));
            advance();
            revealRow(event.currentTarget);
          }
          return Boolean(reviewable);
        case "d":
        case "D":
          if (reviewable) {
            void review.review([reviewable], dismissItem);
            advance();
            revealRow(event.currentTarget);
          }
          return Boolean(reviewable);
        default:
          return false;
      }
    })();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const order =
    tableState.sorting[0]?.id === "impact" && tableState.sorting.length === 1
      ? "impact"
      : tableState.sorting.length === 1 && tableState.sorting[0]?.id === "ready"
        ? "ready"
        : null;
  const renderDetail = useCallback(
    (row: CubbyRow<Row>) => <SuggestionEvidence row={row.original} />,
    [],
  );
  return (
    <div className="flex min-w-0 flex-col" onKeyDownCapture={onKeyDownCapture}>
      <div className="flex flex-col gap-2 px-2 py-2 md:px-4">
        <Toolbar
          label="Suggestion view"
          start={chips}
          end={
            <>
              <QuickFilters table={table} view={view} tableState={tableState} />
              <Picker
                mode="choose"
                compact
                label="Sort"
                className="w-full md:w-44"
                options={
                  order
                    ? ORDER_OPTIONS
                    : [
                        ...ORDER_OPTIONS,
                        { value: "custom", label: "Column sort" },
                      ]
                }
                value={order ?? "custom"}
                onValueChange={(value) => {
                  if (value === "ready" || value === "impact")
                    tableState.setSorting([{ id: value, desc: true }]);
                }}
              />
            </>
          }
          below={scope}
        />
        {cleanCount > 0 ? (
          <Panel
            tone="default"
            className="flex flex-wrap items-center gap-2 py-1.5 text-xs"
          >
            <span className="font-medium text-positive">Clean</span>
            <span>
              {countLabel(cleanCount, "suggestion", { formatted: true })} can be
              accepted together
            </span>
            <span className="text-muted-foreground">
              deterministic evidence, no competing candidate
            </span>
            <span className="ml-auto flex gap-1">
              <Button
                size="xs"
                disabled={accept.running || list.infiniteScroll.isTransitioning}
                onClick={() =>
                  accept.confirm({
                    label: "Every clean suggestion in this view",
                    count: cleanCount,
                    filters: cleanFilters,
                  })
                }
              >
                Accept {formatCount(cleanCount)} clean
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  tableState.setColumnFilters((previous) => [
                    ...previous.filter((filter) => filter.id !== "clean"),
                    { id: "clean", value: ["true"] },
                  ])
                }
              >
                Review first
              </Button>
            </span>
          </Panel>
        ) : null}
        {accept.dialogs}
        {review.failures.length ? (
          <Alert variant="destructive" className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="font-medium text-destructive">
                {countLabel(review.failures.length, "suggestion")} could not be
                settled
              </span>
              <AlertAction className="ml-auto">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={review.clearFailures}
                >
                  Clear
                </Button>
              </AlertAction>
            </div>
            <ul aria-label="Review failures" className="flex flex-col gap-0.5">
              {review.failures.map((failure) => (
                <li key={failure.row.id} className="flex min-w-0 gap-1.5">
                  <RecordLink record={failure.row.record} />
                  <span className="font-mono whitespace-pre-wrap text-destructive">
                    {failure.error}
                  </span>
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}
      </div>
      <ListWorkbench
        model={list.model}
        ariaLabel="Suggestions"
        contextualStatus={status}
        rowDetail={{ openIds: review.openIds, render: renderDetail }}
        currentRowId={current}
        onRowClick={(row) => setCurrent(row.id)}
        renderMobileRowFooter={(row) => (
          <MobileEvidenceDisclosure row={row}>
            <SuggestionEvidence row={row} />
          </MobileEvidenceDisclosure>
        )}
        showColumnMenu
        emptyState={
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            No pending suggestions.
          </p>
        }
      />
    </div>
  );
}
