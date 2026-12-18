
import * as React from "react";

import { cn } from "cn";

import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";

type TableProps = React.ComponentProps<"table"> & {
  containerClassName?: string;
  /**
   * `content` (`table-auto`, default) sizes columns to their content so
   * read-only reports never collide text across adjacent cells. `fixed`
   * (`table-fixed`) is opt-in for tables that supply explicit `<colgroup>`
   * widths (such as `RTable`) and clips cell overflow cleanly.
   */
  layout?: "content" | "fixed";
};

// Header and cell geometry match RTable's rows (one row height, 8px side
// padding, hairline row rules), so a read-only table reads as the same
// family as the interactive ones.
function Table({
  className,
  containerClassName,
  layout = "content",
  ...props
}: TableProps) {
  return (
    <div
      data-slot="table-container"
      className={cn("relative w-full overflow-x-auto", containerClassName)}
    >
      {/* oxlint-disable-next-line react/forbid-elements -- the Table primitive owns the raw <table> element. */}
      <table
        data-slot="table"
        data-layout={layout}
        className={cn(
          "w-full caption-bottom text-xs",
          layout === "fixed" ? "table-fixed" : "table-auto",
          className,
        )}
        {...props}
      />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("bg-card [&_tr]:border-b", className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <CellSurfaceProvider value="table">
      <tbody
        data-slot="table-body"
        className={cn("[&_tr:last-child]:border-0", className)}
        {...props}
      />
    </CellSurfaceProvider>
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <CellSurfaceProvider value="table">
      <tfoot
        data-slot="table-footer"
        className={cn(
          "border-t border-hairline-strong font-medium [&>tr]:last:border-b-0",
          className,
        )}
        {...props}
      />
    </CellSurfaceProvider>
  );
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        // `group/row` is the hover anchor cells reach for when a row-level hover
        // must drive something other than the row's own background — currently
        // VendorMark's desaturate-at-rest logo. Named so it can't be captured by
        // an unrelated `group` nested inside a cell.
        "group/row hover:bg-muted/60 data-[state=selected]:bg-[var(--row-selected)] border-b border-hairline-soft transition-colors duration-100",
        className,
      )}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      // Column headers must name the column they head for a screen reader
      // walking cells. Spread last so the non-column `<th>`s that share this
      // primitive — the width-slack spacer — can pass
      // `scope={undefined}` rather than claiming to head a column.
      scope="col"
      className={cn(
        "h-(--table-header-height) px-2 text-left align-middle text-xs font-medium whitespace-nowrap text-muted-foreground [&:has([role=checkbox])]:pr-0",
        className,
      )}
      {...props}
    />
  );
}

/** Virtualized desktop data cells set selection padding explicitly, avoiding per-cell `:has()` checks. */
export function tableDataCellClassName(className?: string) {
  return cn(
    "h-(--table-row-height) min-w-0 px-2 py-0.5 align-middle whitespace-nowrap tabular-nums",
    className,
  );
}

function tableCellClassName(className?: string) {
  return cn(
    "h-(--table-row-height) min-w-0 px-2 py-0.5 align-middle whitespace-nowrap tabular-nums [[data-layout=fixed]_&]:overflow-hidden [[data-layout=fixed]_&]:text-ellipsis [&:has([role=checkbox])]:pr-0",
    className,
  );
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={tableCellClassName(className)}
      {...props}
    />
  );
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
};
