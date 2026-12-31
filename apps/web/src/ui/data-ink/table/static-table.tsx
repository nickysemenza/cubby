import { cn } from "cn";
import { Fragment, type ComponentProps, type ReactNode } from "react";

import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import { MiddleTruncate } from "../middle-truncate";
import { columnsFor } from "./columns";

export interface StaticTableColumn<T> {
  id: string;
  header: ReactNode;
  cell: (row: T, index: number) => ReactNode;
  /** Optional column width rendered via `<colgroup>` (e.g. `"140px"` or `"20%"`). */
  width?: string;
  /** Middle-truncates plain string cell outputs with a hover tooltip. */
  truncate?: boolean | "code";
  /** Horizontal alignment applied to header, body, and footer cells. */
  align?: "left" | "right";
  /** Marks numeric columns: right-aligned tabular mono by default. */
  numeric?: boolean;
  /** Boundary unit appended once in the column header (e.g. `"$"` -> `Amount ($)`). */
  unit?: string;
  /** Optional summary footer cell rendered in `<tfoot>` when any column provides one. */
  footer?: ReactNode;
  headClassName?: string;
  cellClassName?: string;
  footerClassName?: string;
  headProps?: ComponentProps<"th">;
  /** Null omits a cell covered by an earlier column's span. */
  cellProps?: (row: T, index: number) => ComponentProps<"td"> | null;
  rowHeader?: boolean;
  hidden?: boolean;
}

/** Static reports share table geometry; interactive record lists use RTable. */
export function StaticTable<T>({
  rows,
  columns,
  rowKey,
  className,
  containerClassName,
  headClassName,
  cellClassName,
  footerClassName,
  rowClassName,
  rowProps,
  hideHeader = false,
  stickyFirstColumn = false,
  maxHeightClassName,
  emptyMessage,
  rowDetail,
  layout,
  ...tableProps
}: Omit<ComponentProps<"table">, "children"> & {
  rows: readonly T[];
  /** A function receives the column helpers typed to these rows. */
  columns:
    | readonly StaticTableColumn<T>[]
    | ((
        col: ReturnType<typeof columnsFor<T>>,
      ) => readonly StaticTableColumn<T>[]);
  rowKey: (row: T, index: number) => string;
  containerClassName?: string;
  /** Applied to every header cell, before the column's own. */
  headClassName?: string;
  /** Applied to every body cell, before the column's own. */
  cellClassName?: string;
  /** Applied to every footer cell when any column defines `footer`. */
  footerClassName?: string;
  rowClassName?: string | ((row: T, index: number) => string | undefined);
  rowProps?: (
    row: T,
    index: number,
  ) => ComponentProps<typeof TableRow> | undefined;
  hideHeader?: boolean;
  /** Pin column 0 horizontally when wide reporting tables scroll. */
  stickyFirstColumn?: boolean;
  /** Optional Tailwind max-height class (e.g. `"max-h-[65vh]"`) with sticky header. */
  maxHeightClassName?: string;
  emptyMessage?: ReactNode;
  layout?: "content" | "fixed";
  /**
   * A full-width row under its parent, such as a disclosed raw diagnostic;
   * null renders none. The caller owns the open state and its toggle.
   */
  rowDetail?: (row: T, index: number) => ReactNode;
}) {
  const visibleColumns = (
    typeof columns === "function" ? columns(columnsFor<T>()) : columns
  ).filter((column) => !column.hidden);
  const hasWidths = visibleColumns.some((column) => column.width !== undefined);
  const hasFooter = visibleColumns.some(
    (column) => column.footer !== undefined,
  );
  const resolvedAlign = (column: StaticTableColumn<T>) =>
    column.align ?? (column.numeric ? "right" : "left");

  return (
    <Table
      {...tableProps}
      layout={layout ?? (hasWidths ? "fixed" : "content")}
      className={className}
      containerClassName={cn(
        maxHeightClassName && ["overflow-y-auto", maxHeightClassName],
        containerClassName,
      )}
    >
      {hasWidths ? (
        <colgroup>
          {visibleColumns.map((column) => (
            <col
              key={column.id}
              style={column.width ? { width: column.width } : undefined}
            />
          ))}
        </colgroup>
      ) : null}
      {!hideHeader && (
        <TableHeader className={cn(maxHeightClassName && "sticky top-0 z-20")}>
          <TableRow
            className={
              typeof rowClassName === "string" ? rowClassName : undefined
            }
          >
            {visibleColumns.map((column, colIdx) => {
              const align = resolvedAlign(column);
              return (
                <TableHead
                  key={column.id}
                  {...column.headProps}
                  className={cn(
                    align === "right" && "text-right",
                    stickyFirstColumn &&
                      colIdx === 0 &&
                      "sticky left-0 z-30 border-r border-hairline-soft bg-card",
                    headClassName,
                    column.headClassName,
                    column.headProps?.className,
                  )}
                >
                  {column.header}
                  {column.unit ? (
                    <span className="ml-1 font-normal text-muted-foreground">
                      ({column.unit})
                    </span>
                  ) : null}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
      )}
      <TableBody>
        {rows.map((row, index) => {
          const detail = rowDetail?.(row, index);
          const extraRowProps = rowProps?.(row, index);
          return (
            <Fragment key={rowKey(row, index)}>
              <TableRow
                {...extraRowProps}
                className={cn(
                  typeof rowClassName === "function"
                    ? rowClassName(row, index)
                    : rowClassName,
                  extraRowProps?.className,
                )}
              >
                {visibleColumns.map((column, colIdx) => {
                  const props = column.cellProps?.(row, index);
                  if (props === null) return null;
                  const Cell = column.rowHeader ? TableHead : TableCell;
                  const align = resolvedAlign(column);
                  const rendered = column.cell(row, index);
                  const content =
                    column.truncate && typeof rendered === "string" ? (
                      <MiddleTruncate
                        text={rendered}
                        code={column.truncate === "code"}
                        title={rendered}
                      />
                    ) : (
                      rendered
                    );
                  return (
                    <Cell
                      key={column.id}
                      scope={column.rowHeader ? "row" : undefined}
                      {...props}
                      className={cn(
                        align === "right" && "text-right",
                        column.numeric && "font-mono tabular-nums",
                        stickyFirstColumn &&
                          colIdx === 0 &&
                          "sticky left-0 z-10 border-r border-hairline-soft bg-card",
                        cellClassName,
                        column.cellClassName,
                        props?.className,
                      )}
                    >
                      {content}
                    </Cell>
                  );
                })}
              </TableRow>
              {detail != null && (
                <TableRow className="hover:bg-transparent">
                  <TableCell
                    colSpan={visibleColumns.length}
                    className="whitespace-normal"
                  >
                    {detail}
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          );
        })}
        {rows.length === 0 && emptyMessage != null && (
          <TableRow>
            <TableCell
              colSpan={visibleColumns.length}
              className="text-muted-foreground"
            >
              {emptyMessage}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
      {hasFooter && (
        <TableFooter>
          <TableRow>
            {visibleColumns.map((column, colIdx) => {
              const align = resolvedAlign(column);
              const Cell = column.rowHeader ? TableHead : TableCell;
              return (
                <Cell
                  key={column.id}
                  scope={column.rowHeader ? "row" : undefined}
                  className={cn(
                    align === "right" && "text-right",
                    column.numeric && "font-mono tabular-nums",
                    stickyFirstColumn &&
                      colIdx === 0 &&
                      "sticky left-0 z-10 border-r border-hairline-soft bg-card",
                    footerClassName,
                    column.footerClassName,
                  )}
                >
                  {column.footer ?? null}
                </Cell>
              );
            })}
          </TableRow>
        </TableFooter>
      )}
    </Table>
  );
}
