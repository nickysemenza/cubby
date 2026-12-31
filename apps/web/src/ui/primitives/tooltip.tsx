
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { useRender } from "@base-ui/react/use-render";
import {
  createContext,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn } from "cn";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

type TooltipLazyContextValue = {
  lazy: boolean;
  enabled: boolean;
};

const TooltipLazyContext = createContext<TooltipLazyContextValue | null>(null);

function TooltipProvider({
  delay = 400,
  closeDelay = 100,
  ...props
}: TooltipPrimitive.Provider.Props) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delay={delay}
      closeDelay={closeDelay}
      {...props}
    />
  );
}

type TooltipProps = TooltipPrimitive.Root.Props & {
  lazy?: boolean;
};

function Tooltip({ lazy = true, onOpenChange, ...props }: TooltipProps) {
  const [enabled, setEnabled] = useState(!lazy);
  const contextValue = useMemo(
    () => ({ lazy, enabled }),
    [lazy, enabled],
  );

  const handleOpenChange: TooltipPrimitive.Root.Props["onOpenChange"] = (
    open,
    eventDetails,
  ) => {
    if (lazy && open && !enabled) {
      setEnabled(true);
    }
    onOpenChange?.(open, eventDetails);
  };

  return (
    <TooltipLazyContext.Provider value={contextValue}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        onOpenChange={handleOpenChange}
        {...props}
      />
    </TooltipLazyContext.Provider>
  );
}

/** The trigger keeps its DOM identity while its anchored popup mounts beside it. */
function LazyTooltip({
  children,
  content,
  className,
  side = "top",
  sideOffset,
  hideArrow = false,
  openDelay = 0,
  when,
}: {
  children: ReactElement;
  content: ReactNode | (() => ReactNode);
  className?: string;
  side?: TooltipPrimitive.Positioner.Props["side"];
  sideOffset?: number;
  hideArrow?: boolean;
  /** Pointer rest before a rich peek opens; focus always opens at once. */
  openDelay?: number;
  /** Read from the trigger on each hover or focus; false opens nothing. */
  when?: (trigger: HTMLElement) => boolean;
}) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);
  const closeNow = useCallback(() => {
    clearTimeout(openTimerRef.current);
    clearCloseTimer();
    setAnchor(null);
  }, [clearCloseTimer]);
  const scheduleClose = useCallback(() => {
    clearTimeout(openTimerRef.current);
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setAnchor(null);
    }, 100);
  }, [clearCloseTimer]);
  useEffect(() => clearCloseTimer, [clearCloseTimer]);
  useEffect(() => () => clearTimeout(openTimerRef.current), []);
  const trigger = useRender({
    render: children,
    props: {
      "aria-describedby": anchor ? id : undefined,
      onPointerEnter(event: PointerEvent<HTMLElement>) {
        if (event.pointerType === "touch") return;
        if (event.currentTarget.closest("[data-table-scrolling]")) return;
        const target = event.currentTarget;
        if (when && !when(target)) return;
        clearCloseTimer();
        if (openDelay === 0) {
          setAnchor(target);
          return;
        }
        clearTimeout(openTimerRef.current);
        openTimerRef.current = setTimeout(() => {
          if (target.isConnected) setAnchor(target);
        }, openDelay);
      },
      onPointerDown() {
        clearTimeout(openTimerRef.current);
      },
      onPointerLeave(event: PointerEvent<HTMLElement>) {
        clearTimeout(openTimerRef.current);
        if (!event.currentTarget.matches(":focus-visible, :has(:focus-visible)"))
          scheduleClose();
      },
      onFocus(event: FocusEvent<HTMLElement>) {
        if (
          event.target.matches(":focus-visible") &&
          (!when || when(event.currentTarget))
        ) {
          clearTimeout(openTimerRef.current);
          clearCloseTimer();
          setAnchor(event.currentTarget);
        }
      },
      onBlur: closeNow,
    },
  });
  return (
    <>
      {trigger}
      {anchor && (
        <Tooltip
          lazy={false}
          open
          onOpenChange={(open) => {
            if (!open) closeNow();
          }}
        >
          <TooltipContent
            anchor={anchor}
            side={side}
            sideOffset={sideOffset}
            hideArrow={hideArrow}
            id={id}
            role="tooltip"
            onPointerEnter={clearCloseTimer}
            onPointerLeave={scheduleClose}
            className={className}
          >
            {typeof content === "function" ? content() : content}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
  className,
  positionerClassName,
  hideArrow = false,
  anchor,
  side = "top",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<
    TooltipPrimitive.Positioner.Props,
    "align" | "alignOffset" | "anchor" | "side" | "sideOffset"
  > & {
    /**
     * Classes for the *positioner*, which is where the stacking context lives
     * (`isolate z-50`). A tooltip opened from inside another portalled popup
     * needs this to clear it — the combobox popup sits at `z-[200]`, so a
     * z-index passed via `className` (the popup element) can't win.
     */
    positionerClassName?: string;
    /** Rich preview popups supply their own card surface without a dark inverted pointer arrow. */
    hideArrow?: boolean;
  }) {
  const lazyContext = useContext(TooltipLazyContext);
  if (lazyContext?.lazy && !lazyContext.enabled) {
    return null;
  }

  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className={cn("isolate z-50", positionerClassName)}
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          className={cn(
            popoverElevationClassName,
            "origin-(--transform-origin) bg-foreground text-background z-50 w-fit max-w-xs rounded-control px-2 py-1 text-xs **:data-[slot=kbd]:rounded-chip",
            "transition-[opacity,transform,scale,translate] duration-(--brand-motion-fast) ease-cozy data-ending-style:duration-(--brand-motion-exit) data-instant:transition-none",
            "data-starting-style:opacity-0 data-starting-style:scale-[0.96] data-ending-style:opacity-0 data-ending-style:scale-[0.96]",
            "data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=bottom]:data-ending-style:-translate-y-1",
            "data-[side=top]:data-starting-style:translate-y-1 data-[side=top]:data-ending-style:translate-y-1",
            "data-[side=left]:data-starting-style:translate-x-1 data-[side=left]:data-ending-style:translate-x-1",
            "data-[side=right]:data-starting-style:-translate-x-1 data-[side=right]:data-ending-style:-translate-x-1",
            "data-[side=inline-start]:data-starting-style:translate-x-1 data-[side=inline-start]:data-ending-style:translate-x-1",
            "data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-ending-style:-translate-x-1",
            className,
          )}
          {...props}
        >
          {children}
          {!hideArrow && (
            <TooltipPrimitive.Arrow className="bg-foreground fill-foreground z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5" />
          )}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { LazyTooltip, Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
