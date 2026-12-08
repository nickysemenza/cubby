import { type RefObject, useEffect } from "react";

/**
 * Fades whichever edge of a horizontal scroller still has content past it,
 * so a row of tabs or chips that overflows reads as scrollable rather than
 * cut off. Pair the ref with `OVERFLOW_FADE_X`; the hook only toggles
 * `data-fade-start` / `data-fade-end`, so scrolling never re-renders.
 */
export function useOverflowFade(scroller: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const max = element.scrollWidth - element.clientWidth;
      const offset = Math.abs(element.scrollLeft);
      element.toggleAttribute("data-fade-start", offset > 1);
      element.toggleAttribute("data-fade-end", offset < max - 1);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    element.addEventListener("scroll", schedule, { passive: true });
    // Without ResizeObserver (jsdom), the cue still follows scrolling.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(element);
    for (const child of element.children) observer?.observe(child);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", schedule);
      observer?.disconnect();
    };
  }, [scroller]);
}

/** The edge masks `useOverflowFade` turns on: 24px fades, start and end. */
export const OVERFLOW_FADE_X =
  "[--fade-x:24px] data-[fade-end]:[mask-image:linear-gradient(to_right,black_calc(100%-var(--fade-x)),transparent)] data-[fade-start]:[mask-image:linear-gradient(to_left,black_calc(100%-var(--fade-x)),transparent)] data-[fade-start]:data-[fade-end]:[mask-image:linear-gradient(to_right,transparent,black_var(--fade-x),black_calc(100%-var(--fade-x)),transparent)]";
