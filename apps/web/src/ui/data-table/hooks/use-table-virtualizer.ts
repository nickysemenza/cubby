import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
  type VirtualItem,
} from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { sectionHeaderHeight } from "../section-header";
import type { GroupColumnTotal } from "../use-grouped-list";

/**
 * Interleaved header/row item produced by `useDesktopGroupedRows`. Duplicated
 * structurally (not imported) so the index-math helpers below stay free of any
 * `~/` alias imports and can be unit-tested in the alias-free vitest project.
 */
type GroupedItem =
  | {
      kind: "header";
      key: string;
      title: string;
      labelContent?: ReactNode;
      count: number;
      depth?: number;
      collapsed?: boolean;
      onToggle?: () => void;
      onFilter?: () => void;
      onExclude?: () => void;
      excludeReason?: string;
      aside?: ReactNode;
      actions?: ReactNode;
      columnTotals?: readonly GroupColumnTotal[];
    }
  | {
      kind: "row";
      rowIndex: number;
      groupRowIndex: number;
      occurrenceKey?: string;
    }
  /** An expanded row's full-width detail, directly after its row. */
  | { kind: "detail"; rowIndex: number; occurrenceKey?: string }
  /** A section's add row, directly under its header. */
  | { kind: "add"; key: string; content: ReactNode };

/** First estimate for a row detail; the rendered element is then measured. */
const ROW_DETAIL_ESTIMATE = 160;
const TABLE_OVERSCAN = 4;

/**
 * What `virtualRow.index` points at, given the grouped/flat index space.
 *
 *  - flat: the virtualizer counts data rows, so the index *is* the row index.
 *  - grouped: the virtualizer counts interleaved header+row items, so a virtual
 *    index resolves to either a section header or a flat row index.
 *
 * Pure (no React, no aliases) so the grouped-vs-flat mapping can be tested in
 * isolation.
 */
type ResolvedVirtualIndex =
  | {
      kind: "header";
      key: string;
      title: string;
      labelContent?: ReactNode;
      count: number;
      depth?: number;
      collapsed?: boolean;
      onToggle?: () => void;
      onFilter?: () => void;
      onExclude?: () => void;
      excludeReason?: string;
      aside?: ReactNode;
      actions?: ReactNode;
      columnTotals?: readonly GroupColumnTotal[];
    }
  /** groupRowIndex present only in grouped mode (position within the group). */
  | {
      kind: "row";
      rowIndex: number;
      groupRowIndex?: number;
      occurrenceKey?: string;
    }
  | { kind: "detail"; rowIndex: number; occurrenceKey?: string }
  | { kind: "add"; key: string; content: ReactNode }
  | { kind: "sentinel" };

/**
 * Resolve a virtualizer index to its render target. When `groupedItems` is null
 * the index space is the flat rows array (index === rowIndex). When grouped, the
 * index space is the interleaved items array, which may land on a header.
 */
function resolveVirtualIndex(
  index: number,
  groupedItems: GroupedItem[] | null,
  trailingSentinel = false,
  rowCount = 0,
): ResolvedVirtualIndex {
  const count = groupedItems ? groupedItems.length : rowCount;
  if (trailingSentinel && index === count) {
    return { kind: "sentinel" };
  }
  if (!groupedItems) {
    return { kind: "row", rowIndex: index };
  }
  // index is bounded by the virtualizer count (= groupedItems.length)
  const item = groupedItems[index]!;
  return item;
}

/**
 * Map a flat data-row index to its position in the virtualizer's index space.
 * Flat lists map 1:1; grouped lists must skip past interleaved section headers.
 * Returns -1 when the row isn't present (mirrors `Array.findIndex`).
 */
function flatRowToVirtualIndex(
  rowIndex: number,
  groupedItems: GroupedItem[] | null,
): number {
  if (!groupedItems) return rowIndex;
  return groupedItems.findIndex(
    (it) => it.kind === "row" && it.rowIndex === rowIndex,
  );
}

/** The last section header at or above the first visible index. */
export function stickyHeaderIndex(
  headerIndexes: readonly number[],
  startIndex: number,
): number | null {
  let sticky: number | null = null;
  for (const index of headerIndexes) {
    if (index > startIndex) break;
    sticky = index;
  }
  return sticky;
}

/** Stable virtualizer key for a row, group header, or infinite sentinel. */
function tableVirtualItemKey(
  index: number,
  rowKeys: string[],
  groupedItems: GroupedItem[] | null,
  trailingSentinel = false,
): string {
  const baseCount = groupedItems ? groupedItems.length : rowKeys.length;
  if (trailingSentinel && index === baseCount) return "sentinel:infinite";
  if (groupedItems) {
    const item = groupedItems[index];
    if (!item) return `missing:${index}`;
    if (item.kind === "header") return `group:${item.key ?? item.title}`;
    if (item.kind === "add") return `add:${item.key}`;
    if (item.kind === "detail")
      return `detail:${item.occurrenceKey ?? rowKeys[item.rowIndex] ?? item.rowIndex}`;
    return `row:${item.occurrenceKey ?? rowKeys[item.rowIndex] ?? item.rowIndex}`;
  }
  return `row:${rowKeys[index] ?? index}`;
}

interface UseTableVirtualizerArgs {
  /** Number of data rows (flat list length). */
  rowCount: number;
  /** Stable TanStack row ids in flat row order. */
  rowKeys: string[];
  /** Interleaved header+row items when grouping is active, else null. */
  groupedItems: GroupedItem[] | null;
  /** Per-row height from the active density config. */
  rowHeight: number;
  /** Disable measurement/virtualization on mobile (renders a different view). */
  isMobile: boolean;
  /** Add one virtual trailing row for infinite-scroll loading/status. */
  trailingSentinel?: boolean;
  /**
   * Scroll offset to start the pane at, from the router's scroll-restoration
   * cache. Read by the caller (which owns the router coupling) so this hook
   * stays testable without a router; see useDataTableController.
   */
  initialOffset?: number;
  /** Stable occurrence key of the row owning an open inline editor. */
  retainedItemKey?: string | null;
}

interface UseTableVirtualizerResult {
  /** The scroll pane the virtualizer measures and the rows scroll inside. */
  tableContainerRef: React.RefObject<HTMLDivElement | null>;
  /** The bordered wrapper the pane is bounded inside. */
  paneWrapperRef: React.RefObject<HTMLDivElement | null>;
  /**
   * Pixel ceiling for the pane so it ends at the bottom of the viewport, or
   * null before the first measurement (and on mobile).
   */
  paneMaxHeight: number | null;
  /** Rows that fit in the pane's measured height. */
  paneRows: number;
  /** Current pane offset, including restored navigation position. */
  scrollOffset: number;
  /** Size of the index space: rows plus any interleaved group headers. */
  virtualRowCount: number;
  virtualRows: VirtualItem[];
  /** End of the normal rendered range, excluding manually retained items. */
  lastRangeIndex: number;
  /** Total scroll height the spacer rows must fill. */
  totalSize: number;
  /** Resolve a `virtualRow.index` to its render target (header or flat row). */
  resolveIndex: (index: number) => ResolvedVirtualIndex;
  /** Map a flat row index into the virtualizer index space (-1 if absent). */
  flatRowToVirtualIndex: (rowIndex: number) => number;
  /**
   * The section header pinned above the visible rows, or null. It stays in
   * `virtualRows` after scrolling out of range so it can stick.
   */
  stickyIndex: number | null;
  /** Scroll a virtualizer index into view. */
  scrollToIndex: (index: number, options?: { align?: "auto" }) => void;
  /** Ref for a variable-height item (a row detail); needs `data-index`. */
  measureElement: (element: Element | null) => void;
}

/**
 * Owns the virtualizer setup for the desktop data table: pane/toolbar refs,
 * toolbar-height measurement, the virtualizer instance, and the grouped-vs-flat
 * index math.
 *
 * The rows scroll inside the table's own pane, not the window. That is what
 * lets the column header stay put on a HORIZONTAL scroll (a window-scrolled
 * table drags the whole page sideways, taking the nav rail and header with it)
 * — and it also removes the document-offset bookkeeping window virtualization
 * needs, since the pane's own scrollTop is already the right origin.
 */
export function useTableVirtualizer({
  rowCount,
  rowKeys,
  groupedItems,
  rowHeight,
  isMobile,
  trailingSentinel = false,
  initialOffset = 0,
  retainedItemKey = null,
}: UseTableVirtualizerArgs): UseTableVirtualizerResult {
  const tableContainerRef = useRef<HTMLDivElement>(null);

  // The pane is bounded to whatever is left of the viewport beneath it, so the
  // rows scroll inside the table instead of the page. Measured from the
  // wrapper's own top rather than a hardcoded chrome height, because the page
  // header above it differs per route. No scroll listener is needed: once the
  // pane fits the viewport the page itself stops scrolling, so this offset only
  // moves on resize.
  const paneWrapperRef = useRef<HTMLDivElement>(null);
  const [paneMaxHeight, setPaneMaxHeight] = useState<number | null>(null);

  useEffect(() => {
    if (isMobile) return;
    const el = paneWrapperRef.current;
    if (!el) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      // A floor keeps the table usable on a short viewport (or a tall page
      // header) instead of collapsing to a couple of rows.
      setPaneMaxHeight(Math.max(320, Math.round(window.innerHeight - top - 8)));
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      ro.disconnect();
    };
  }, [isMobile]);

  // Always virtualize for consistent rendering
  const baseCount = groupedItems ? groupedItems.length : rowCount;
  const virtualizerCount = baseCount + (trailingSentinel ? 1 : 0);
  const getItemKey = useCallback(
    (index: number) =>
      tableVirtualItemKey(index, rowKeys, groupedItems, trailingSentinel),
    [groupedItems, rowKeys, trailingSentinel],
  );
  const headerIndexes = useMemo(
    () =>
      groupedItems
        ? groupedItems.flatMap((item, index) =>
            item.kind === "header" ? [index] : [],
          )
        : [],
    [groupedItems],
  );
  const retainedIndex = useMemo(() => {
    if (retainedItemKey === null) return -1;
    for (let index = 0; index < baseCount; index++) {
      if (getItemKey(index) === retainedItemKey) return index;
    }
    return -1;
  }, [baseCount, getItemKey, retainedItemKey]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const sticky = stickyHeaderIndex(headerIndexes, range.startIndex);
      const indexes = defaultRangeExtractor(range);
      if (sticky !== null && !indexes.includes(sticky)) indexes.push(sticky);
      // Drafts live in the row component, including its portaled editor.
      if (retainedIndex >= 0 && !indexes.includes(retainedIndex))
        indexes.push(retainedIndex);
      return indexes.sort((a, b) => a - b);
    },
    [headerIndexes, retainedIndex],
  );
  const rowVirtualizer = useVirtualizer({
    getScrollElement: () => tableContainerRef.current,
    // The router restores a tracked element's scrollTop on `onRendered`, which
    // lands before the virtualizer has measured — on a virtualized pane that
    // clamps to 0 because totalSize is still tiny. Seeding the offset here
    // renders the right window of rows on the first pass instead.
    initialOffset: isMobile ? 0 : initialOffset,
    count: virtualizerCount,
    getItemKey,
    estimateSize: (index) => {
      if (trailingSentinel && index === baseCount) {
        return rowHeight;
      }
      const kind = groupedItems?.[index]?.kind;
      if (kind === "header") return sectionHeaderHeight();
      if (kind === "detail") return ROW_DETAIL_ESTIMATE;
      return rowHeight;
    },
    // Keep a bounded runway without mounting a pane-sized buffer of cells.
    overscan: TABLE_OVERSCAN,
    rangeExtractor,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalSize = rowVirtualizer.getTotalSize();

  // `initialOffset` only seeds the virtualizer. The pane itself can reach that
  // offset only once enough rows exist — until then the browser clamps it, and
  // a pane at 0 with a virtualizer at the restored offset renders blank. Apply
  // the offset to the pane as soon as it fits; a person scrolling first wins.
  const pendingRestore = useRef(isMobile ? 0 : initialOffset);
  useEffect(() => {
    const pane = tableContainerRef.current;
    if (!pane || pendingRestore.current <= 0) return;
    const cancel = () => {
      pendingRestore.current = 0;
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const event of events)
      pane.addEventListener(event, cancel, { once: true, passive: true });
    return () => {
      for (const event of events) pane.removeEventListener(event, cancel);
    };
  }, []);
  useLayoutEffect(() => {
    const pane = tableContainerRef.current;
    const target = pendingRestore.current;
    if (!pane || target <= 0) return;
    if (pane.scrollHeight - pane.clientHeight < target) return;
    pendingRestore.current = 0;
    pane.scrollTop = target;
  }, [totalSize]);

  return {
    tableContainerRef,
    paneWrapperRef,
    paneMaxHeight,
    // Virtual-core seeds an unmeasured rect with zero. Estimate paging until
    // a pane attaches, then honor measured zero-height (hidden) panes too.
    paneRows: Math.ceil(
      (rowVirtualizer.scrollElement
        ? (rowVirtualizer.scrollRect?.height ?? 0)
        : (globalThis.window?.innerHeight ?? 800) * 0.6) / rowHeight,
    ),
    // Keep virtual-core's seeded offset, not the pane's clamped scrollTop:
    // pending restoration still needs to admit pages before the offset fits.
    scrollOffset: rowVirtualizer.scrollOffset ?? initialOffset,
    virtualRowCount: baseCount,
    virtualRows,
    lastRangeIndex: rowVirtualizer.range
      ? (defaultRangeExtractor({
          ...rowVirtualizer.range,
          count: rowVirtualizer.options.count,
          overscan: rowVirtualizer.options.overscan,
        }).at(-1) ?? -1)
      : -1,
    totalSize,
    resolveIndex: (index) =>
      resolveVirtualIndex(index, groupedItems, trailingSentinel, rowCount),
    flatRowToVirtualIndex: (rowIndex) =>
      flatRowToVirtualIndex(rowIndex, groupedItems),
    stickyIndex: rowVirtualizer.range
      ? stickyHeaderIndex(headerIndexes, rowVirtualizer.range.startIndex)
      : null,
    scrollToIndex: (index, options) =>
      rowVirtualizer.scrollToIndex(index, options),
    measureElement: rowVirtualizer.measureElement,
  };
}
