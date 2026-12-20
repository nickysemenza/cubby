import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import { type QueryTiming, QueryTimingIndicator } from "~/lib/query-timing";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";

import { isUnpaged, type CubbyTable as Table } from "./table-features";

/** Page-size options offered across the data-table chrome. */
const PAGE_SIZES = [25, 50, 100, 250, 500];

/** Quiet page-size choice: the option itself says "50 per page". */
function PageSizeSelect<TData extends RowData>({
  table,
  className,
}: {
  table: Table<TData>;
  className?: string;
}) {
  // Several tables set a bespoke page size (a detail-page section's 10, a
  // recipe's ingredient count). The combobox renders its *matching item's*
  // label, so an off-scale size with no item shows a blank box — fold the
  // current size into the options so the control always reads its real value.
  const current = table.state.pagination.pageSize;
  if (isUnpaged(current)) return null;
  const pageSizes = table.options.meta?.pageSizeOptions ?? PAGE_SIZES;
  const sizes = pageSizes.includes(current)
    ? pageSizes
    : [...pageSizes, current].sort((a, b) => a - b);

  return (
    <Picker
      mode="choose"
      label="Page size"
      options={sizes.map((pageSize) => ({
        value: `${pageSize}`,
        label: isUnpaged(pageSize)
          ? "All"
          : `${formatCount(pageSize)} per page`,
      }))}
      value={`${current}`}
      onValueChange={(value) => {
        if (value) table.setPageSize(Number(value));
      }}
      compact
      className={cn("w-32", className)}
    />
  );
}

interface DataTablePaginationProps<TData extends RowData> {
  table: Table<TData>;
  timing?: QueryTiming;
  /** Keep the pager chrome for normal tables; infinite lists only need status. */
  showPaginationControls?: boolean;
  /** Embedded ledgers retain navigation without owning the page-size choice. */
  variant?: "page" | "embedded";
}

/**
 * Cubby's minimal pager: selection and timing on the left; Previous, a plain
 * "Page 2 of 9" and Next on the right. A single page shows only its count.
 */
export function DataTablePagination<TData extends RowData>({
  table,
  timing,
  showPaginationControls = true,
  variant = "page",
}: DataTablePaginationProps<TData>) {
  const embedded = variant === "embedded";
  const unpaged = isUnpaged(table.state.pagination.pageSize);
  const pageCount = table.getPageCount();
  const pageIndex = table.state.pagination.pageIndex;
  const rowCount = table.getRowCount();
  const canPrevious = table.getCanPreviousPage();
  const canNext = table.getCanNextPage();
  return (
    <div
      data-pagination-variant={variant}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-2 font-sans"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
        <table.Subscribe source={table.atoms.rowSelection}>
          {() => {
            const selected = table.getFilteredSelectedRowModel().rows.length;
            return (
              <>
                {/* A count only where rows can be selected and some are. */}
                {table.options.enableRowSelection !== false && selected > 0 && (
                  <span>
                    {formatCount(selected)} of{" "}
                    {formatCount(table.getFilteredRowModel().rows.length)}{" "}
                    selected
                  </span>
                )}
                {timing && <QueryTimingIndicator timing={timing} />}
              </>
            );
          }}
        </table.Subscribe>
      </div>

      {showPaginationControls && (
        <nav
          aria-label="Pages"
          className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
        >
          {!embedded && !unpaged && <PageSizeSelect table={table} />}
          {pageCount > 1 && !unpaged ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => table.previousPage()}
                disabled={!canPrevious}
              >
                Previous
              </Button>
              <span
                aria-live="polite"
                className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                Page {formatCount(pageIndex + 1)} of {formatCount(pageCount)}
                <span className="hidden sm:inline">
                  {" "}
                  · {formatCount(rowCount)}{" "}
                  {rowCount === 1 ? "record" : "records"}
                </span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => table.nextPage()}
                disabled={!canNext}
              >
                Next
              </Button>
            </>
          ) : (
            <span className="text-xs text-muted-foreground tabular-nums">
              {formatCount(rowCount)} {rowCount === 1 ? "record" : "records"}
            </span>
          )}
        </nav>
      )}
    </div>
  );
}
