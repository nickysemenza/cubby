import { cn } from "cn";
import { type ComponentProps, type KeyboardEvent, useState } from "react";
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
  type CatalogFilterState,
  type CatalogPhotoSize,
  type CatalogRow,
  type CatalogSortKey,
  type CatalogSortState,
  type CatalogTableSection,
  type CatalogTablesProps,
  collectSpecFilterColumns,
  countActiveFilters,
  filterAndSortCatalogTable,
  normalizeSpecCell,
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

const PINNED_NAME_CELL_CLASS =
  "sticky left-0 z-10 min-w-[144px] max-w-[180px] border-r border-hairline-soft bg-card whitespace-normal max-md:shadow-[var(--shadow-pin-start)] group-hover/row:bg-row-hover sm:min-w-[200px] sm:max-w-[280px]";

type DisplayEntry =
  | {
      readonly kind: "group";
      readonly id: string;
      readonly label: string;
      readonly subtitle: string | null;
      readonly sharedPhoto: boolean;
      readonly photoUrl: string | null;
      readonly photoAlt: string;
      readonly rowCount: number;
    }
  | {
      readonly kind: "row";
      readonly row: CatalogRow;
      readonly omitRowPhoto: boolean;
    };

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
  photoSize,
}: {
  readonly entry: Extract<DisplayEntry, { kind: "group" }>;
  readonly photoSize: CatalogPhotoSize;
}) {
  return (
    <div
      data-catalog-group={entry.id}
      className="sticky left-0 inline-flex max-w-full items-center gap-2.5"
    >
      {entry.sharedPhoto ? (
        <CatalogPhoto
          src={entry.photoUrl}
          alt={entry.photoAlt}
          size={photoSize}
          variant="group"
          subtitle={entry.subtitle}
        />
      ) : null}
      <div className="min-w-0">
        <span className="text-xs font-semibold text-foreground-strong">
          {entry.label}
        </span>
        {entry.subtitle ? (
          <span className="ml-2 text-xs text-muted-foreground">
            {entry.subtitle}
          </span>
        ) : null}
        <span className="ml-2 font-mono text-2xs text-muted-foreground tabular-nums">
          {formatCount(entry.rowCount)}
        </span>
      </div>
    </div>
  );
}

function CatalogTableBlock({
  table,
  photoSize,
  headingAs,
  selectedRowId,
  onOpen,
}: {
  readonly table: CatalogTableSection;
  readonly photoSize: CatalogPhotoSize;
  readonly headingAs: "h2" | "h3" | "h4";
  readonly selectedRowId?: string | null;
  readonly onOpen?: (row: CatalogRow) => void;
}) {
  const [filters, setFilters] = useState<CatalogFilterState>({});
  const [sort, setSort] = useState<CatalogSortState | null>(null);

  const filterColumns = collectSpecFilterColumns(table);
  const activeFilterCount = countActiveFilters(filters);
  const processed = filterAndSortCatalogTable(table, filters, sort);

  const handleSort = (column: CatalogSortKey) => {
    setSort((current) => toggleCatalogSort(current, column));
  };

  const handleClearFilters = () => {
    setFilters({});
  };

  const entries: DisplayEntry[] = processed.grouped
    ? processed.groups.flatMap<DisplayEntry>((group) => [
        {
          kind: "group",
          id: group.id,
          label: group.label,
          subtitle: group.subtitle,
          sharedPhoto: group.sharedPhoto,
          photoUrl: group.photoUrl,
          photoAlt: group.photoAlt,
          rowCount: group.rows.length,
        },
        ...group.rows.map<DisplayEntry>((row) => ({
          kind: "row",
          row,
          omitRowPhoto: group.sharedPhoto,
        })),
      ])
    : processed.rows.map<DisplayEntry>((row) => ({
        kind: "row",
        row,
        omitRowPhoto: false,
      }));

  const cellPadding = photoSize === "large" ? "py-1.5" : "py-1";
  const interactive = onOpen != null;
  const totalColumnCount =
    (processed.showRowPhotoColumn ? 1 : 0) + 4 + table.specColumns.length;

  const rowCellClick = (row: CatalogRow) =>
    interactive ? () => onOpen(row) : undefined;

  const rowNameKeyDown =
    (row: CatalogRow) => (event: KeyboardEvent<HTMLTableCellElement>) => {
      if (!interactive || event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onOpen(row);
      }
    };

  const groupSpanProps = (): ComponentProps<"td"> => ({
    colSpan: totalColumnCount,
    className: "h-auto bg-well px-2 py-1.5 whitespace-normal",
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

  const columns: StaticTableColumn<DisplayEntry>[] = [
    ...(processed.showRowPhotoColumn
      ? [
          {
            id: "photo",
            header: <span className="sr-only">Photo</span>,
            headClassName: "w-1 pr-2",
            cellProps: (entry: DisplayEntry) =>
              entry.kind === "group"
                ? groupSpanProps()
                : {
                    className: cn("w-1 pr-2", cellPadding),
                    onClick: rowCellClick(entry.row),
                  },
            cell: (entry: DisplayEntry) => {
              if (entry.kind === "group") {
                return <GroupHeadingBand entry={entry} photoSize={photoSize} />;
              }
              if (entry.omitRowPhoto) return null;
              return (
                <CatalogPhoto
                  src={entry.row.photoUrl}
                  alt={entry.row.photoAlt ?? entry.row.name}
                  size={photoSize}
                  subtitle={entry.row.brand}
                />
              );
            },
          } satisfies StaticTableColumn<DisplayEntry>,
        ]
      : []),
    {
      id: "name",
      header: nameSort.header,
      headProps: nameSort.headProps,
      headClassName: PINNED_NAME_HEAD_CLASS,
      cellProps: (entry) => {
        if (entry.kind === "group") {
          return processed.showRowPhotoColumn ? null : groupSpanProps();
        }
        const selected = selectedRowId === entry.row.id;
        return {
          "data-catalog-row-name": entry.row.id,
          tabIndex: interactive ? 0 : undefined,
          onClick: rowCellClick(entry.row),
          onKeyDown: interactive ? rowNameKeyDown(entry.row) : undefined,
          className: cn(
            PINNED_NAME_CELL_CLASS,
            cellPadding,
            selected &&
              "bg-[var(--row-selected)] group-hover/row:bg-[var(--row-selected)]",
            interactive &&
              "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          ),
        } as ComponentProps<"td">;
      },
      cell: (entry) => {
        if (entry.kind === "group") {
          return <GroupHeadingBand entry={entry} photoSize={photoSize} />;
        }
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
    {
      id: "size",
      header: sizeSort.header,
      headProps: sizeSort.headProps,
      cellProps: (entry) =>
        entry.kind === "group"
          ? null
          : {
              className: cn("text-foreground-secondary", cellPadding),
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) =>
        entry.kind === "row" && entry.row.size?.trim() ? (
          entry.row.size
        ) : (
          <UnknownCell />
        ),
    },
    ...table.specColumns.map<StaticTableColumn<DisplayEntry>>((column) => {
      const specSort = sortableColumn({
        column: specSortKey(column.key),
        label: column.label,
        align: column.align,
        sort,
        onSort: handleSort,
      });
      return {
        id: `spec:${column.key}`,
        header: specSort.header,
        headProps: specSort.headProps,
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
          const { text } = normalizeSpecCell(entry.row.specs?.[column.key]);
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

  return (
    <Section
      data-catalog-table={table.id}
      title={table.title}
      headingAs={headingAs}
      count={rowCountText(
        processed.matchingRowCount,
        processed.totalRowCount,
        activeFilterCount > 0,
      )}
      caption={table.subtitle ?? undefined}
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
            aria-label={table.title}
            rows={entries}
            columns={columns}
            rowKey={(entry) =>
              entry.kind === "group"
                ? `group:${entry.id}`
                : `row:${entry.row.id}`
            }
            containerClassName="max-w-full overflow-x-auto"
            rowClassName={(entry) => {
              if (entry.kind === "group") {
                return "border-y border-hairline-soft bg-well hover:bg-well";
              }
              const selected = selectedRowId === entry.row.id;
              return cn(
                "hover:bg-row-hover",
                interactive && "cursor-pointer",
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
 * Stack of McMaster-Carr-style product catalog tables with spec filter chips,
 * column sorting, optional sub-heading grouping with shared photos, and a
 * persisted small/large photo toggle.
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
            selectedRowId={selectedRowId}
            onOpen={onOpen}
          />
        ))
      )}
    </Stack>
  );
}
