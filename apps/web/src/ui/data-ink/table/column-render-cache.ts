import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import type { QueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { pinnedColumnPosition } from "./column-layout";
import type { CubbyColumn, CubbyTable } from "./table-features";
import type {
  ColumnExplanation,
  CubbyColumnMeta,
  RowColumnExplanation,
} from "./table-meta";

// Counts, quantities and money read in mono at the one figure size, so
// columns align by digit; dates keep the sans with tabular figures.
const NUMERIC_CELL = "text-right font-mono text-xs tabular-nums";
const MONO_CELL = "font-mono text-xs";
// An amount reads whole or not at all: it never wraps or clips mid-figure.
const MONEY_CELL = "whitespace-nowrap min-w-26";

/**
 * Everything a body cell derives from its column alone. Entity-aware cells
 * resolve `explanation` and `provenance` once per entry, keyed by identity.
 */
export type CachedColumnRenderMeta = {
  columnId: string;
  pinned: false | "start" | "end";
  boundary: string | undefined;
  inset: CSSProperties | undefined;
  tdClassName: string;
  denseCell: Readonly<{
    linksTo: NonNullable<CubbyColumnMeta["linksTo"]> | null;
    identity: boolean;
  }>;
  entityColumnRole: string | undefined;
  /** The cell's dense context differs from the row's `DEFAULT_DENSE_CELL`. */
  needsDenseCellProvider: boolean;
  /** Selection and action cells render their control without value chrome. */
  isStructuralColumn: boolean;
  isImageCell: boolean;
  /** The cell holds the field's editor, kept while its value is still waiting. */
  editsValue: boolean;
  /** Declared provenance, unless the column handles its own workbench. */
  provenance: EntityFieldProvenance | null;
  explanation: ColumnExplanation | RowColumnExplanation<never> | undefined;
  /** Where explanation metadata is read from. */
  queryClient: QueryClient;
};

export type ColumnRenderCache = ReadonlyMap<string, CachedColumnRenderMeta>;

type PinnableTable<TData extends RowData> = Pick<
  CubbyTable<TData>,
  "getStartVisibleLeafColumns" | "getEndVisibleLeafColumns"
>;

export function columnRenderMeta<TData extends RowData>(
  table: PinnableTable<TData>,
  queryClient: QueryClient,
  cellClassName: string,
  column: CubbyColumn<TData>,
): CachedColumnRenderMeta {
  const { pinned, boundary, inset } = pinnedColumnPosition(table, column);
  const meta = column.columnDef.meta;
  const role = meta?.entityColumnRole;
  const isImageCell = role === "image";
  const linksTo = meta?.linksTo ?? null;
  return {
    columnId: column.id,
    pinned,
    boundary,
    inset,
    tdClassName: cn(
      cellClassName,
      meta?.numeric && NUMERIC_CELL,
      meta?.mono && MONO_CELL,
      meta?.valueKind === "money" && MONEY_CELL,
      meta?.className,
      // Pinned cells need an opaque surface to cover scrolled content, and
      // must still take the row's hover wash like their neighbours.
      pinned && "table-pinned-cell sticky z-10",
      boundary,
    ),
    denseCell: Object.freeze({ linksTo, identity: role === "identity" }),
    entityColumnRole: role,
    needsDenseCellProvider: linksTo !== null || role === "identity",
    isStructuralColumn: role === "selection" || role === "action",
    isImageCell,
    editsValue: meta?.editsValue ?? false,
    provenance:
      isImageCell || meta?.provenanceWorkbenchHandled
        ? null
        : (meta?.provenance ?? null),
    explanation: meta?.explanation,
    queryClient,
  };
}

/**
 * Column-static cell rendering for one table layout. Callers rebuild it when
 * visible columns, pinning, sizing, metadata or `cellClassName` change:
 * pinned insets read column sizes.
 */
export function buildColumnRenderCache<TData extends RowData>(
  table: PinnableTable<TData> &
    Pick<CubbyTable<TData>, "getVisibleLeafColumns">,
  queryClient: QueryClient,
  cellClassName: string,
  unpaintedColumns?: ReadonlySet<string>,
): ColumnRenderCache {
  const cache = new Map<string, CachedColumnRenderMeta>();
  for (const column of table.getVisibleLeafColumns()) {
    if (unpaintedColumns?.has(column.id)) continue;
    cache.set(
      column.id,
      columnRenderMeta(table, queryClient, cellClassName, column),
    );
  }
  return cache;
}
