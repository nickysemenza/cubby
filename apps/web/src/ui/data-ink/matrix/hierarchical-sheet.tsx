import { cn } from "cn";
import { Fragment, type ReactNode } from "react";

import { TreeNodeCell } from "~/ui/data-ink/table/tree-node-cell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import type { FlattenedMatrixRow } from "./matrix-tree";

export interface HierarchicalSheetColumn<T> {
  id: string;
  header: ReactNode;
  align?: "left" | "right";
  width?: string;
  headClassName?: string;
  cellClassName?: string;
  cell: (row: FlattenedMatrixRow<T>) => ReactNode;
}

export interface HierarchicalSheetProps<T> {
  rows: readonly FlattenedMatrixRow<T>[];
  treeColumnHeader: ReactNode;
  treeColumnWidth?: string;
  columns: readonly HierarchicalSheetColumn<T>[];
  renderTreeCell: (row: FlattenedMatrixRow<T>) => ReactNode;
  treeLeading?: (row: FlattenedMatrixRow<T>) => ReactNode;
  treeTrailing?: (row: FlattenedMatrixRow<T>) => ReactNode;
  onToggleExpand: (id: string) => void;
  selectedRowId?: string | null;
  onRowClick?: (row: FlattenedMatrixRow<T>) => void;
  expandedDetailRowId?: string | null;
  renderRowDetail?: (row: FlattenedMatrixRow<T>) => ReactNode;
  rowClassName?: (row: FlattenedMatrixRow<T>) => string | undefined;
  footer?: ReactNode;
  emptyMessage?: ReactNode;
  density?: "compact" | "default";
  ariaLabel?: string;
  className?: string;
}

/**
 * Reusable expandable tree-spreadsheet built on Cubby's owned `Table` and
 * `TreeNodeCell` primitives. Supports ancestor-context dimming, clickable
 * metric cells, and full-width inline detail drawers directly beneath any row.
 */
export function HierarchicalSheet<T>({
  rows,
  treeColumnHeader,
  treeColumnWidth,
  columns,
  renderTreeCell,
  treeLeading,
  treeTrailing,
  onToggleExpand,
  selectedRowId,
  onRowClick,
  expandedDetailRowId,
  renderRowDetail,
  rowClassName,
  footer,
  emptyMessage = "No matching rows.",
  density = "compact",
  ariaLabel,
  className,
}: HierarchicalSheetProps<T>) {
  const hasWidths =
    treeColumnWidth !== undefined ||
    columns.some((column) => column.width !== undefined);
  const totalColSpan = columns.length + 1;

  return (
    <div
      data-slot="hierarchical-sheet"
      data-table-density={density === "compact" ? "dense" : undefined}
      className={cn(
        "overflow-hidden rounded-sheet border border-border bg-sheet",
        className,
      )}
    >
      <Table
        layout={hasWidths ? "fixed" : "content"}
        aria-label={ariaLabel}
        className="w-full"
      >
        {hasWidths && (
          <colgroup>
            <col
              style={treeColumnWidth ? { width: treeColumnWidth } : undefined}
            />
            {columns.map((column) => (
              <col
                key={column.id}
                style={column.width ? { width: column.width } : undefined}
              />
            ))}
          </colgroup>
        )}
        <TableHeader className="relative z-20 bg-well/60">
          <TableRow className="hover:bg-transparent">
            <TableHead className="pl-3">{treeColumnHeader}</TableHead>
            {columns.map((column, index) => (
              <TableHead
                key={column.id}
                className={cn(
                  column.align === "right" && "text-right",
                  index === columns.length - 1 && "pr-3",
                  column.headClassName,
                )}
              >
                {column.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const isSelected = selectedRowId === row.id;
            const detail =
              expandedDetailRowId === row.id && renderRowDetail
                ? renderRowDetail(row)
                : null;
            return (
              <Fragment key={row.id}>
                <TableRow
                  data-state={isSelected ? "selected" : undefined}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  className={cn(
                    onRowClick && "cursor-pointer",
                    row.depth === 0 && "font-medium",
                    !row.matched && "text-muted-foreground",
                    rowClassName?.(row),
                  )}
                >
                  <TableCell className="overflow-visible pl-3 [[data-layout=fixed]_&]:overflow-visible">
                    <TreeNodeCell
                      depth={row.depth}
                      canExpand={row.hasChildren}
                      isExpanded={row.expanded}
                      onToggle={() => onToggleExpand(row.id)}
                      alignTopLevelLeaves
                      dimmed={!row.matched}
                      leading={treeLeading?.(row)}
                      trailing={treeTrailing?.(row)}
                    >
                      {onRowClick ? (
                        <button
                          type="button"
                          aria-expanded={
                            renderRowDetail
                              ? expandedDetailRowId === row.id
                              : undefined
                          }
                          className="min-w-0 rounded-chip text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          onClick={(event) => {
                            event.stopPropagation();
                            onRowClick(row);
                          }}
                        >
                          {renderTreeCell(row)}
                        </button>
                      ) : (
                        renderTreeCell(row)
                      )}
                    </TreeNodeCell>
                  </TableCell>
                  {columns.map((column, index) => (
                    <TableCell
                      key={column.id}
                      className={cn(
                        column.align === "right" &&
                          "text-right font-mono tabular-nums",
                        index === columns.length - 1 && "pr-3",
                        column.cellClassName,
                      )}
                    >
                      {column.cell(row)}
                    </TableCell>
                  ))}
                </TableRow>
                {detail != null && (
                  <TableRow className="relative z-10 bg-sheet hover:bg-sheet">
                    <TableCell
                      colSpan={totalColSpan}
                      className="h-auto p-0 whitespace-normal"
                    >
                      <div className="border-t border-border/60 bg-well/70 px-4 py-3 pl-8">
                        {detail}
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
          {rows.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={totalColSpan}
                className="py-8 text-center text-sm text-muted-foreground"
              >
                {emptyMessage}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {footer != null && (
        <div
          data-slot="hierarchical-sheet-footer"
          className="relative z-10 flex flex-wrap items-center justify-between gap-2 border-t border-border bg-well px-3 py-2 text-xs text-muted-foreground"
        >
          {footer}
        </div>
      )}
    </div>
  );
}
