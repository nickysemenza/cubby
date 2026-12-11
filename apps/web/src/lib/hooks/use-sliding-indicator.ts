import { useLayoutEffect, useRef } from "react";

interface SlidingIndicatorOptions {
  /** Scrolls the active entry into view when `activeKey` changes (horizontal tab bars). */
  scrollActiveIntoView?: boolean;
}

/**
 * Places one indicator element under the container's `[data-indicator-active]`
 * descendant, so a current marker travels instead of jumping between entries.
 * The first placement waits for a frame before arming the transition, or the
 * indicator would fly in from the container's corner on mount.
 *
 * Uses explicit width + translateX (never `scaleX` on a `1px` box) so
 * non-integer DPR / browser zoom cannot amplify subpixel rounding into an
 * overrun. Watches container resizes, active-tab resizes, async child/badge
 * mutations and font loads so dynamic adornments never strand the bar.
 */
export function useSlidingIndicator<Container extends HTMLElement>(
  activeKey: string | undefined,
  options?: SlidingIndicatorOptions,
) {
  const scrollActiveIntoView = options?.scrollActiveIntoView ?? false;
  const containerRef = useRef<Container>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    if (!container || !indicator) return;
    let stopped = false;
    const place = () => {
      if (stopped) return;
      const active = container.querySelector<HTMLElement>(
        "[data-indicator-active]",
      );
      indicator.hidden = !active;
      if (!active) return;
      const box = container.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      indicator.style.setProperty(
        "--indicator-x",
        `${rect.left - box.left + container.scrollLeft}px`,
      );
      indicator.style.setProperty(
        "--indicator-y",
        `${rect.top - box.top + container.scrollTop}px`,
      );
      indicator.style.setProperty("--indicator-w", `${rect.width}px`);
      indicator.style.setProperty("--indicator-h", `${rect.height}px`);
    };
    place();
    if (scrollActiveIntoView) {
      container
        .querySelector("[data-indicator-active]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    const frame = requestAnimationFrame(() => {
      if (!stopped) indicator.dataset.armed = "";
    });
    const resizeObserver =
      "ResizeObserver" in window ? new ResizeObserver(place) : null;
    resizeObserver?.observe(container);
    const active = container.querySelector<HTMLElement>(
      "[data-indicator-active]",
    );
    if (active) resizeObserver?.observe(active);
    const mutationObserver =
      "MutationObserver" in window
        ? new MutationObserver((mutations) => {
            const relevant = mutations.some(
              (mutation) => mutation.target !== indicator,
            );
            if (relevant) place();
          })
        : null;
    mutationObserver?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    void document.fonts?.ready.then(place);
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [activeKey, scrollActiveIntoView]);
  return { containerRef, indicatorRef };
}
