import { useEffect, useState } from "react";

/** The authenticated shell publishes visible bounds for portalled phone sheets. */
export function useAppViewportBounds() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const style = document.documentElement.style;
    let frame = 0;
    const update = () => {
      frame = 0;
      style.setProperty("--app-viewport-height", `${viewport.height}px`);
      style.setProperty(
        "--app-viewport-bottom",
        `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`,
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    viewport.addEventListener("resize", schedule, { passive: true });
    viewport.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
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

    let frame = 0;
    const update = () => {
      frame = 0;
      setOpen(
        detectSoftwareKeyboard(
          window.innerHeight,
          viewport.height,
          viewport.offsetTop,
        ),
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    viewport.addEventListener("resize", schedule, { passive: true });
    viewport.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
    };
  }, []);

  return open;
}
