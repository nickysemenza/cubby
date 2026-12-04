import { useEffect } from "react";

import type { InfiniteScrollControls } from "../../entity/hooks/use-infinite-table-list";

/**
 * Whether an infinite list should request its next page now. Driven by the
 * virtualizer's visible range on every change, not by an IntersectionObserver
 * on a sentinel: the observer fired only ~600px before the end (a visible stall
 * at each page boundary) and only on intersection *changes*, so a
 * state flip while the sentinel was already in view never fetched.
 *
 * Runway is two panes of rows, with a 30-row floor.
 */
function shouldPrefetchNextPage({
  lastVisibleIndex,
  rowCount,
  visibleRows,
  totalSize,
  paneHeight,
  scrollOffset,
  hasNextPage,
  isFetchingNextPage,
  isTransitioning,
}: {
  lastVisibleIndex: number;
  rowCount: number;
  visibleRows: number;
  totalSize: number;
  paneHeight: number;
  scrollOffset: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isTransitioning: boolean;
}): boolean {
  if (!hasNextPage || isFetchingNextPage || isTransitioning || rowCount === 0)
    return false;
  // Fill an undersized pane, but leave a full opening viewport quiet. Starting
  // the runway on mount competes with primary paint and can drain several pages
  // before a person scrolls; a restored offset still counts as scroll demand.
  if (scrollOffset <= 0) return paneHeight > 0 && totalSize <= paneHeight;
  const runway = Math.max(30, visibleRows * 2);
  return lastVisibleIndex >= rowCount - runway;
}

/** Request the next page whenever the visible range nears the end. */
export function useInfinitePrefetch({
  infiniteScroll,
  lastVisibleIndex,
  rowCount,
  visibleRows,
  totalSize,
  paneHeight,
  scrollOffset,
}: {
  infiniteScroll?: InfiniteScrollControls;
  lastVisibleIndex: number;
  /** Size of the virtualizer's index space (rows plus group headers). */
  rowCount: number;
  visibleRows: number;
  totalSize: number;
  paneHeight: number;
  scrollOffset: number;
}) {
  const prefetch =
    infiniteScroll != null &&
    shouldPrefetchNextPage({
      lastVisibleIndex,
      rowCount,
      visibleRows,
      totalSize,
      paneHeight,
      scrollOffset,
      hasNextPage: infiniteScroll.hasNextPage,
      isFetchingNextPage: infiniteScroll.isFetchingNextPage,
      isTransitioning: infiniteScroll.isTransitioning,
    });
  const fetchNextPage = infiniteScroll?.fetchNextPage;
  useEffect(() => {
    if (prefetch) void fetchNextPage?.();
  }, [prefetch, rowCount, fetchNextPage]);
}
