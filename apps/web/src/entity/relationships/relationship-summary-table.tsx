import type { RelatedSummaryOutput } from "@cubby/schemas/related-view";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import type { CellData, OnChangeFn, SortingState } from "@tanstack/react-table";
import { type FC, useCallback, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ImageThumbnail } from "~/entity/table/image-thumbnail";
import { relatedData } from "~/integrations/tanstack-query/generated/domains/relatedData.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnDef,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { ImageIcon } from "~/ui/icons/image.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Input } from "~/ui/primitives/input";
import { Stack } from "~/ui/surfaces/stack";

import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";
import { createCurrencyColumn } from "../table/column-helpers";
import RTable from "../table/table";

const PAGE_SIZE = 25;

const SORT_COLUMNS = { target: "target", netSpend: "netSpend" } as const;
type SortField = keyof typeof SORT_COLUMNS;

type SummaryRow = RelatedSummaryOutput["data"][number];
/** `id` is what TanStack keys rows by, and what `InfiniteScrollControls` wants. */
type SummaryTableRow = SummaryRow & { id: string };

type Column = "target" | "items" | "sharedCharges" | "coverage" | "netSpend";

interface RelationshipSummaryTableProps {
  relationKey: "purchase.projects";
  sourceId: string;
  columns: readonly Column[];
  defaultSort: { field: SortField; direction: "asc" | "desc" };
  emptyCopy: string;
  nullLabel?: string;
  /** Exact ledger scope for one aggregate bucket. */
  expenseHref: (target: SummaryRow["target"]) => string;
}

const COLUMN_LABELS = {
  target: "Name",
  items: "Items",
  sharedCharges: "Shared charges",
  coverage: "Coverage",
  netSpend: "Net spend",
} satisfies Record<Column, string>;

function sortFieldForColumn(column: string): SortField | undefined {
  return (Object.keys(SORT_COLUMNS) as SortField[]).find(
    (field) => SORT_COLUMNS[field] === column,
  );
}

function projectImage(target: SummaryRow["target"]) {
  return (
    <ImageThumbnail
      images={target?.image ? [target.image] : []}
      alt={target ? `${target.label} image` : "No linked image"}
      entity="project"
    />
  );
}

/**
 * A dense, read-only aggregate table over one relationship.
 *
 * Rows are aggregates rather than entity records, so nothing here is
 * inline-editable, selectable, or deletable — but the presentation is the
 * canonical `RTable` like every other table in the app. Sorting, searching, and
 * paging stay on the SERVER (the grouped values can't be re-sorted correctly
 * from one loaded page), which is why the table is hand-wired with
 * `manualSorting`/`manualFiltering` and fed `RTable`'s `infiniteScroll` controls
 * instead of going through `useEntityList`.
 */
export const RelationshipSummaryTable: FC<RelationshipSummaryTableProps> = ({
  relationKey,
  sourceId,
  columns,
  defaultSort,
  emptyCopy,
  nullLabel = "Unassigned",
  expenseHref,
}) => {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(defaultSort);

  const query = useInfiniteQuery({
    ...relatedData.summary.infiniteQueryOptions(
      {
        relationKey,
        sourceId,
        search: search || undefined,
        sort,
        offset: 0,
        limit: PAGE_SIZE,
      },
      {
        initialPageParam: 0,
        pageParamSchema: z.number().int().nonnegative(),
        page: (input, offset) => ({ ...input, offset }),
        getNextPageParam: (page) => page.nextOffset ?? undefined,
      },
    ),
    placeholderData: keepPreviousData,
  });

  const rows = useMemo<SummaryTableRow[]>(
    () =>
      (query.data?.pages ?? []).flatMap((page, pageIndex) =>
        page.data.map((row, index) => ({
          ...row,
          // The "Unassigned" bucket has no target, and one page can only ever
          // hold one of them — namespace it so a row id is still unique.
          id: row.target?.id ?? `unassigned-${pageIndex}-${index}`,
        })),
      ),
    [query.data],
  );
  // Every page carries the same full-set aggregates; the latest is the freshest.
  const summary = query.data?.pages.at(-1);

  const helper = useMemo(() => createCubbyColumnHelper<SummaryTableRow>(), []);

  // Every call site passes a fresh arrow / array literal. Column defs must not
  // churn on that: TanStack caches accessor results per row and only rebuilds
  // the row model when `data` changes, so a rebuilt column carrying a fresh
  // closure would still read stale cached values (see `createImageColumn`).
  const expenseHrefRef = useRef(expenseHref);
  expenseHrefRef.current = expenseHref;
  const columnsKey = columns.join(",");

  const tableColumns = useMemo(() => {
    const build = (
      column: Column,
      add: <TValue extends CellData>(
        definition: CubbyColumnDef<SummaryTableRow, TValue>,
      ) => void,
    ) => {
      switch (column) {
        case "target":
          add({
            ...helper.accessor((row) => row.target, {
              id: "target",
              header: COLUMN_LABELS.target,
              // The row's identity: it never folds, so a null bucket keeps
              // its label.
              meta: { className: "min-w-0 w-48", entityColumnRole: "identity" },
              cell: (info) => {
                const target = info.getValue();
                if (!target) {
                  return (
                    <span className="font-medium text-warning-ink">
                      {nullLabel}
                    </span>
                  );
                }
                return (
                  <EntityRefLink
                    entity={target.entity}
                    data={{ id: target.id, name: target.label }}
                    displayImage={
                      target.image ? { url: target.image.url } : null
                    }
                    bare
                  />
                );
              },
            }),
            enableSorting: sortFieldForColumn(column) !== undefined,
          });
          return;
        case "netSpend":
          add({
            ...createCurrencyColumn(helper, "netSpend", {
              header: COLUMN_LABELS.netSpend,
              className: "w-24",
            }),
            enableSorting: sortFieldForColumn(column) !== undefined,
          });
          return;
        case "items":
          add({
            ...createCurrencyColumn(helper, "itemSpend", {
              header: COLUMN_LABELS.items,
              className: "w-24",
            }),
            id: "items",
            enableSorting: false,
          });
          return;
        case "sharedCharges":
          add({
            ...createCurrencyColumn(helper, "sharedChargeSpend", {
              header: COLUMN_LABELS.sharedCharges,
              className: "w-28",
            }),
            id: "sharedCharges",
            enableSorting: false,
          });
          return;
        case "coverage":
          add({
            ...helper.accessor((row) => row.incomplete, {
              id: "coverage",
              header: COLUMN_LABELS.coverage,
              meta: { className: "w-24" },
              cell: (info) =>
                info.getValue() ? (
                  <span className="inline-flex items-center gap-1 text-warning-ink">
                    <WarningIcon
                      aria-hidden="true"
                      className="size-3 shrink-0"
                    />
                    Incomplete
                  </span>
                ) : (
                  <span className="text-muted-foreground">Complete</span>
                ),
            }),
            enableSorting: false,
          });
          return;
      }
    };

    return createCubbyColumnCollection<SummaryTableRow>((add) => {
      add(
        helper.display({
          id: "image",
          header: () => <ImageIcon className="size-3 text-muted-foreground" />,
          meta: {
            entityColumnRole: "image",
            className: "h-px w-8 overflow-hidden px-0 py-0",
          },
          cell: (info) => projectImage(info.row.original.target),
        }),
      );
      for (const column of columns) {
        // Only the columns the server can order by are sortable; the rest would
        // silently do nothing under `manualSorting`.
        build(column, add);
      }
      add(
        helper.display({
          id: "ledger",
          header: "",
          meta: { className: "w-16" },
          cell: (info) => {
            const target = info.row.original.target;
            return (
              <a
                href={expenseHrefRef.current(target)}
                className="text-link hover:underline"
                aria-label={`View ${target?.label ?? nullLabel} expenses`}
              >
                Ledger
              </a>
            );
          },
        }),
      );
    });
    // oxlint-disable-next-line react/exhaustive-deps -- columnsKey is the deep-compare stand-in for `columns`; expenseHref is read through a ref
  }, [helper, columnsKey, nullLabel]);

  const sorting = useMemo<SortingState>(
    () => [{ id: SORT_COLUMNS[sort.field], desc: sort.direction === "desc" }],
    [sort],
  );

  const onSortingChange = useCallback<OnChangeFn<SortingState>>(
    (updater) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      const first = next[0];
      if (!first) return;
      const field = sortFieldForColumn(first.id);
      if (!field) return;
      setSort({ field, direction: first.desc ? "desc" : "asc" });
    },
    [sorting],
  );

  const { columns: normalizedColumns, defaultLayout } = useTableColumnLayout({
    columns: tableColumns,
  });
  const table = useCubbyTable({
    data: rows,
    columns: normalizedColumns,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
    },
    meta: { defaultLayout },
    getRowId: (row) => row.id,
    manualSorting: true,
    manualFiltering: true,
    manualPagination: true,
    // A cleared sort would leave the server input undefined; toggling between
    // asc and desc is the whole interaction here.
    enableSortingRemoval: false,
    state: { sorting },
    onSortingChange,
  });

  const infiniteScroll = useMemo<InfiniteScrollControls>(
    () => ({
      fetchNextPage: () => {
        if (query.isFetchingNextPage || query.isFetchNextPageError) return;
        void query.fetchNextPage({ cancelRefetch: false });
      },
      // Placeholder rows belong to the previous scope — never page into the new
      // query off their metadata.
      hasNextPage:
        !query.isPlaceholderData &&
        !query.isFetchNextPageError &&
        query.hasNextPage,
      isFetchingNextPage: query.isFetchingNextPage,
      isFetchNextPageError: query.isFetchNextPageError,
      retryNextPage: () => {
        void query.fetchNextPage({ cancelRefetch: false });
      },
      isTransitioning: query.isPlaceholderData,
    }),
    // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members and scalar keys govern this hook.
    [
      query.fetchNextPage,
      query.hasNextPage,
      query.isFetchingNextPage,
      query.isFetchNextPageError,
      query.isPlaceholderData,
    ],
  );

  const toolbar = (
    <>
      {/* min-w floor, because these sections also sit in the narrow aside rail
          where a flex-1 input otherwise collapses to a few characters. */}
      <div className="relative min-w-32 flex-1">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search…"
          aria-label="Search relationship summary"
          className="h-7 pl-6"
        />
      </div>
      {summary && (
        <span className="min-w-0 text-right font-mono text-2xs wrap-anywhere text-muted-foreground tabular-nums">
          {countLabel(summary.count, "group", { formatted: true })}
          {" · "}
          {columns.includes("items") ? (
            <>
              {formatCurrency(summary.totals.itemSpend)} items +{" "}
              {formatCurrency(summary.totals.sharedChargeSpend)} shared ={" "}
              {formatCurrency(summary.totals.netSpend)} total
              {summary.totals.incomplete ? " · incomplete coverage" : ""}
            </>
          ) : (
            <>{formatCurrency(summary.totals.netSpend)} net</>
          )}
          {summary.totals.unpricedExpenseCount > 0 &&
            ` · ${formatCount(summary.totals.unpricedExpenseCount)} unpriced`}
        </span>
      )}
    </>
  );

  return (
    <Stack gap="sm">
      <RTable
        table={table}
        entity="project"
        ariaLabel={`${relationKey} summary`}
        embedded
        isLoading={query.isPending}
        error={query.error}
        infiniteScroll={infiniteScroll}
        additionalToolbarContent={toolbar}
        // The search is ours, not a column filter, so RTable can't tell an
        // empty relationship from a search that matched nothing.
        emptyState={search ? "No groups match this search." : emptyCopy}
      />
    </Stack>
  );
};
