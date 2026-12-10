import { cn } from "cn";
import { Fragment, type ComponentProps, type ReactNode } from "react";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import { MiddleTruncate } from "../middle-truncate";

export interface StaticTableColumn<T> {
  id: string;
  header: ReactNode;
  cell: (row: T, index: number) => ReactNode;
  /** Optional column width rendered via `<colgroup>` (e.g. `"140px"` or `"20%"`). */
  width?: string;
  /** Middle-truncates plain string cell outputs with a hover tooltip. */
  truncate?: boolean | "code";
  headClassName?: string;
  cellClassName?: string;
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
  rowClassName,
  hideHeader = false,
  emptyMessage,
  rowDetail,
  layout,
  ...tableProps
}: Omit<ComponentProps<"table">, "children"> & {
  rows: readonly T[];
  columns: readonly StaticTableColumn<T>[];
  rowKey: (row: T, index: number) => string;
  containerClassName?: string;
  /** Applied to every header cell, before the column's own. */
  headClassName?: string;
  /** Applied to every body cell, before the column's own. */
  cellClassName?: string;
  rowClassName?: string | ((row: T, index: number) => string | undefined);
  hideHeader?: boolean;
  emptyMessage?: ReactNode;
  layout?: "content" | "fixed";
  /**
   * A full-width row under its parent, such as a disclosed raw diagnostic;
   * null renders none. The caller owns the open state and its toggle.
   */
  rowDetail?: (row: T, index: number) => ReactNode;
}) {
  const visibleColumns = columns.filter((column) => !column.hidden);
  const hasWidths = visibleColumns.some((column) => column.width !== undefined);
  return (
    <Table
      {...tableProps}
      layout={layout ?? (hasWidths ? "fixed" : "content")}
      className={className}
      containerClassName={containerClassName}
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
        <TableHeader>
          <TableRow
            className={
              typeof rowClassName === "string" ? rowClassName : undefined
            }
          >
            {visibleColumns.map((column) => (
              <TableHead
                key={column.id}
                {...column.headProps}
                className={cn(
                  headClassName,
                  column.headClassName,
                  column.headProps?.className,
                )}
              >
                {column.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
      )}
      <TableBody>
        {rows.map((row, index) => {
          const detail = rowDetail?.(row, index);
          return (
            <Fragment key={rowKey(row, index)}>
              <TableRow
                className={
                  typeof rowClassName === "function"
                    ? rowClassName(row, index)
                    : rowClassName
                }
              >
                {visibleColumns.map((column) => {
                  const props = column.cellProps?.(row, index);
                  if (props === null) return null;
                  const Cell = column.rowHeader ? TableHead : TableCell;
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
    </Table>
  );
}
