
import * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { useSyncExternalStore } from "react";

import { cn } from "cn";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";
import { Button } from "~/ui/primitives/button";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { Unfolded } from "~/ui/surfaces/disclosure";

function Sheet({ ...props }: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetOverlay({ className, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-foreground/20 backdrop-blur-[2px] transition-opacity duration-(--brand-motion-fast) ease-cozy data-ending-style:duration-(--brand-motion-exit) data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-opacity",
        className,
      )}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = "right",
  variant = "edge",
  showCloseButton = true,
  closeDisabled = false,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: "top" | "right" | "bottom" | "left";
  variant?: "edge" | "floating";
  showCloseButton?: boolean;
  closeDisabled?: boolean;
}) {
  return (
    <CellSurfaceProvider value="inline">
    <Unfolded value={false}>
    <SheetPrimitive.Portal data-slot="sheet-portal">
      <SheetOverlay />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        data-side={side}
        data-variant={variant}
        className={cn(
          popoverElevationClassName,
          "bg-sheet text-foreground fixed z-50 flex min-w-0 max-w-full flex-col overflow-x-clip overscroll-contain bg-clip-padding text-sm/relaxed outline-none",
          "transition-[opacity,transform,translate] duration-(--brand-motion-standard) ease-cozy data-ending-style:duration-(--brand-motion-exit) motion-reduce:transition-opacity",
          "data-starting-style:opacity-0 data-ending-style:opacity-0",
          "motion-safe:data-[side=right]:data-starting-style:translate-x-10 motion-safe:data-[side=right]:data-ending-style:translate-x-10",
          "motion-safe:data-[side=left]:data-starting-style:-translate-x-10 motion-safe:data-[side=left]:data-ending-style:-translate-x-10",
          "motion-safe:data-[side=top]:data-starting-style:-translate-y-10 motion-safe:data-[side=top]:data-ending-style:-translate-y-10",
          "motion-safe:data-[side=bottom]:data-starting-style:translate-y-10 motion-safe:data-[side=bottom]:data-ending-style:translate-y-10",
          "motion-reduce:data-starting-style:translate-0 motion-reduce:data-ending-style:translate-0",
          variant === "floating"
            ? "top-3 right-3 bottom-3 h-auto w-[44vw] max-w-[calc(100vw-1.5rem)] min-w-[min(22.5rem,calc(100vw-1.5rem))] overflow-hidden rounded-tray border border-hairline-strong max-md:inset-0 max-md:h-full max-md:w-screen max-md:max-w-none max-md:rounded-none max-md:border-0"
            : cn(
                "border-border",
                "data-[side=bottom]:inset-x-0 data-[side=bottom]:overflow-y-auto data-[side=bottom]:rounded-t-tray data-[side=bottom]:border-t data-[side=bottom]:pb-[env(safe-area-inset-bottom)]",
                "data-[side=bottom]:bottom-[var(--app-viewport-bottom,0px)] data-[side=bottom]:max-h-[calc(var(--app-viewport-height,100dvh)-env(safe-area-inset-top))]",
                "data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:overflow-y-auto data-[side=left]:border-r data-[side=left]:sm:max-w-sm",
                "data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:overflow-y-auto data-[side=right]:border-l data-[side=right]:sm:max-w-sm",
                "data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:overflow-y-auto data-[side=top]:rounded-b-tray data-[side=top]:border-b",
              ),
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            disabled={closeDisabled}
            render={
              <Button
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon-sm"
              />
            }
          >
            <CloseIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPrimitive.Portal>
    </Unfolded>
    </CellSurfaceProvider>
  );
}

export type SheetDetent = "short" | "medium" | "full";

const DETENTS: readonly SheetDetent[] = ["short", "medium", "full"];
const DETENT_LABELS: Record<SheetDetent, string> = {
  short: "Short",
  medium: "Medium",
  full: "Full",
};
/** The short detent shows a header and the first few rows. */
const SHORT_DETENT_PX = 240;
/** Room the full detent leaves above it, so the page still shows behind. */
const FULL_DETENT_GAP_PX = 16;
/** A flick this fast (px/ms) moves one detent whatever the distance. */
const FLICK_VELOCITY = 0.11;
const DRAG_SLOP_PX = 4;

function viewportHeight() {
  return globalThis.window?.visualViewport?.height ?? globalThis.window?.innerHeight ?? 800;
}
function subscribeViewport(onChange: () => void) {
  const target = globalThis.window?.visualViewport ?? globalThis.window;
  target?.addEventListener("resize", onChange);
  return () => target?.removeEventListener("resize", onChange);
}

/** The visible height of each detent at the current viewport height. */
export function useSheetDetentHeights(): Record<SheetDetent, number> {
  const viewport = useSyncExternalStore(subscribeViewport, viewportHeight, () => 800);
  const full = Math.round(viewport - FULL_DETENT_GAP_PX);
  return {
    short: Math.min(SHORT_DETENT_PX, Math.round(viewport * 0.4)),
    medium: Math.round(viewport * 0.55),
    full,
  };
}

/**
 * A non-modal bottom sheet with three detents for an inspector on a phone.
 * Short and medium leave the page behind it live (tap another row and the
 * sheet retargets); full lays a scrim over the page, and a tap on the scrim
 * returns to medium. Drag the grabber, or focus it and use the arrow keys;
 * a downward flick from short dismisses. Pair with `<Sheet modal={false}
 * disablePointerDismissal>`; the sheet never takes focus on open.
 */
function SheetDetentContent({
  className,
  children,
  detent,
  onDetentChange,
  onDismiss,
  style,
  ...props
}: Omit<SheetPrimitive.Popup.Props, "style"> & {
  detent: SheetDetent;
  onDetentChange: (detent: SheetDetent) => void;
  /** A drag or flick below the short detent. */
  onDismiss: () => void;
  style?: React.CSSProperties;
}) {
  const heights = useSheetDetentHeights();
  const [dragY, setDragY] = React.useState<number | null>(null);
  const drag = React.useRef<{
    pointerId: number;
    y: number;
    time: number;
    moved: boolean;
  } | null>(null);
  const height = heights[detent];
  // Dragging past the full detent meets increasing resistance.
  const visible = (dy: number) => {
    const raw = height - dy;
    return raw > heights.full ? heights.full + (raw - heights.full) * 0.2 : raw;
  };
  const shown = dragY === null ? height : visible(dragY);
  const index = DETENTS.indexOf(detent);
  const step = (direction: -1 | 1) => {
    const next = DETENTS[index + direction];
    if (next) onDetentChange(next);
  };
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      y: event.clientY,
      time: event.timeStamp,
      moved: false,
    };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return;
    const dy = event.clientY - start.y;
    if (!start.moved && Math.abs(dy) < DRAG_SLOP_PX) return;
    start.moved = true;
    setDragY(dy);
  };
  const resetDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    setDragY(null);
    return start;
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = resetDrag(event);
    if (!start) return;
    if (!start.moved) {
      // A tap cycles up through the detents, then back to short.
      onDetentChange(DETENTS[(index + 1) % DETENTS.length] ?? "medium");
      return;
    }
    const dy = event.clientY - start.y;
    const velocity = dy / Math.max(1, event.timeStamp - start.time);
    const landed = visible(dy);
    if (velocity > FLICK_VELOCITY) {
      if (index === 0) onDismiss();
      else step(-1);
      return;
    }
    if (velocity < -FLICK_VELOCITY) {
      step(1);
      return;
    }
    if (landed < heights.short * 0.6) {
      onDismiss();
      return;
    }
    const nearest = DETENTS.reduce((best, candidate) =>
      Math.abs(heights[candidate] - landed) < Math.abs(heights[best] - landed)
        ? candidate
        : best,
    );
    onDetentChange(nearest);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const direction =
      event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
    if (event.key === "Home") onDetentChange("short");
    else if (event.key === "End") onDetentChange("full");
    else if (direction !== 0) step(direction);
    else return;
    event.preventDefault();
  };
  return (
    <CellSurfaceProvider value="inline">
      <Unfolded value={false}>
        <SheetPrimitive.Portal data-slot="sheet-portal">
          {detent === "full" ? (
            // A pointer-only scrim: the grabber and the sheet's own controls
            // are the keyboard path back to medium.
            <div
              aria-hidden
              data-slot="sheet-detent-scrim"
              onClick={() => onDetentChange("medium")}
              className="fixed inset-0 z-50 bg-foreground/20 backdrop-blur-[2px] transition-opacity duration-(--brand-motion-fast) ease-cozy starting:opacity-0 print:hidden"
            />
          ) : null}
          <SheetPrimitive.Popup
            data-slot="sheet-content"
            data-side="bottom"
            data-detent={detent}
            data-dragging={dragY === null ? undefined : ""}
            initialFocus={false}
            finalFocus={false}
            className={cn(
              popoverElevationClassName,
              "sheet-detent bg-sheet text-foreground fixed inset-x-0 bottom-0 z-50 flex flex-col overflow-hidden rounded-t-tray border-t border-hairline-strong text-sm outline-none print:hidden",
              className,
            )}
            style={{
              ...style,
              height: heights.full,
              translate: `0 ${Math.round(heights.full - shown)}px`,
            }}
            {...props}
          >
            <div
              className="flex min-h-0 flex-col"
              style={{ height: dragY === null ? height : heights.full }}
            >
              <div
                role="slider"
                tabIndex={0}
                aria-label="Sheet height"
                aria-orientation="vertical"
                aria-valuemin={0}
                aria-valuemax={DETENTS.length - 1}
                aria-valuenow={index}
                aria-valuetext={DETENT_LABELS[detent]}
                data-slot="sheet-grabber"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={resetDrag}
                onLostPointerCapture={resetDrag}
                onKeyDown={onKeyDown}
                className="relative flex h-6 shrink-0 cursor-grab touch-none items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
              >
                <span
                  aria-hidden
                  className="h-1 w-9 rounded-full bg-hairline-strong"
                />
              </div>
              <div className="flex min-h-0 flex-1 flex-col">{children}</div>
            </div>
          </SheetPrimitive.Popup>
        </SheetPrimitive.Portal>
      </Unfolded>
    </CellSurfaceProvider>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1 border-b border-border px-4 pt-4 pr-8 pb-3", className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(
        "text-foreground-strong font-heading text-lg/6 font-semibold tracking-[-0.02em]",
        className,
      )}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetContent,
  SheetDetentContent,
  SheetHeader,
  SheetTitle,
};
