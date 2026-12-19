import { cn } from "cn";
import type { ReactNode } from "react";

import type { CrossTabFooterRow } from "~/ui/data-ink/cross-tab-table";
import {
  type CrossTabColumn,
  groupColumnRuns,
} from "~/ui/data-ink/group-columns";
import { HEAT_CLASSES, type HeatBucket } from "~/ui/data-ink/heat-scale";
import {
  bodyRule,
  cellMono,
  cellMonoDense,
  EMPTY_MARK,
  emptyCell,
  footRule,
  headRule,
  stickyRowHeaderCard,
  stickyRowHeaderPage,
} from "~/ui/data-ink/matrix-chrome";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { TreeNodeCell } from "~/ui/data-ink/table/tree-node-cell";
import { Table } from "~/ui/primitives/table";

import type { FlattenedMatrixRow } from "./matrix-tree";

type RelationalMatrixCellTone =
  | "default"
  | "positive"
  | "warning"
  | "destructive"
  | "info"
  | "muted";

const CELL_TONE_CLASSES: Record<RelationalMatrixCellTone, string> = {
  default: "",
  positive: "bg-positive-surface text-positive font-medium",
  warning: "bg-warning-surface text-warning-ink font-medium",
  destructive: "bg-destructive-surface text-destructive font-medium",
  info: "bg-info-surface text-info font-medium",
  muted: "bg-fill-1 text-muted-foreground",
};

export interface RelationalMatrixColumn<C> extends CrossTabColumn<C> {
  title?: string;
}

interface RelationalMatrixLeadingColumn<R> {
  key: string;
  header: ReactNode;
  align?: "left" | "right";
  cell: (row: FlattenedMatrixRow<R>) => ReactNode;
  cellClassName?: string;
}

interface RelationalMatrixCell {
  content: ReactNode;
  tone?: RelationalMatrixCellTone;
  heatBucket?: HeatBucket;
  title?: string;
  ariaLabel?: string;
}

export interface RelationalMatrixSelection {
  rowId: string | null;
  columnKey: string | null;
}

export interface RelationalMatrixProps<R, C> {
  cornerLabel: ReactNode;
  rows: readonly FlattenedMatrixRow<R>[];
  columns: readonly RelationalMatrixColumn<C>[];
  leadingColumns?: readonly RelationalMatrixLeadingColumn<R>[];
  renderRowHeader: (row: FlattenedMatrixRow<R>) => ReactNode;
  rowLeading?: (row: FlattenedMatrixRow<R>) => ReactNode;
  rowTrailing?: (row: FlattenedMatrixRow<R>) => ReactNode;
  onToggleRowExpand?: (id: string) => void;
  renderColumnHeader: (column: RelationalMatrixColumn<C>) => ReactNode;
  renderGroupHeader?: (
    groupKey: string,
    columns: RelationalMatrixColumn<C>[],
  ) => ReactNode;
  getCell: (
    row: FlattenedMatrixRow<R>,
    column: RelationalMatrixColumn<C>,
  ) => RelationalMatrixCell | null;
  selection?: RelationalMatrixSelection | null;
  onSelect?: (selection: RelationalMatrixSelection) => void;
  footer?: readonly CrossTabFooterRow[];
  surface?: "card" | "background";
  density?: "default" | "compact";
  emptyMessage?: ReactNode;
  caption?: ReactNode;
  className?: string;
}

/**
 * Reusable interactive hierarchical cross-tab matrix. Pairs collapsible tree
 * rows (with sticky row headers and optional leading summary columns) against
 * flat or grouped columns, semantic cell tones, heat shading, and click-to-
 * inspect row/column/cell selection.
 */
export function RelationalMatrix<R, C>({
  cornerLabel,
  rows,
  columns,
  leadingColumns = [],
  renderRowHeader,
  rowLeading,
  rowTrailing,
  onToggleRowExpand,
  renderColumnHeader,
  renderGroupHeader,
  getCell,
  selection,
  onSelect,
  footer,
  surface = "card",
  density = "compact",
  emptyMessage = "No matching rows.",
  caption,
  className,
}: RelationalMatrixProps<R, C>) {
  const sticky = surface === "card" ? stickyRowHeaderCard : stickyRowHeaderPage;
  const valueCell = density === "compact" ? cellMonoDense : cellMono;
  const runs = renderGroupHeader ? groupColumnRuns(columns) : [];
  const totalCols = 1 + leadingColumns.length + columns.length;

  return (
    <CellSurfaceProvider value="table">
      <div
        data-slot="relational-matrix"
        className={cn(
          "overflow-hidden rounded-sheet border border-border bg-sheet",
          className,
        )}
      >
        <Table className="w-full border-collapse text-left">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead className="bg-well/60">
            {renderGroupHeader && (
              <tr className="eyebrow">
                <th
                  scope="col"
                  aria-label="Row hierarchy"
                  className={cn(sticky, "z-20 px-3 py-1")}
                />
                {leadingColumns.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    aria-label={
                      typeof col.header === "string" ? col.header : col.key
                    }
                    className="px-2 py-1"
                  />
                ))}
                {runs.map((run) => (
                  <th
                    key={run.columns[0]?.key ?? run.groupKey}
                    scope="colgroup"
                    colSpan={run.columns.length}
                    className="border-l border-border px-2 py-1 text-left font-medium"
                  >
                    {run.groupKey === undefined
                      ? null
                      : renderGroupHeader(run.groupKey, run.columns)}
                  </th>
                ))}
              </tr>
            )}
            <tr className={headRule}>
              <th
                scope="col"
                className={cn(
                  sticky,
                  "z-20 min-w-44 border-r border-hairline-strong px-3 text-left font-medium",
                  density === "compact" ? "py-1.5" : "py-2",
                )}
              >
                {cornerLabel}
              </th>
              {leadingColumns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  className={cn(
                    "border-r border-border px-2 font-medium whitespace-nowrap",
                    col.align === "right" ? "text-right" : "text-left",
                    density === "compact" ? "py-1.5" : "py-2",
                  )}
                >
                  {col.header}
                </th>
              ))}
              {columns.map((column) => {
                const colSelected =
                  selection?.columnKey === column.key &&
                  selection?.rowId === null;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    title={column.title}
                    className={cn(
                      "min-w-20 border-l border-hairline-soft px-2 text-right align-bottom font-medium whitespace-nowrap",
                      density === "compact" ? "py-1.5" : "py-2",
                      colSelected && "bg-fill-2 text-foreground-strong",
                    )}
                  >
                    {onSelect ? (
                      <button
                        type="button"
                        onClick={() =>
                          onSelect({ rowId: null, columnKey: column.key })
                        }
                        aria-pressed={colSelected}
                        className="inline-flex w-full items-center justify-end gap-1 rounded-chip px-1 py-0.5 text-right transition-colors duration-(--brand-motion-fast) hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {renderColumnHeader(column)}
                      </button>
                    ) : (
                      renderColumnHeader(column)
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const rowSelected =
                selection?.rowId === row.id && selection?.columnKey === null;
              return (
                <tr
                  key={row.id}
                  className={cn(
                    "group/row focus-within:bg-muted/20 hover:bg-muted/20",
                    bodyRule,
                    row.depth === 0 && "font-medium",
                    !row.matched && "text-muted-foreground",
                  )}
                >
                  <th
                    scope="row"
                    className={cn(
                      sticky,
                      "border-r border-hairline-strong px-3 text-left font-normal",
                      density === "compact" ? "py-1 text-xs" : "py-1.5 text-sm",
                      "group-focus-within/row:bg-well/70 group-hover/row:bg-well/70",
                      rowSelected && "bg-fill-2 font-medium",
                    )}
                  >
                    <TreeNodeCell
                      depth={row.depth}
                      canExpand={Boolean(onToggleRowExpand && row.hasChildren)}
                      isExpanded={row.expanded}
                      onToggle={() => onToggleRowExpand?.(row.id)}
                      alignTopLevelLeaves
                      dimmed={!row.matched}
                      leading={rowLeading?.(row)}
                      trailing={rowTrailing?.(row)}
                    >
                      {onSelect ? (
                        <button
                          type="button"
                          onClick={() =>
                            onSelect({ rowId: row.id, columnKey: null })
                          }
                          aria-pressed={rowSelected}
                          className={cn(
                            "flex min-w-0 items-center truncate rounded-chip px-1 py-0.5 text-left hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            row.depth === 0 && "font-medium",
                          )}
                        >
                          {renderRowHeader(row)}
                        </button>
                      ) : (
                        renderRowHeader(row)
                      )}
                    </TreeNodeCell>
                  </th>
                  {leadingColumns.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        "border-r border-border px-2 whitespace-nowrap",
                        col.align === "right" &&
                          "text-right font-mono text-xs tabular-nums",
                        col.cellClassName,
                      )}
                    >
                      {col.cell(row)}
                    </td>
                  ))}
                  {columns.map((column) => {
                    const cell = getCell(row, column);
                    const isSelected =
                      selection?.rowId === row.id &&
                      selection?.columnKey === column.key;
                    const toneClass = cell?.tone
                      ? CELL_TONE_CLASSES[cell.tone]
                      : "";
                    const heatClass =
                      cell?.heatBucket !== undefined
                        ? HEAT_CLASSES[cell.heatBucket]
                        : "";
                    const cellClasses = cn(
                      valueCell,
                      "border-l border-hairline-soft",
                      cell == null ? emptyCell : cn(heatClass, toneClass),
                      isSelected && "ring-2 ring-foreground-strong ring-inset",
                    );

                    if (!onSelect) {
                      return (
                        <td
                          key={column.key}
                          title={cell?.title}
                          className={cellClasses}
                        >
                          {cell?.content ?? EMPTY_MARK}
                        </td>
                      );
                    }

                    return (
                      <td
                        key={column.key}
                        className={cn(
                          "border-l border-hairline-soft p-0",
                          cell == null ? emptyCell : cn(heatClass, toneClass),
                          isSelected &&
                            "ring-2 ring-foreground-strong ring-inset",
                        )}
                      >
                        <button
                          type="button"
                          title={cell?.title}
                          aria-label={cell?.ariaLabel}
                          aria-pressed={isSelected}
                          onClick={() =>
                            onSelect({ rowId: row.id, columnKey: column.key })
                          }
                          className={cn(
                            valueCell,
                            "block h-full w-full cursor-pointer transition-colors duration-(--brand-motion-fast) hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                            cell == null && "text-center",
                          )}
                        >
                          {cell?.content ?? EMPTY_MARK}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={totalCols}
                  className="py-8 text-center text-sm text-muted-foreground"
                >
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>
          {footer && footer.length > 0 && (
            <tfoot>
              {footer.map((f) => (
                <tr
                  key={f.key}
                  className={f.emphasis === "plain" ? "eyebrow" : footRule}
                >
                  <th
                    scope="row"
                    title={f.labelTitle}
                    className={cn(
                      sticky,
                      "border-r border-hairline-strong px-3 text-left font-medium",
                      density === "compact" ? "py-1.5" : "py-2",
                    )}
                  >
                    {f.label}
                  </th>
                  {leadingColumns.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        valueCell,
                        "border-r border-border",
                        f.cellClassName,
                      )}
                    >
                      {f.pinnedCell?.(col.key) ?? null}
                    </td>
                  ))}
                  {columns.map((column, index) => (
                    <td
                      key={column.key}
                      className={cn(
                        valueCell,
                        "border-l border-hairline-soft",
                        f.cellClassName,
                      )}
                    >
                      {f.cell(column.key, index)}
                    </td>
                  ))}
                </tr>
              ))}
            </tfoot>
          )}
        </Table>
      </div>
    </CellSurfaceProvider>
  );
}
