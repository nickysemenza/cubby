import type {
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
import { cn } from "cn";
import {
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  useState,
} from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { FilterChipGroup } from "~/ui/domain/chip-cluster";
import { Picker } from "~/ui/forms/picker";
import { ClearIcon } from "~/ui/icons/clear.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { sortableColumn } from "~/ui/primitives/sortable-head";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogPhoto } from "./catalog-photo";
import {
  type CatalogDisplayEntry,
  type CatalogFilterState,
  type CatalogSortKey,
  type CatalogSortState,
  type CatalogTablesProps,
  collectSpecFilterColumns,
  countActiveFilters,
  filterAndSortCatalogTable,
  normalizeSpecCell,
  resolveCatalogColumns,
  shouldHideCatalogTableHeading,
  specSortKey,
  toggleCatalogFilter,
  toggleCatalogSort,
} from "./catalog-table-model";

const DEFAULT_PHOTO_SIZE_STORAGE_KEY = "cubby:catalog-photo-size";
const photoSizeSchema = z.enum(["small", "large"]);
const EMPTY_FILTER_SET: ReadonlySet<string> = new Set();

const PHOTO_SIZE_OPTIONS = [
  { value: "small", label: "Small photos" },
  { value: "large", label: "Large photos" },
] as const;

const PINNED_NAME_HEAD_CLASS =
  "sticky left-0 z-20 min-w-[144px] max-w-[180px] border-r border-hairline-soft bg-card max-md:shadow-[var(--shadow-pin-start)] sm:min-w-[200px] sm:max-w-[280px]";

const PINNED_NAME_CELL_BASE_CLASS =
  "sticky left-0 z-10 min-w-[144px] max-w-[180px] border-r border-hairline-soft whitespace-normal max-md:shadow-[var(--shadow-pin-start)] group-hover/row:bg-row-hover sm:min-w-[200px] sm:max-w-[280px]";

const GROUP_MEMBER_SURFACE_CLASS =
  "bg-[color-mix(in_oklab,var(--well)_35%,var(--card))]";

const GROUP_RAIL_CELL_CLASS =
  "pl-3 shadow-[inset_3px_0_0_0_var(--hairline-strong)]";

function UnknownCell() {
  return <span className="sr-only">not known</span>;
}

function rowCountText(matching: number, total: number, filtered: boolean) {
  const noun = total === 1 ? "item" : "items";
  if (filtered) {
    return `${formatCount(matching)} of ${formatCount(total)} ${noun}`;
  }
  return `${formatCount(total)} ${noun}`;
}

function GroupHeadingBand({
  entry,
}: {
  readonly entry: Extract<CatalogDisplayEntry, { kind: "group" }>;
}) {
  return (
    <div
      data-catalog-group={entry.id}
      className="sticky left-0 inline-flex max-w-full items-center gap-2"
    >
      <span className="text-xs font-semibold text-foreground-strong">
        {entry.title}
      </span>
      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
        {formatCount(entry.rowCount)}
      </span>
    </div>
  );
}

function CatalogTableBlock({
  table,
  photoSize,
  headingAs,
  hideHeading,
  selectedRowId,
  onOpen,
}: {
  readonly table: CatalogTableSectionOut;
  readonly photoSize: "small" | "large";
  readonly headingAs: "h2" | "h3" | "h4";
  readonly hideHeading: boolean;
  readonly selectedRowId?: string | null;
  readonly onOpen?: (row: CatalogRowOut) => void;
}) {
  const [filters, setFilters] = useState<CatalogFilterState>({});
  const [sort, setSort] = useState<CatalogSortState | null>(null);

  const { showSizeColumn, specColumns } = resolveCatalogColumns(table);
  const filterColumns = collectSpecFilterColumns(table, specColumns);
  const activeFilterCount = countActiveFilters(filters);
  const processed = filterAndSortCatalogTable(table, filters, sort);

  const handleSort = (column: CatalogSortKey) => {
    setSort((current) => toggleCatalogSort(current, column));
  };

  const handleClearFilters = () => {
    setFilters({});
  };

  const cellPadding = photoSize === "large" ? "py-1.5" : "py-1";
  const interactive = onOpen != null;
  const totalColumnCount = 4 + (showSizeColumn ? 1 : 0) + specColumns.length;

  const rowCellClick = (row: CatalogRowOut) =>
    interactive
      ? (event: MouseEvent<HTMLTableCellElement>) => {
          if (
            event.target instanceof Element &&
            event.target.closest("a, button")
          ) {
            return;
          }
          onOpen(row);
        }
      : undefined;

  const rowNameKeyDown =
    (row: CatalogRowOut) => (event: KeyboardEvent<HTMLTableCellElement>) => {
      if (!interactive || event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onOpen(row);
      }
    };

  const groupSpanProps = (): ComponentProps<"td"> => ({
    colSpan: totalColumnCount,
    className: cn(
      "h-auto bg-well px-2 py-1.5 whitespace-normal",
      GROUP_RAIL_CELL_CLASS,
    ),
  });

  const nameSort = sortableColumn({
    column: "name",
    label: "Name",
    sort,
    onSort: handleSort,
  });
  const brandSort = sortableColumn({
    column: "brand",
    label: "Brand",
    sort,
    onSort: handleSort,
  });
  const sizeSort = sortableColumn({
    column: "size",
    label: "Size",
    sort,
    onSort: handleSort,
  });
  const priceSort = sortableColumn({
    column: "lastPrice",
    label: "Last price",
    align: "end",
    sort,
    onSort: handleSort,
  });

  const columns: StaticTableColumn<CatalogDisplayEntry>[] = [
    {
      id: "photo",
      header: <span className="sr-only">Photo</span>,
      headClassName: "w-1 pr-2",
      cellProps: (entry) =>
        entry.kind === "group"
          ? groupSpanProps()
          : {
              className: cn(
                "w-1 pr-2",
                cellPadding,
                entry.inGroup && GROUP_RAIL_CELL_CLASS,
              ),
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) => {
        if (entry.kind === "group") {
          return <GroupHeadingBand entry={entry} />;
        }
        return (
          <CatalogPhoto
            src={entry.row.photoUrl}
            alt={entry.row.name}
            size={photoSize}
            subtitle={entry.row.brand}
          />
        );
      },
    },
    {
      id: "name",
      header: nameSort.header,
      headProps: nameSort.headProps,
      headClassName: PINNED_NAME_HEAD_CLASS,
      cellProps: (entry) => {
        if (entry.kind === "group") return null;
        const selected = selectedRowId === entry.row.id;
        return {
          "data-catalog-row-name": entry.row.id,
          "data-catalog-group-member": entry.inGroup ? "true" : undefined,
          "data-catalog-group-end": entry.isLastInGroup ? "true" : undefined,
          tabIndex: interactive ? 0 : undefined,
          onClick: rowCellClick(entry.row),
          onKeyDown: interactive ? rowNameKeyDown(entry.row) : undefined,
          className: cn(
            PINNED_NAME_CELL_BASE_CLASS,
            entry.inGroup ? GROUP_MEMBER_SURFACE_CLASS : "bg-card",
            cellPadding,
            selected &&
              "bg-[var(--row-selected)] group-hover/row:bg-[var(--row-selected)]",
            interactive &&
              "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          ),
        } as ComponentProps<"td">;
      },
      cell: (entry) => {
        if (entry.kind === "group") return null;
        return (
          <span className="block min-w-0" title={entry.row.name}>
            <EntityRefLink
              entity="product"
              id={entry.row.id}
              name={entry.row.name}
              bare
              className="whitespace-normal [&>span]:line-clamp-2 [&>span]:whitespace-normal"
            />
          </span>
        );
      },
    },
    {
      id: "brand",
      header: brandSort.header,
      headProps: brandSort.headProps,
      cellProps: (entry) =>
        entry.kind === "group"
          ? null
          : {
              className: cn("text-foreground-secondary", cellPadding),
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) =>
        entry.kind === "row" && entry.row.brand?.trim() ? (
          entry.row.brand
        ) : (
          <UnknownCell />
        ),
    },
    ...(showSizeColumn
      ? [
          {
            id: "size",
            header: sizeSort.header,
            headProps: sizeSort.headProps,
            cellProps: (entry: CatalogDisplayEntry) =>
              entry.kind === "group"
                ? null
                : {
                    className: cn("text-foreground-secondary", cellPadding),
                    onClick: rowCellClick(entry.row),
                  },
            cell: (entry: CatalogDisplayEntry) =>
              entry.kind === "row" && entry.row.size?.trim() ? (
                entry.row.size
              ) : (
                <UnknownCell />
              ),
          } satisfies StaticTableColumn<CatalogDisplayEntry>,
        ]
      : []),
    ...specColumns.map<StaticTableColumn<CatalogDisplayEntry>>((column) => {
      const colSort = sortableColumn({
        column: specSortKey(column.key),
        label: column.label,
        align: column.align,
        sort,
        onSort: handleSort,
      });
      return {
        id: `spec:${column.key}`,
        header: colSort.header,
        headProps: colSort.headProps,
        align: column.align === "end" ? "right" : "left",
        cellProps: (entry) =>
          entry.kind === "group"
            ? null
            : {
                className: cellPadding,
                onClick: rowCellClick(entry.row),
              },
        cell: (entry) => {
          if (entry.kind === "group") return null;
          const { text } = normalizeSpecCell(entry.row.specs[column.key]);
          return text ?? <UnknownCell />;
        },
      };
    }),
    {
      id: "lastPrice",
      header: priceSort.header,
      headProps: priceSort.headProps,
      align: "right",
      cellProps: (entry) =>
        entry.kind === "group"
          ? null
          : {
              className: cellPadding,
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) => {
        if (entry.kind === "group") return null;
        return entry.row.lastPrice != null ? (
          <CurrencyValue value={entry.row.lastPrice} tone={false} />
        ) : (
          <UnknownCell />
        );
      },
    },
  ];

  const sectionHeadingProps = hideHeading
    ? {}
    : {
        title: table.title,
        headingAs,
        count: rowCountText(
          processed.matchingRowCount,
          processed.totalRowCount,
          activeFilterCount > 0,
        ),
      };

  return (
    <Section
      data-catalog-table={table.id}
      {...sectionHeadingProps}
      className="max-w-full min-w-0"
    >
      {filterColumns.length > 0 ? (
        <Stack gap="xs" className="max-w-full min-w-0">
          <Row align="start" wrap gap="md" className="max-w-full min-w-0">
            {filterColumns.map((column) => (
              <FilterChipGroup
                key={column.key}
                label={column.label}
                options={column.options}
                selected={filters[column.key] ?? EMPTY_FILTER_SET}
                onToggle={(value) =>
                  setFilters((current) =>
                    toggleCatalogFilter(current, column.key, value),
                  )
                }
              />
            ))}
          </Row>
          {activeFilterCount > 0 ? (
            <Row align="center" wrap gap="sm" className="min-w-0">
              <span
                data-slot="catalog-match-count"
                className="font-mono text-xs text-muted-foreground tabular-nums"
              >
                {formatCount(processed.matchingRowCount)} of{" "}
                {formatCount(processed.totalRowCount)} matching
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleClearFilters}
              >
                <ClearIcon aria-hidden className="size-3.5" />
                Clear filters
              </Button>
            </Row>
          ) : null}
        </Stack>
      ) : null}

      <Panel tone="default" flush className="max-w-full min-w-0">
        {processed.totalRowCount === 0 ? (
          <EmptyState size="inline" className="m-3">
            No products in this table.
          </EmptyState>
        ) : processed.matchingRowCount === 0 ? (
          <EmptyState
            size="inline"
            className="m-3"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleClearFilters}
              >
                Clear filters
              </Button>
            }
          >
            No products match the active filters.
          </EmptyState>
        ) : (
          <StaticTable
            aria-label={hideHeading ? "Catalog" : table.title}
            rows={processed.entries}
            columns={columns}
            rowKey={(entry) =>
              entry.kind === "group"
                ? `group:${entry.id}`
                : `row:${entry.row.id}`
            }
            containerClassName="max-w-full overflow-x-auto"
            rowClassName={(entry) => {
              if (entry.kind === "group") {
                return "border-t border-t-hairline-strong/80 border-b border-b-hairline-soft bg-well hover:bg-well";
              }
              const selected = selectedRowId === entry.row.id;
              return cn(
                "hover:bg-row-hover",
                interactive && "cursor-pointer",
                entry.inGroup && !selected && GROUP_MEMBER_SURFACE_CLASS,
                entry.groupEndsBeforeUngrouped &&
                  "border-b-2 border-b-hairline-strong",
                selected &&
                  "bg-[var(--row-selected)] hover:bg-[var(--row-selected)]",
              );
            }}
          />
        )}
      </Panel>
    </Section>
  );
}

/**
 * Stack of catalog tables with filter chips, column sorting, group bands,
 * and a persisted small/large photo toggle.
 */
export function CatalogTables({
  tables,
  onOpen,
  selectedRowId,
  headingAs = "h2",
  photoSizeStorageKey = DEFAULT_PHOTO_SIZE_STORAGE_KEY,
  className,
}: CatalogTablesProps) {
  const [photoSize, setPhotoSize] = useLocalStorage(
    photoSizeStorageKey,
    photoSizeSchema,
    "small",
  );

  return (
    <Stack
      gap="lg"
      data-slot="catalog-tables"
      data-photo-size={photoSize}
      className={cn("max-w-full min-w-0", className)}
    >
      <Row align="center" justify="end" wrap gap="sm" className="min-w-0">
        <Picker
          mode="segmented"
          label="Photo size"
          value={photoSize}
          onValueChange={(value) => {
            if (value === "small" || value === "large") {
              setPhotoSize(value);
            }
          }}
          options={PHOTO_SIZE_OPTIONS}
        />
      </Row>

      {tables.length === 0 ? (
        <EmptyState size="inline">No catalog tables to display.</EmptyState>
      ) : (
        tables.map((table) => (
          <CatalogTableBlock
            key={table.id}
            table={table}
            photoSize={photoSize}
            headingAs={headingAs}
            hideHeading={shouldHideCatalogTableHeading(tables, table)}
            selectedRowId={selectedRowId}
            onOpen={onOpen}
          />
        ))
      )}
    </Stack>
  );
}
