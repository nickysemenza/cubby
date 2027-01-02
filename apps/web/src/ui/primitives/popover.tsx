"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { PreviewCard as PreviewCardPrimitive } from "@base-ui/react/preview-card"
import { useRender } from "@base-ui/react/use-render"

import { cn } from "cn"
import { DenseCellContext } from "~/ui/data-ink/stacked-value"
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation"
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface"
import { Unfolded } from "~/ui/surfaces/disclosure";

function Popover<Payload = unknown>({
  ...props
}: PopoverPrimitive.Root.Props<Payload>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

function PopoverTrigger<Payload = unknown>({
  ...props
}: PopoverPrimitive.Trigger.Props<Payload>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

const POPUP_DIRECTIONAL_MOTION =
  "transition-[opacity,scale,translate] duration-(--brand-motion-standard) ease-cozy data-ending-style:duration-(--brand-motion-exit) data-starting-style:opacity-0 data-ending-style:opacity-0 motion-safe:data-starting-style:scale-[0.98] motion-safe:data-ending-style:scale-[0.98] motion-safe:data-[side=bottom]:data-starting-style:-translate-y-1 motion-safe:data-[side=bottom]:data-ending-style:-translate-y-1 motion-safe:data-[side=top]:data-starting-style:translate-y-1 motion-safe:data-[side=top]:data-ending-style:translate-y-1 motion-safe:data-[side=left]:data-starting-style:translate-x-1 motion-safe:data-[side=left]:data-ending-style:translate-x-1 motion-safe:data-[side=right]:data-starting-style:-translate-x-1 motion-safe:data-[side=right]:data-ending-style:-translate-x-1 motion-safe:data-[side=inline-start]:data-starting-style:translate-x-1 motion-safe:data-[side=inline-start]:data-ending-style:translate-x-1 motion-safe:data-[side=inline-end]:data-starting-style:-translate-x-1 motion-safe:data-[side=inline-end]:data-ending-style:-translate-x-1 motion-reduce:transition-opacity motion-reduce:duration-(--brand-motion-fast) motion-reduce:data-starting-style:scale-100 motion-reduce:data-ending-style:scale-100 motion-reduce:data-starting-style:translate-x-0 motion-reduce:data-starting-style:translate-y-0 motion-reduce:data-ending-style:translate-x-0 motion-reduce:data-ending-style:translate-y-0";

function PopoverContent({
  className,
  align = "center",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  keepMounted = false,
  anchor,
  ...props
}: PopoverPrimitive.Popup.Props & { keepMounted?: boolean } &
  Pick<
    PopoverPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset" | "anchor"
  >) {
  return (
    <DenseCellContext value={null}>
    <CellSurfaceProvider value="inline">
    <Unfolded value={false}>
    <PopoverPrimitive.Portal keepMounted={keepMounted}>
      <PopoverPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            popoverElevationClassName,
            "bg-sheet text-foreground border-border z-50 flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-2 rounded-sheet border p-3 text-sm outline-hidden origin-(--transform-origin)",
            POPUP_DIRECTIONAL_MOTION,
            keepMounted &&
              "data-closed:invisible data-closed:pointer-events-none transition-[opacity,scale,translate,visibility] transition-discrete motion-reduce:transition-[opacity,visibility]",
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
    </Unfolded>
    </CellSurfaceProvider>
    </DenseCellContext>
  )
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-1 text-sm", className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn("text-sm font-semibold text-foreground-strong", className)}
      {...props}
    />
  )
}

/**
 * Renders only its trigger at rest; mounts the Base UI Popover and invokes
 * `content` on first press so repeated rows, cards and headers pay zero
 * resting popover fibers or subscriptions.
 */
function LazyPopover({
  trigger,
  content,
  contentClassName,
  align,
  side,
  sideOffset,
  stopPropagation = false,
  onOpenChange,
}: {
  trigger: React.ReactElement;
  content: React.ReactNode | (() => React.ReactNode);
  contentClassName?: string;
  align?: PopoverPrimitive.Positioner.Props["align"];
  side?: PopoverPrimitive.Positioner.Props["side"];
  sideOffset?: PopoverPrimitive.Positioner.Props["sideOffset"];
  stopPropagation?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [activated, setActivated] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  const resting = useRender({
    render: trigger,
    props: {
      "aria-haspopup": "dialog",
      "aria-expanded": false,
      onClick(event: React.MouseEvent<HTMLElement>) {
        if (stopPropagation) event.stopPropagation();
        setActivated(true);
        handleOpenChange(true);
      },
    },
  });
  if (!activated) return resting;
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={trigger}
        onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      />
      <PopoverContent
        align={align}
        side={side}
        sideOffset={sideOffset}
        className={contentClassName}
        onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      >
        {open ? (typeof content === "function" ? content() : content) : null}
      </PopoverContent>
    </Popover>
  );
}

const HoverCard = PreviewCardPrimitive.Root;

function HoverCardContent({
  className,
  anchor,
  side = "bottom",
  sideOffset = 6,
  align = "center",
  alignOffset = 0,
  ...props
}: PreviewCardPrimitive.Popup.Props &
  Pick<
    PreviewCardPrimitive.Positioner.Props,
    "align" | "alignOffset" | "anchor" | "side" | "sideOffset"
  >) {
  return (
    <DenseCellContext value={null}>
    <CellSurfaceProvider value="inline">
    <PreviewCardPrimitive.Portal data-slot="hover-card-portal">
      <PreviewCardPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <PreviewCardPrimitive.Popup
          data-slot="hover-card-content"
          className={cn(
            popoverElevationClassName,
            "z-50 w-80 max-w-[calc(100vw-1rem)] max-h-96 overflow-y-auto overscroll-contain rounded-sheet border border-border bg-sheet p-3 text-xs text-foreground outline-hidden origin-(--transform-origin)",
            POPUP_DIRECTIONAL_MOTION,
            className
          )}
          {...props}
        />
      </PreviewCardPrimitive.Positioner>
    </PreviewCardPrimitive.Portal>
    </CellSurfaceProvider>
    </DenseCellContext>
  )
}

export {
  HoverCard,
  HoverCardContent,
  LazyPopover,
  POPUP_DIRECTIONAL_MOTION,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
}
