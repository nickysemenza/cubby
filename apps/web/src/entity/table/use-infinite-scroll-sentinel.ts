import { useEffect, useRef } from "react";

import type { InfiniteScrollControls } from "../hooks/use-infinite-table-list";

/**
 * Triggers next-page prefetch when a sentinel approaches the viewport.
 * Re-arms whenever `itemCount` or fetching state settles so a sentinel that
 * stays intersecting after a page lands chains seamlessly without re-scrolling.
 */
export function useInfiniteScrollSentinel(
  controls: InfiniteScrollControls | undefined,
  rootMargin = "900px",
  itemCount?: number,
) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const fetchNextPage = controls?.fetchNextPage;
  const hasNextPage = controls?.hasNextPage ?? false;
  const isFetchingNextPage = controls?.isFetchingNextPage ?? false;
  const isFetchNextPageError = controls?.isFetchNextPageError ?? false;
  const isTransitioning = controls?.isTransitioning ?? false;
  const intersectingRef = useRef(false);
  const canPrefetch =
    Boolean(controls) &&
    hasNextPage &&
    !isFetchingNextPage &&
    !isFetchNextPageError &&
    !isTransitioning;

  useEffect(() => {
    if (!controls) {
      intersectingRef.current = false;
      return;
    }
    const sentinel = sentinelRef.current;
    // jsdom has no observer; without one there is nothing to page on.
    if (!sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries[0]?.isIntersecting ?? false;
        intersectingRef.current = intersecting;
        if (intersecting && canPrefetch) {
          fetchNextPage?.();
        }
      },
      { rootMargin },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canPrefetch, controls, fetchNextPage, rootMargin]);

  // Chain immediately if the sentinel stayed in view while the last page landed.
  useEffect(() => {
    if (canPrefetch && intersectingRef.current) {
      fetchNextPage?.();
    }
  }, [canPrefetch, fetchNextPage, itemCount]);

  return sentinelRef;
}
