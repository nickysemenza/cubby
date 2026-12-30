import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { RowData, SortingState } from "@tanstack/react-table";
import { type ReactNode, useMemo } from "react";

import {
  HouseholdTag,
  MemberCell,
  type MemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import RTable from "~/entity/table/table";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  type CubbyColumnCollection,
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { type Fact, Facts } from "~/ui/domain/facts";

/** A record's owners: one Member, several, or none for the household. */
type Owners = LedgerPartyShortcode | readonly LedgerPartyShortcode[] | null;

const ownerList = (
  owners: Owners | undefined,
): readonly LedgerPartyShortcode[] =>
  owners == null ? [] : typeof owners === "string" ? [owners] : owners;

/** Rows the member switch shows; a row nobody owns always does. */
export const inScope = (scope: MemberScope, owners: Owners | undefined) => {
  const list = ownerList(owners);
  return list.length === 0 || list.some(scope.includes);
};

/** Puts Whose beside the first column while more than one member's rows show. */
function withWhose<T extends RowData>(
  columns: CubbyColumnCollection<T>,
  scope: MemberScope,
  ownersOf: (row: T) => Owners | undefined,
): CubbyColumnCollection<T> {
  if (!scope.isBoth) return columns;
  const helper = createCubbyColumnHelper<T>();
  const nameOf = (id: LedgerPartyShortcode) =>
    scope.members.find(({ shortcode }) => shortcode === id)?.name ?? "";
  return createCubbyColumnCollection<T>((add) => {
    const addWhose = () =>
      add(
        helper.accessor(
          (row) => ownerList(ownersOf(row)).map(nameOf).join(" "),
          {
            id: "whose",
            header: "Whose",
            size: 130,
            meta: attachCubbyColumnMeta<T>({ valueKind: "person" }),
            cell: ({ row }) => {
              const owners = ownerList(ownersOf(row.original));
              return owners.length === 0 ? (
                <HouseholdTag />
              ) : (
                <span className="inline-flex min-w-0 items-center gap-2">
                  {owners.map((id) => (
                    <MemberCell
                      key={id}
                      ledgerPartyId={id}
                      members={scope.members}
                    />
                  ))}
                </span>
              );
            },
          },
        ),
      );
    let first = true;
    columns.visit((definition) => {
      add(definition);
      if (first) addWhose();
      first = false;
    });
  });
}

/**
 * On Mine there is no Whose column, so a shared row carries the tag itself.
 * Use it in a fixed-value column: those fit their content on a phone, where the
 * identity column is capped and would cut the tag off.
 */
export function OwnedValue({
  scope,
  owners,
  children,
}: {
  scope: MemberScope;
  owners: Owners | undefined;
  children: ReactNode;
}) {
  if (scope.isBoth || ownerList(owners).length > 0) return children;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      {children}
      <span className="font-sans">
        <HouseholdTag />
      </span>
    </span>
  );
}

type PagedTableProps<T extends RowData> = {
  /** Every row; the member switch narrows them here. */
  rows: readonly T[];
  columns: CubbyColumnCollection<T>;
  scope: MemberScope;
  /** Stable across renders, like `columns`. */
  ownersOf: (row: T) => Owners | undefined;
  getRowId: (row: T, index: number) => string;
  initialSorting: SortingState;
  /** Names the hidden `_search` column in `columns`. */
  searchPlaceholder?: string;
  ariaLabel: string;
  emptyState: string;
  withoutImages: string;
};

/** Two of these lists and their summaries fit on one tall screen. */
const ROWS_PER_PAGE = 10;
const HIDDEN_SEARCH = { _search: false };

function PagedTableBody<T extends RowData>({
  rows,
  columns,
  scope,
  ownersOf,
  getRowId,
  initialSorting,
  searchPlaceholder,
  ariaLabel,
  emptyState,
  withoutImages,
}: PagedTableProps<T>) {
  const shownRows = useMemo(
    () => rows.filter((row) => inScope(scope, ownersOf(row))),
    [rows, scope, ownersOf],
  );
  const shownColumns = useMemo(
    () => withWhose(columns, scope, ownersOf),
    [columns, scope, ownersOf],
  );
  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns: shownColumns,
    initialColumnVisibility: searchPlaceholder ? HIDDEN_SEARCH : undefined,
  });
  const table = useCubbyTable({
    data: shownRows,
    columns: tableColumns,
    getRowId,
    meta: {
      defaultLayout,
      completeLocalData: true,
      // Member names arrive after the rows do.
      rowContentVersion: scope.members,
      primarySearch: searchPlaceholder
        ? { key: "_search", placeholder: searchPlaceholder }
        : undefined,
    },
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
      pagination: { pageIndex: 0, pageSize: ROWS_PER_PAGE },
      sorting: initialSorting,
    },
  });
  return (
    <RTable
      table={table}
      embedded
      ariaLabel={ariaLabel}
      emptyState={emptyState}
      withoutImages={withoutImages}
    />
  );
}

/** One page of a bounded snapshot list, filtered by the member switch. */
export function PagedTable<T extends RowData>(props: PagedTableProps<T>) {
  // Column order is read once, so the Whose column needs a fresh table.
  return (
    <PagedTableBody key={props.scope.isBoth ? "both" : "one"} {...props} />
  );
}

/** Totals the snapshot keeps for the household only, so they never read as one member's. */
export function HouseholdFacts({ facts }: { facts: readonly Fact[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <HouseholdTag />
      <Facts layout="inline" facts={facts} />
    </div>
  );
}
