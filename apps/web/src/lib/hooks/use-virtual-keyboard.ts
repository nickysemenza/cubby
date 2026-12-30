import { useEffect, useState } from "react";

function subscribeToViewport(
  viewport: VisualViewport,
  update: () => void,
  includeWindowResize = false,
) {
  let frame = 0;
  const schedule = () => {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    }
  };
  update();
  viewport.addEventListener("resize", schedule, { passive: true });
  viewport.addEventListener("scroll", schedule, { passive: true });
  if (includeWindowResize) {
    window.addEventListener("resize", schedule, { passive: true });
  }
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    if (includeWindowResize) window.removeEventListener("resize", schedule);
  };
}

/** The authenticated shell publishes visible bounds for portalled phone sheets. */
export function useAppViewportBounds() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const style = document.documentElement.style;
    const unsubscribe = subscribeToViewport(
      viewport,
      () => {
        style.setProperty("--app-viewport-height", `${viewport.height}px`);
        style.setProperty(
          "--app-viewport-bottom",
          `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`,
        );
      },
      true,
    );
    return () => {
      unsubscribe();
      style.removeProperty("--app-viewport-height");
      style.removeProperty("--app-viewport-bottom");
    };
  }, []);
}

function detectSoftwareKeyboard(
  layoutHeight: number,
  viewportHeight: number,
  viewportOffsetTop = 0,
) {
  const occluded = layoutHeight - viewportHeight - viewportOffsetTop;
  return occluded > 120 && viewportHeight / layoutHeight < 0.8;
}

/** iOS does not expose keyboard state; visualViewport is the stable signal. */
export function useVirtualKeyboard() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    return subscribeToViewport(viewport, () => {
      setOpen(
        detectSoftwareKeyboard(
          window.innerHeight,
          viewport.height,
          viewport.offsetTop,
        ),
      );
    });
  }, []);

  return open;
}
