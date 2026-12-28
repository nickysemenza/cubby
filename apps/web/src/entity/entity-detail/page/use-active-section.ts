import { type RefObject, useEffect, useState } from "react";

import { useHydrated } from "~/lib/hooks/use-hydrated";

/**
 * The section the reading line is in: of those sharing the lowest top above
 * the line, prefer the first still running past it.
 */
function currentAtLine(targets: readonly HTMLElement[], line: number) {
  const above = targets
    .map((target) => ({ target, rect: target.getBoundingClientRect() }))
    .filter(({ rect }) => rect.top <= line);
  const lowest = Math.max(...above.map(({ rect }) => rect.top));
  const sharing = above.filter(({ rect }) => lowest - rect.top <= 1);
  return (
    sharing.find(({ rect }) => rect.bottom > line)?.target ?? sharing[0]?.target
  );
}

/** The section at the reading line of `body`, tracked while the page scrolls. */
export function useActiveSection(body: RefObject<HTMLElement | null>) {
  const hydrated = useHydrated();
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  useEffect(() => {
    const region = body.current;
    if (!region || !hydrated) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const targets = Array.from(
        region.querySelectorAll<HTMLElement>(
          "[data-detail-section]:not([hidden])",
        ),
      );
      const top = targets[0]
        ? parseFloat(getComputedStyle(targets[0]).scrollMarginTop) || 88
        : 88;
      // Only a page scrolled to its end is at its last section; one that fits
      // the window is still at its first.
      const scrolled =
        targets[0] !== undefined &&
        targets[0].getBoundingClientRect().top < top - 1;
      const current =
        scrolled &&
        region.getBoundingClientRect().bottom <= window.innerHeight + 1
          ? targets.at(-1)
          : (currentAtLine(targets, top + 1) ?? targets[0]);
      if (current) setActiveId(current.id);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    document.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", schedule);
    return () => {
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [body, hydrated]);
  return [activeId, setActiveId] as const;
}
