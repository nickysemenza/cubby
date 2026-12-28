import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import {
  observeElementOffset,
  useVirtualizer,
  type Range,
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

import { useHydrated } from "~/lib/hooks/use-hydrated";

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
      icon?: CrossPlatformIconName;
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
/** Idle overscan per side so the first frame of a flick in either direction has buffer. */
const IDLE_RUNWAY_PX = 352;
/** Forward overscan while scrolling so fast trackpad momentum stays inside mounted rows. */
const FORWARD_RUNWAY_PX = 528;
/** Trailing buffer behind the scroll direction; keeps total mounted rows constant on reversal. */
const TRAILING_RUNWAY_PX = 176;
/** Height of the bottom infinite-scroll status row plus four skeleton rows. */
export const INFINITE_SENTINEL_ROWS = 5;

/**
 * The viewport height the server lays the first rows out for. Neither the
 * server nor the hydrating render has measured anything, so both seed this and
 * emit the same rows; the measured pane or window takes over after mount. The
 * desktop pane takes the CSS `60vh` bound of it.
 */
const FIRST_PAINT_HEIGHT = 1000;
const FIRST_PAINT_PANE = { width: 0, height: FIRST_PAINT_HEIGHT * 0.6 };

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
      icon?: CrossPlatformIconName;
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
function stickyHeaderIndex(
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

/**
 * A hidden pane reads as scrolled to 0, and the browser puts its offset back
 * without a scroll event when it shows again. Keep the last offset meanwhile,
 * or the returning pane shows a blank gap where its rows were.
 */
const observeShownOffset: typeof observeElementOffset = (instance, report) =>
  observeElementOffset(instance, (offset, isScrolling) =>
    report(
      instance.scrollElement?.clientHeight
        ? offset
        : (instance.scrollOffset ?? offset),
      isScrolling,
    ),
  );

interface UseTableVirtualizerArgs {
  tableContainerRef: React.RefObject<HTMLDivElement | null>;
  /** Number of data rows (flat list length). */
  rowCount: number;
  /** Stable TanStack row ids in flat row order. */
  rowKeys: string[];
  /** Interleaved header+row items when grouping is active, else null. */
  groupedItems: GroupedItem[] | null;
  /** Per-row height from the active density config. */
  rowHeight: number;
  /**
   * A section header band's fixed height, including its hairline.
   */
  headerHeight: number;
  /** Add one virtual trailing row for infinite-scroll loading/status. */
  trailingSentinel?: boolean;
  /**
   * Scroll offset to start the pane at, from the router's scroll-restoration
   * cache. Read by the caller (which owns the router coupling) so this hook
   * stays testable without a router.
   */
  initialOffset?: number;
  /** Stable occurrence key of the row owning an open inline editor. */
  retainedItemKey?: string | null;
}

/**
 * Applies a restored scroll offset to a virtualized scroller and returns the
 * offset still pending (0 once applied). `initialOffset` only seeds the
 * virtualizer, and a hydrating virtualizer lays rows out from estimates;
 * attaching (again when a Suspense reveal re-runs layout effects) writes its
 * own offset, corrected for measured rows, to the scroller. The saved offset
 * was measured, so it is written back. The scroller reaches it only once
 * enough rows exist, so until then it holds its end, where the rendered range
 * keeps asking for pages, and paging reads the returned target. The target is
 * held until the virtualizer reads it back; a person scrolling first wins.
 */
function useScrollRestore(
  virtualizer: { scrollOffset: number | null; getTotalSize: () => number },
  offset: number,
  getScroller: () => HTMLElement | Window | null,
): number {
  const [pending, setPending] = useState(offset);
  const virtualOffset = virtualizer.scrollOffset;
  const totalSize = virtualizer.getTotalSize();
  useEffect(() => {
    const scroller = getScroller();
    if (!scroller || pending <= 0) return;
    const cancel = () => setPending(0);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const event of events)
      scroller.addEventListener(event, cancel, { once: true, passive: true });
    return () => {
      for (const event of events) scroller.removeEventListener(event, cancel);
    };
    // oxlint-disable-next-line react/exhaustive-deps -- Armed once for the mount's restore.
  }, []);
  useLayoutEffect(() => {
    const scroller = getScroller();
    if (!scroller || pending <= 0) return;
    const room =
      "scrollHeight" in scroller
        ? scroller.scrollHeight - scroller.clientHeight
        : scroller.document.documentElement.scrollHeight - scroller.innerHeight;
    scroller.scrollTo({ top: Math.min(pending, room) });
    if (room >= pending && Math.abs((virtualOffset ?? 0) - pending) < 1.5)
      setPending(0);
    // oxlint-disable-next-line react/exhaustive-deps -- Re-checked as rows land and as the virtualizer reads its offset.
  }, [pending, totalSize, virtualOffset]);
  return pending;
}

/**
 * Virtualizes the table body in the controller's scroll pane.
 *
 * The rows scroll inside the table's own pane, not the window. That is what
 * lets the column header stay put on a HORIZONTAL scroll (a window-scrolled
 * table drags the whole page sideways, taking the nav rail and header with it)
 * — and it also removes the document-offset bookkeeping window virtualization
 * needs, since the pane's own scrollTop is already the right origin.
 */
export function useTableVirtualizer({
  tableContainerRef,
  rowCount,
  rowKeys,
  groupedItems,
  rowHeight,
  headerHeight,
  trailingSentinel = false,
  initialOffset = 0,
  retainedItemKey = null,
}: UseTableVirtualizerArgs) {
  const hydrated = useHydrated();

  // Always virtualize for consistent rendering
  const baseCount = groupedItems ? groupedItems.length : rowCount;
  const virtualizerCount = baseCount + (trailingSentinel ? 1 : 0);
  const getItemKey = useCallback(
    (index: number) =>
      tableVirtualItemKey(index, rowKeys, groupedItems, trailingSentinel),
    // The virtualizer caches its layout by key resolver. Rebuild the fixed
    // estimates on density changes while preserving measured detail rows.
    // oxlint-disable-next-line react/exhaustive-deps -- geometry invalidates the item layout
    [groupedItems, rowKeys, trailingSentinel, rowHeight, headerHeight],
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
  const lastRangeStartRef = useRef<number | null>(null);
  const scrollDirectionRef = useRef<"forward" | "backward" | null>(null);
  const idleOverscan = Math.max(
    8,
    Math.min(16, Math.ceil(IDLE_RUNWAY_PX / Math.max(1, rowHeight))),
  );
  const forwardOverscan = Math.max(
    12,
    Math.min(24, Math.ceil(FORWARD_RUNWAY_PX / Math.max(1, rowHeight))),
  );
  const trailingOverscan = Math.max(
    4,
    Math.min(8, Math.ceil(TRAILING_RUNWAY_PX / Math.max(1, rowHeight))),
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const previousStart = lastRangeStartRef.current;
      if (previousStart !== null && range.startIndex !== previousStart) {
        scrollDirectionRef.current =
          range.startIndex > previousStart ? "forward" : "backward";
      }
      lastRangeStartRef.current = range.startIndex;
      const direction = scrollDirectionRef.current;
      // SSR and the hydrating pass cannot scroll yet (the document is inert)
      // and off-screen runway rows are clipped by the 60vh pane. Emit only the
      // visible first-screen rows until hydration completes, then attach the
      // full scroll runway.
      const before = !hydrated
        ? 0
        : direction === "forward"
          ? trailingOverscan
          : direction === "backward"
            ? forwardOverscan
            : idleOverscan;
      const after = !hydrated
        ? 0
        : direction === "forward"
          ? forwardOverscan
          : direction === "backward"
            ? trailingOverscan
            : idleOverscan;
      const start = Math.max(range.startIndex - before, 0);
      const end = Math.min(range.endIndex + after, range.count - 1);
      const indexes: number[] = [];
      for (let index = start; index <= end; index++) indexes.push(index);
      const sticky = stickyHeaderIndex(headerIndexes, range.startIndex);
      if (sticky !== null && !indexes.includes(sticky)) indexes.push(sticky);
      // Drafts live in the row component, including its portaled editor.
      if (retainedIndex >= 0 && !indexes.includes(retainedIndex))
        indexes.push(retainedIndex);
      return indexes.sort((a, b) => a - b);
    },
    [
      forwardOverscan,
      headerIndexes,
      hydrated,
      idleOverscan,
      retainedIndex,
      trailingOverscan,
    ],
  );
  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual's `useVirtualizer` returns a mutable instance by design
  const rowVirtualizer = useVirtualizer<HTMLDivElement, Element>({
    useFlushSync: true,
    onChange: ({ scrollElement, isScrolling }) => {
      if (!isScrolling) scrollDirectionRef.current = null;
      if (scrollElement?.hasAttribute("data-table-scrolling") !== isScrolling)
        scrollElement?.toggleAttribute("data-table-scrolling", isScrolling);
    },
    getScrollElement: () => tableContainerRef.current,
    observeElementOffset: observeShownOffset,
    initialRect: FIRST_PAINT_PANE,
    // The router restores a tracked element's scrollTop on `onRendered`, which
    // lands before the virtualizer has measured — on a virtualized pane that
    // clamps to 0 because totalSize is still tiny. Seeding the offset here
    // renders the right window of rows on the first pass instead. A hydrating
    // pane starts where the server's rows do; `useScrollRestore` moves it.
    initialOffset: !hydrated ? 0 : initialOffset,
    count: virtualizerCount,
    getItemKey,
    estimateSize: (index) => {
      if (trailingSentinel && index === baseCount) {
        return rowHeight * INFINITE_SENTINEL_ROWS;
      }
      const kind = groupedItems?.[index]?.kind;
      if (kind === "header") return headerHeight;
      if (kind === "detail") return ROW_DETAIL_ESTIMATE;
      return rowHeight;
    },
    overscan: hydrated ? idleOverscan : 0,
    rangeExtractor,
  });

  useEffect(() => {
    const pane = tableContainerRef.current;
    return () => pane?.removeAttribute("data-table-scrolling");
  }, [tableContainerRef]);
  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalSize = rowVirtualizer.getTotalSize();

  const pendingOffset = useScrollRestore(
    rowVirtualizer,
    initialOffset,
    () => tableContainerRef.current,
  );
  const scrollOffset = rowVirtualizer.scrollOffset ?? 0;

  const paneHeight = rowVirtualizer.scrollElement
    ? (rowVirtualizer.scrollRect?.height ?? 0)
    : 0;
  const scrollToFlatRow = useCallback(
    (rowIndex: number) => {
      const index = flatRowToVirtualIndex(rowIndex, groupedItems);
      if (index >= 0) rowVirtualizer.scrollToIndex(index, { align: "auto" });
    },
    [groupedItems, rowVirtualizer],
  );

  return {
    paneHeight,
    paneRows: Math.ceil(paneHeight / rowHeight),
    pagingOffset: pendingOffset > 0 ? pendingOffset : scrollOffset,
    virtualRowCount: baseCount,
    virtualRows,
    lastVisibleIndex: rowVirtualizer.range?.endIndex ?? -1,
    totalSize,
    resolveIndex: (index: number) =>
      resolveVirtualIndex(index, groupedItems, trailingSentinel, rowCount),
    scrollToFlatRow,
    measureElement: rowVirtualizer.measureElement,
  };
}
