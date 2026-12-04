import { useEffect } from "react";

import type { InfiniteScrollControls } from "../../entity/hooks/use-infinite-table-list";

/**
 * Whether an infinite list should request its next page now. Driven by the
 * virtualizer's visible range on every change, not by an IntersectionObserver
 * on a sentinel: the observer fired only ~600px before the end (a visible stall
 * at each page boundary) and only on intersection *changes*, so a
 * state flip while the sentinel was already in view never fetched.
 *
 * Runway is three panes of rows, with a 60-row floor so fast desktop flicks
 * prefetch well ahead of the bottom edge.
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
  isFetchNextPageError,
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
  isFetchNextPageError: boolean;
  isTransitioning: boolean;
}): boolean {
  if (
    !hasNextPage ||
    isFetchingNextPage ||
    isFetchNextPageError ||
    isTransitioning ||
    rowCount === 0
  )
    return false;
  // Fill an undersized pane or a thin below-the-fold buffer (< 1.5 screens),
  // while leaving a full multi-screen opening viewport quiet until scrolled.
  if (scrollOffset <= 0) return paneHeight > 0 && totalSize <= paneHeight * 1.5;
  const runway = Math.max(60, visibleRows * 3);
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
      isFetchNextPageError: infiniteScroll.isFetchNextPageError ?? false,
      isTransitioning: infiniteScroll.isTransitioning,
    });
  const fetchNextPage = infiniteScroll?.fetchNextPage;
  useEffect(() => {
    if (prefetch) void fetchNextPage?.();
  }, [prefetch, rowCount, fetchNextPage]);
}
