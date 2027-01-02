import type {
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import {
  type ComponentProps,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction,
  useMemo,
  useState,
} from "react";
import { z } from "zod";

import { ColorLink } from "~/domains/color/ui/color-link";
import { ColorLabel, ColorSwatch } from "~/domains/color/ui/color-swatch";
import {
  ComparisonFact,
  ComparisonGroupBand,
  ComparisonStock,
  onHandText,
  LastPaidCell,
  UnitPriceCell,
} from "~/domains/product/ui/product-comparison-cells";
import { ProductPurchasedCell } from "~/domains/product/ui/product-purchased";
import { SizeLabel } from "~/domains/product/ui/size-label";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { FilterChipGroup } from "~/ui/domain/chip-cluster";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { Picker } from "~/ui/forms/picker";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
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
  COLOR_FILTER_KEY,
  SIZE_FILTER_KEY,
  allotCatalogRows,
  canGroupByColor,
  countActiveFilters,
  filterAndSortCatalogTable,
  firstCatalogRows,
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

const ACTIVE_TOGGLE_CLASS =
  "border-link/40 bg-link-surface font-medium text-link hover:border-link/60 hover:bg-link-surface hover:text-link";

function UnknownCell() {
  return <span className="sr-only">not known</span>;
}

function rowCountText(matching: number, total: number, filtered: boolean) {
  const totalLabel = countLabel(total, "item", { formatted: true });
  if (filtered) {
    return `${formatCount(matching)} of ${totalLabel}`;
  }
  return totalLabel;
}

/** A catalog entry at phone width: what it is, whose, how many, last paid or unit price. */
function catalogPhoneRow(
  entry: CatalogDisplayEntry,
  {
    showColorColumn,
    showFinishColumn,
  }: Pick<CatalogTableSectionOut, "showColorColumn" | "showFinishColumn">,
): PhoneRow {
  if (entry.kind === "group")
    return {
      kind: "group",
      id: `group:${entry.id}`,
      label: entry.title,
      count: entry.rowCount,
    };
  const { row } = entry;
  const detail = [
    { id: "brand", node: row.brand?.trim() },
    {
      id: "color",
      node: showColorColumn && row.color && (
        <ColorLabel color={row.color} size="sm" />
      ),
    },
    { id: "finish", node: showFinishColumn && row.finish },
    {
      id: "size",
      node: row.size?.trim() ? (
        <SizeLabel value={row.size.trim()} size="sm" />
      ) : null,
    },
    {
      id: "onHand",
      node: onHandText(row) === null ? null : `${onHandText(row)} on hand`,
    },
  ].filter(({ node }) => Boolean(node));
  return {
    kind: "row",
    id: `row:${row.id}`,
    media: (
      <CatalogPhoto
        src={row.photoUrl}
        alt={row.name}
        size="small"
        subtitle={row.brand}
      />
    ),
    title: <EntityRefLink entity="product" id={row.id} name={row.name} bare />,
    detail,
    trailing:
      row.lastPrice !== null ? (
        <LastPaidCell price={row.lastPrice} position={row.lastPricePosition} />
      ) : row.unitPrice ? (
        <UnitPriceCell
          label={row.unitPrice.label}
          position={row.unitPricePosition}
        />
      ) : undefined,
  };
}

const SIZE_FILTER_PREVIEW_LIMIT = 12;

function buildCatalogOptionalColumns(params: {
  table: CatalogTableSectionOut;
  sort: CatalogSortState | null;
  onSort: (column: CatalogSortKey) => void;
  cellPadding: string;
  rowCellClick: (
    row: CatalogRowOut,
  ) => ((event: MouseEvent<HTMLTableCellElement>) => void) | undefined;
  plainRowCellProps: (
    className?: string,
  ) => (entry: CatalogDisplayEntry) => ComponentProps<"td"> | null;
}): StaticTableColumn<CatalogDisplayEntry>[] {
  const { table, sort, onSort, cellPadding, rowCellClick, plainRowCellProps } =
    params;
  const cols: StaticTableColumn<CatalogDisplayEntry>[] = [];
  if (table.showColorColumn) {
    const colorSort = sortableColumn({
      column: "color",
      label: "Color",
      sort,
      onSort,
    });
    cols.push({
      id: "color",
      header: colorSort.header,
      headProps: colorSort.headProps,
      cellProps: (entry) =>
        entry.kind === "group"
          ? null
          : { className: cellPadding, onClick: rowCellClick(entry.row) },
      cell: (entry) =>
        entry.kind === "row" && entry.row.color ? (
          <ColorLink color={entry.row.color} />
        ) : (
          <UnknownCell />
        ),
    });
  }
  if (table.showFinishColumn) {
    const finishSort = sortableColumn({
      column: "finish",
      label: "Finish",
      sort,
      onSort,
    });
    cols.push({
      id: "finish",
      header: finishSort.header,
      headProps: finishSort.headProps,
      cellProps: (entry) =>
        entry.kind === "group"
          ? null
          : {
              className: cn("text-foreground-secondary", cellPadding),
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) =>
        entry.kind === "row" && entry.row.finish ? (
          entry.row.finish
        ) : (
          <UnknownCell />
        ),
    });
  }
  if (table.showSizeColumn) {
    const sizeSort = sortableColumn({
      column: "size",
      label: "Size",
      sort,
      onSort,
    });
    cols.push({
      id: "size",
      header: sizeSort.header,
      headProps: sizeSort.headProps,
      cellProps: plainRowCellProps("text-foreground-secondary"),
      cell: (entry) =>
        entry.kind === "row" && entry.row.size?.trim() ? (
          <SizeLabel value={entry.row.size.trim()} />
        ) : (
          <UnknownCell />
        ),
    });
  }
  return cols;
}

function buildCatalogSpecColumns(params: {
  specColumns: CatalogTableSectionOut["specColumns"];
  sort: CatalogSortState | null;
  onSort: (column: CatalogSortKey) => void;
  plainRowCellProps: (
    className?: string,
  ) => (entry: CatalogDisplayEntry) => ComponentProps<"td"> | null;
}): StaticTableColumn<CatalogDisplayEntry>[] {
  const { specColumns, sort, onSort, plainRowCellProps } = params;
  return specColumns.map<StaticTableColumn<CatalogDisplayEntry>>((column) => {
    const colSort = sortableColumn({
      column: specSortKey(column.key),
      label: column.label,
      align: column.align,
      sort,
      onSort,
    });
    return {
      id: `spec:${column.key}`,
      header: colSort.header,
      headProps: colSort.headProps,
      align: column.align === "end" ? "right" : "left",
      cellProps: plainRowCellProps(),
      cell: (entry) => {
        if (entry.kind === "group") return null;
        const text = entry.row.specs[column.key]?.text?.trim() || null;
        return text ? (
          <ComparisonFact
            label={column.label}
            value={text}
            color={entry.row.color}
          />
        ) : (
          <UnknownCell />
        );
      },
    };
  });
}

function buildCatalogTableColumns(params: {
  table: CatalogTableSectionOut;
  photoSize: "small" | "large";
  selectedRowId?: string | null;
  onOpen?: (row: CatalogRowOut) => void;
  sort: CatalogSortState | null;
  onSort: (column: CatalogSortKey) => void;
  hasUnitPrice: boolean;
}): StaticTableColumn<CatalogDisplayEntry>[] {
  const {
    table,
    photoSize,
    selectedRowId,
    onOpen,
    sort,
    onSort,
    hasUnitPrice,
  } = params;
  const cellPadding = photoSize === "large" ? "py-1.5" : "py-1";

  const rowCellClick = (row: CatalogRowOut) =>
    onOpen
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

  const plainRowCellProps =
    (className?: string) => (entry: CatalogDisplayEntry) =>
      entry.kind === "group"
        ? null
        : {
            className: className ? cn(className, cellPadding) : cellPadding,
            onClick: rowCellClick(entry.row),
          };

  const nameSort = sortableColumn({
    column: "name",
    label: "Name",
    sort,
    onSort,
  });
  const brandSort = sortableColumn({
    column: "brand",
    label: "Brand",
    sort,
    onSort,
  });
  const priceSort = sortableColumn({
    column: "lastPrice",
    label: "Last paid",
    align: "end",
    sort,
    onSort,
  });

  const columns: StaticTableColumn<CatalogDisplayEntry>[] = [
    {
      id: "photo",
      header: <span className="sr-only">Photo</span>,
      headClassName: "w-1 pr-2",
      cellProps: (entry) =>
        entry.kind === "group"
          ? {
              colSpan: columns.length,
              className: cn(
                "h-auto bg-well px-2 py-1.5 whitespace-normal",
                GROUP_RAIL_CELL_CLASS,
              ),
            }
          : {
              className: cn(
                "w-1 pr-2",
                cellPadding,
                entry.inGroup && GROUP_RAIL_CELL_CLASS,
              ),
              onClick: rowCellClick(entry.row),
            },
      cell: (entry) =>
        entry.kind === "group" ? (
          <ComparisonGroupBand
            catalogGroupId={entry.id}
            title={entry.title}
            detail={formatCount(entry.rowCount)}
          />
        ) : (
          <CatalogPhoto
            src={entry.row.photoUrl}
            alt={entry.row.name}
            size={photoSize}
            subtitle={entry.row.brand}
          />
        ),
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
          onClick: rowCellClick(entry.row),
          className: cn(
            PINNED_NAME_CELL_BASE_CLASS,
            entry.inGroup ? GROUP_MEMBER_SURFACE_CLASS : "bg-card",
            cellPadding,
            selected &&
              "bg-[var(--row-selected)] group-hover/row:bg-[var(--row-selected)]",
          ),
        } as ComponentProps<"td">;
      },
      cell: (entry) =>
        entry.kind === "group" ? null : (
          <div className="flex min-w-0 items-center justify-between gap-1">
            <span className="block min-w-0" title={entry.row.name}>
              <EntityRefLink
                entity="product"
                id={entry.row.id}
                name={entry.row.name}
                bare
                className="whitespace-normal [&>span]:line-clamp-2 [&>span]:whitespace-normal"
              />
            </span>
            {onOpen ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Inspect ${entry.row.name}`}
                onClick={() => onOpen(entry.row)}
                className="shrink-0 opacity-0 transition-opacity duration-(--brand-motion-fast) ease-cozy group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
              >
                <ChevronRightIcon aria-hidden className="size-3.5" />
              </Button>
            ) : null}
          </div>
        ),
    },
    {
      id: "brand",
      header: brandSort.header,
      headProps: brandSort.headProps,
      cellProps: plainRowCellProps("text-foreground-secondary"),
      cell: (entry) =>
        entry.kind === "row" && entry.row.brand?.trim() ? (
          entry.row.brand
        ) : (
          <UnknownCell />
        ),
    },
    ...buildCatalogOptionalColumns({
      table,
      sort,
      onSort,
      cellPadding,
      rowCellClick,
      plainRowCellProps,
    }),
    ...buildCatalogSpecColumns({
      specColumns: table.specColumns,
      sort,
      onSort,
      plainRowCellProps,
    }),
    {
      id: "onHand",
      header: "On hand",
      numeric: true,
      cellProps: plainRowCellProps(),
      cell: (entry) =>
        entry.kind === "row" ? <ComparisonStock product={entry.row} /> : null,
    },
    {
      id: "purchased",
      header: "Purchased",
      align: "right",
      cellProps: plainRowCellProps(),
      cell: (entry) =>
        entry.kind === "row" ? (
          <ProductPurchasedCell purchased={entry.row.purchased} />
        ) : null,
    },
    {
      id: "lastPrice",
      header: priceSort.header,
      headProps: priceSort.headProps,
      align: "right",
      cellProps: plainRowCellProps(),
      cell: (entry) => {
        if (entry.kind === "group") return null;
        const { lastPrice, lastPriceDate, lastPricePosition } = entry.row;
        return (
          <LastPaidCell
            price={lastPrice}
            date={lastPriceDate}
            position={lastPricePosition}
          />
        );
      },
    },
  ];
  if (hasUnitPrice) {
    columns.push({
      id: "unitPrice",
      header: "Unit price",
      align: "right",
      cellProps: plainRowCellProps(),
      cell: (entry) => {
        if (entry.kind === "group") return null;
        const { unitPrice, unitPricePosition } = entry.row;
        return (
          <UnitPriceCell
            label={unitPrice?.label}
            position={unitPricePosition}
          />
        );
      },
    });
  }
  return columns;
}

function CatalogFilterToolbar({
  table,
  filters,
  setFilters,
  groupable,
  byColor,
  onToggleByColor,
  showAllSizes,
  onToggleShowAllSizes,
  activeFilterCount,
  hideHeading,
  matchingRowCount,
  totalRowCount,
  onClearFilters,
}: {
  readonly table: CatalogTableSectionOut;
  readonly filters: CatalogFilterState;
  readonly setFilters: Dispatch<SetStateAction<CatalogFilterState>>;
  readonly groupable: boolean;
  readonly byColor: boolean;
  readonly onToggleByColor: () => void;
  readonly showAllSizes: boolean;
  readonly onToggleShowAllSizes: () => void;
  readonly activeFilterCount: number;
  readonly hideHeading: boolean;
  readonly matchingRowCount: number;
  readonly totalRowCount: number;
  readonly onClearFilters: () => void;
}) {
  const { colorFilter, sizeFilter, filterColumns } = table;
  if (
    filterColumns.length === 0 &&
    colorFilter.length === 0 &&
    sizeFilter.length === 0 &&
    !groupable
  ) {
    return null;
  }

  const selectedSizes = filters[SIZE_FILTER_KEY] ?? EMPTY_FILTER_SET;
  const hasSizeOverflow = sizeFilter.length > SIZE_FILTER_PREVIEW_LIMIT;
  const visibleSizeOptions =
    !hasSizeOverflow || showAllSizes
      ? sizeFilter
      : sizeFilter.filter(
          (option, index) =>
            index < SIZE_FILTER_PREVIEW_LIMIT || selectedSizes.has(option),
        );
  const shades = new Map<string, string[]>(
    colorFilter.map(({ family, hex }) => [family, [hex]]),
  );

  return (
    <Stack gap="xs" className="max-w-full min-w-0">
      <Row align="start" wrap gap="md" className="max-w-full min-w-0">
        {colorFilter.length > 0 ? (
          <FilterChipGroup
            label="Color"
            options={colorFilter.map(({ family }) => family)}
            selected={filters[COLOR_FILTER_KEY] ?? EMPTY_FILTER_SET}
            onToggle={(family) =>
              setFilters((current) =>
                toggleCatalogFilter(current, COLOR_FILTER_KEY, family),
              )
            }
            formatLabel={(family) => (
              <>
                <ColorSwatch
                  color={{
                    pattern: "solid",
                    hexes: shades.get(family) ?? [],
                  }}
                  size="sm"
                />
                {family}
              </>
            )}
          />
        ) : null}
        {sizeFilter.length > 0 ? (
          <Row align="center" wrap gap="sm" className="min-w-0">
            <FilterChipGroup
              label="Size"
              options={visibleSizeOptions}
              selected={selectedSizes}
              onToggle={(value) =>
                setFilters((current) =>
                  toggleCatalogFilter(current, SIZE_FILTER_KEY, value),
                )
              }
              formatLabel={(value) => (
                <span className="font-mono tabular-nums">{value}</span>
              )}
            />
            {hasSizeOverflow ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onToggleShowAllSizes}
              >
                {showAllSizes
                  ? "Show fewer"
                  : `Show all ${formatCount(sizeFilter.length)}`}
              </Button>
            ) : null}
          </Row>
        ) : null}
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
        {groupable ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={byColor}
            onClick={onToggleByColor}
            className={cn(
              "self-end sm:ms-auto",
              byColor && ACTIVE_TOGGLE_CLASS,
            )}
          >
            Group by color
          </Button>
        ) : null}
      </Row>
      {activeFilterCount > 0 ? (
        <Row align="center" wrap gap="sm" className="min-w-0">
          {hideHeading ? (
            <span
              data-slot="catalog-match-count"
              className="font-mono text-xs text-muted-foreground tabular-nums"
            >
              {formatCount(matchingRowCount)} of {formatCount(totalRowCount)}{" "}
              matching
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClearFilters}
          >
            <ClearIcon aria-hidden className="size-3.5" />
            Clear filters
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function CatalogTableBody({
  table,
  hideHeading,
  totalRowCount,
  matchingRowCount,
  mobile,
  asTable,
  onShowTable,
  entries,
  columns,
  selectedRowId,
  interactive,
  flat,
  onClearFilters,
}: {
  readonly table: CatalogTableSectionOut;
  readonly hideHeading: boolean;
  readonly totalRowCount: number;
  readonly matchingRowCount: number;
  readonly mobile: boolean;
  readonly asTable: boolean;
  readonly onShowTable: () => void;
  readonly entries: readonly CatalogDisplayEntry[];
  readonly columns: StaticTableColumn<CatalogDisplayEntry>[];
  readonly selectedRowId?: string | null;
  readonly interactive: boolean;
  readonly flat: boolean;
  readonly onClearFilters: () => void;
}) {
  let content: ReactNode;
  if (totalRowCount === 0) {
    content = (
      <EmptyState size="inline" className="m-3">
        No products in this table.
      </EmptyState>
    );
  } else if (matchingRowCount === 0) {
    content = (
      <EmptyState
        size="inline"
        className="m-3"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClearFilters}
          >
            Clear filters
          </Button>
        }
      >
        No products match the active filters.
      </EmptyState>
    );
  } else if (mobile && !asTable) {
    content = (
      <PhoneRows
        label={hideHeading ? "Catalog" : table.title}
        rows={entries.map((entry) => catalogPhoneRow(entry, table))}
        onShowTable={onShowTable}
      />
    );
  } else {
    content = (
      <StaticTable
        aria-label={hideHeading ? "Catalog" : table.title}
        rows={entries}
        columns={columns}
        rowKey={(entry) =>
          entry.kind === "group" ? `group:${entry.id}` : `row:${entry.row.id}`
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
    );
  }

  return flat ? (
    <div className="max-w-full min-w-0">{content}</div>
  ) : (
    <Panel tone="default" flush className="max-w-full min-w-0">
      {content}
    </Panel>
  );
}

function CatalogTableBlock({
  table,
  photoSize,
  headingAs,
  hideHeading,
  selectedRowId,
  onOpen,
  flat = false,
  limit,
}: {
  readonly table: CatalogTableSectionOut;
  readonly photoSize: "small" | "large";
  readonly headingAs: "h2" | "h3" | "h4";
  readonly hideHeading: boolean;
  readonly selectedRowId?: string | null;
  readonly onOpen?: (row: CatalogRowOut) => void;
  readonly flat?: boolean;
  /** Rows to draw; the rest wait in the section's full view. */
  readonly limit?: number;
}) {
  const [filters, setFilters] = useState<CatalogFilterState>({});
  const [sort, setSort] = useState<CatalogSortState | null>(null);
  const mobile = useIsMobile();
  const [asTable, setAsTable] = useState(false);
  const [byColor, setByColor] = useState(false);
  const [showAllSizes, setShowAllSizes] = useState(false);

  const groupable = canGroupByColor(table);
  const activeFilterCount = countActiveFilters(filters);
  const processed = useMemo(
    () => filterAndSortCatalogTable(table, filters, sort, groupable && byColor),
    [table, filters, sort, groupable, byColor],
  );
  const entries =
    limit === undefined
      ? processed.entries
      : firstCatalogRows(processed.entries, limit);
  const hasUnitPrice = table.rows.some((row) => row.unitPrice != null);

  const handleSort = (column: CatalogSortKey) => {
    setSort((current) => toggleCatalogSort(current, column));
  };

  const handleClearFilters = () => {
    setFilters({});
  };

  const columns = buildCatalogTableColumns({
    table,
    photoSize,
    selectedRowId,
    onOpen,
    sort,
    onSort: handleSort,
    hasUnitPrice,
  });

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
      <CatalogFilterToolbar
        table={table}
        filters={filters}
        setFilters={setFilters}
        groupable={groupable}
        byColor={byColor}
        onToggleByColor={() => setByColor((current) => !current)}
        showAllSizes={showAllSizes}
        onToggleShowAllSizes={() => setShowAllSizes((current) => !current)}
        activeFilterCount={activeFilterCount}
        hideHeading={hideHeading}
        matchingRowCount={processed.matchingRowCount}
        totalRowCount={processed.totalRowCount}
        onClearFilters={handleClearFilters}
      />

      <CatalogTableBody
        table={table}
        hideHeading={hideHeading}
        totalRowCount={processed.totalRowCount}
        matchingRowCount={processed.matchingRowCount}
        mobile={mobile}
        asTable={asTable}
        onShowTable={() => setAsTable(true)}
        entries={entries}
        columns={columns}
        selectedRowId={selectedRowId}
        interactive={onOpen != null}
        flat={flat}
        onClearFilters={handleClearFilters}
      />
      {limit !== undefined && processed.matchingRowCount > limit ? (
        <HeldRows drawn={limit} total={processed.matchingRowCount} />
      ) : null}
    </Section>
  );
}

/** A table past the preview: its name, count and what is in it, on one line. */
function FoldedCatalogTable({
  table,
  onOpenAll,
}: {
  readonly table: CatalogTableSectionOut;
  readonly onOpenAll: () => void;
}) {
  return (
    <button
      type="button"
      data-catalog-table={table.id}
      data-row-cursor-target
      onClick={onOpenAll}
      className="flex min-h-9 w-full min-w-0 items-baseline gap-2 border-t border-hairline-soft py-2 text-left text-sm outline-none hover:bg-row-hover focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="shrink-0 font-medium text-foreground-strong">
        {table.title}
      </span>
      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
        {formatCount(table.rows.length)}
      </span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {table.rows.map((row) => row.name).join(" · ")}
      </span>
      <span className="shrink-0 text-xs text-link">Show</span>
    </button>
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
  className,
  flat = false,
  preview,
}: CatalogTablesProps) {
  const [photoSize, setPhotoSize] = useLocalStorage(
    DEFAULT_PHOTO_SIZE_STORAGE_KEY,
    photoSizeSchema,
    "small",
  );

  const allotted = preview ? allotCatalogRows(tables, preview.rows) : null;

  return (
    <Stack
      gap={preview ? "md" : "lg"}
      data-slot="catalog-tables"
      data-photo-size={photoSize}
      className={cn("max-w-full min-w-0", className)}
    >
      {preview ? null : (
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
      )}

      {tables.length === 0 ? (
        <EmptyState size="inline">No catalog tables to display.</EmptyState>
      ) : (
        tables.map((table, index) => {
          const limit = allotted?.[index];
          return limit === 0 && preview ? (
            <FoldedCatalogTable
              key={table.id}
              table={table}
              onOpenAll={preview.onOpenAll}
            />
          ) : (
            <CatalogTableBlock
              key={table.id}
              table={table}
              photoSize={preview ? "small" : photoSize}
              headingAs={headingAs}
              hideHeading={shouldHideCatalogTableHeading(tables, table)}
              selectedRowId={selectedRowId}
              onOpen={onOpen}
              flat={flat}
              limit={limit}
            />
          );
        })
      )}
    </Stack>
  );
}
