import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { memo, type ReactNode, useMemo, useRef } from "react";

import {
  OVERFLOW_FADE_X,
  useOverflowFade,
} from "~/lib/hooks/use-overflow-fade";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  columnMoneySummary,
  tableMoneyTotals,
} from "~/ui/data-ink/table/bulk/table-money";
import type {
  CubbyColumn,
  CubbyRow,
  CubbyTable as ITable,
} from "~/ui/data-ink/table/table-features";
import { mobileColumnLabel } from "~/ui/data-ink/table/table-meta";

/**
 * Resolves a single money column's footer summary: prefers the authoritative
 * server sum when present, otherwise falls back to summing loaded rows unless
 * client fallback is disallowed (e.g. while other rows are held).
 */
export function resolveColumnMoneySummary<TItem extends RowData>(
  column: CubbyColumn<TItem, unknown>,
  rows: CubbyRow<TItem>[],
  options: {
    serverSums?: Record<string, number>;
    allowClientFallback?: boolean;
    hasMore?: boolean;
  } = {},
) {
  if (column.columnDef.meta?.valueKind !== "money") return null;
  const kind = columnMoneySummary(column);
  if (kind === "none") return null;
  const server = options.serverSums?.[column.id];
  if (server !== undefined) {
    return {
      columnId: column.id,
      label: mobileColumnLabel(column),
      value: server,
      kind,
      partial: false,
    };
  }
  if (options.allowClientFallback === false) return null;
  const client = tableMoneyTotals([column], rows)[0];
  return client ? { ...client, partial: options.hasMore ?? false } : null;
}

/** "48 products", or "20+ products" while the server has not counted them. */
function recordCount({
  known,
  loaded,
  more,
  noun,
}: {
  known: number | undefined;
  loaded: number;
  more: boolean;
  noun: { singular: string; plural: string };
}) {
  const count = known ?? loaded;
  return `${formatCount(count)}${known === undefined && more ? "+" : ""} ${count === 1 ? noun.singular : noun.plural}`;
}

/**
 * The Sunroom computed summary footer: always present on a page list, one row
 * tall, on the well surface outside the scroll pane so it never scrolls away.
 * Figures are mono and strong; their labels are muted. Money columns the page
 * does not already total sum their loaded rows and say so, and a partly loaded
 * list says how many of the counted records are on screen.
 */
function TableFooterBarImpl<TItem extends RowData>({
  table,
  loadedRows,
  hasMore,
  noun,
  pending,
  loading,
  failed,
  declaresTotals = false,
  children,
  pagination,
}: {
  table: ITable<TItem>;
  loadedRows: number;
  hasMore: boolean;
  noun: { singular: string; plural: string };
  /** The next query is loading; the prior values stay, dimmed. */
  pending: boolean;
  /** No rows have answered yet, so "0" would be a claim the list cannot make. */
  loading: boolean;
  /** The read failed: an empty result here is not a count of zero. */
  failed: boolean;
  /** The list prints its own totals, so column sums would only repeat them. */
  declaresTotals?: boolean;
  /** The list's own totals and status (`ListFooterContent`). */
  children?: ReactNode;
  pagination?: ReactNode;
}) {
  const totals = table.options.meta?.serverTotals;
  const sums = totals?.sums;
  const previousRows = table.options.meta?.previousRows;
  const visibleColumns = declaresTotals
    ? undefined
    : table.getVisibleLeafColumns();
  const filteredRows = declaresTotals
    ? undefined
    : table.getFilteredRowModel().rows;
  const money = useMemo(() => {
    if (!visibleColumns || !filteredRows || previousRows) return [];
    return visibleColumns.flatMap((column) => {
      const summary = resolveColumnMoneySummary(column, filteredRows, {
        serverSums: sums,
        hasMore,
      });
      return summary ? [summary] : [];
    });
  }, [visibleColumns, filteredRows, sums, hasMore, previousRows]);
  const count = recordCount({
    known: totals?.totalCount,
    loaded: loadedRows,
    more: hasMore,
    noun,
  });
  const footerRef = useRef<HTMLDivElement>(null);
  useOverflowFade(footerRef);
  const shownCount = useRef<string | null>(null);
  if (!loading && !failed) shownCount.current = count;
  const known = totals?.totalCount;
  const partlyLoaded =
    !loading && !failed && known !== undefined && loadedRows < known;
  return (
    <div
      ref={footerRef}
      data-table-footer=""
      className={cn(
        "flex min-h-(--table-row-height) shrink-0 [scrollbar-width:none] items-center gap-x-3.5 overflow-x-auto border-t border-border bg-well py-1.5 ps-3 pe-[calc(0.75rem+var(--floating-inspector-inset,0px))] text-xs whitespace-nowrap text-muted-foreground tabular-nums",
        OVERFLOW_FADE_X,
      )}
    >
      <div
        data-table-pending={pending || loading || failed ? "" : undefined}
        className="flex min-w-0 items-center gap-x-3.5"
      >
        <output className="font-mono font-semibold text-foreground-strong">
          {shownCount.current ?? "…"}
        </output>
        {partlyLoaded ? (
          <span data-table-loaded="">
            <span className="font-mono text-foreground">
              {formatCount(loadedRows)}
            </span>{" "}
            loaded
          </span>
        ) : null}
        {money.map((total) => (
          <span key={total.columnId} className="inline-flex items-center gap-1">
            {total.kind === "avg" ? <span>avg</span> : null}
            <strong className="font-mono font-semibold text-foreground-strong">
              <CurrencyValue
                value={total.value}
                interactive={false}
                tone={false}
              />
            </strong>
            {total.label}
            {total.partial ? " (loaded)" : ""}
          </span>
        ))}
      </div>
      {children ? (
        <>
          <span aria-hidden="true" className="has-[+_:empty]:hidden">
            ·
          </span>
          {children}
        </>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-x-3">
        {pagination}
      </div>
    </div>
  );
}

// SAFETY: memo forwards these props unchanged, including their row type.
export const TableFooterBar = memo(
  TableFooterBarImpl,
) as typeof TableFooterBarImpl;
