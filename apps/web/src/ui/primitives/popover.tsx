"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { useRender } from "@base-ui/react/use-render"

import { cn } from "cn"
import { popoverElevationClassName } from "~/ui/overlays/popover-elevation"
import { CellSurfaceProvider } from "~/ui/data-table/cell-surface"
import { Unfolded } from "~/ui/layout/disclosure";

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
            "bg-popover text-popover-foreground origin-(--transform-origin) duration-(--brand-motion-standard) ease-cozy data-closed:duration-(--brand-motion-exit) data-open:zoom-in-[0.98] data-closed:zoom-out-[0.98] data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 border-[var(--border)] flex flex-col gap-2 rounded-lg border p-3 text-sm z-50 w-72 origin-(--transform-origin) outline-hidden",
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
    </Unfolded>
    </CellSurfaceProvider>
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
      className={cn("text-sm font-medium", className)}
      {...props}
    />
  )
}

const createPopoverHandle = PopoverPrimitive.createHandle
type PopoverHandle<Payload> = ReturnType<
  typeof PopoverPrimitive.createHandle<Payload>
>

function PopoverDescription({
  className,
  ...props
}: PopoverPrimitive.Description.Props) {
  return (
    <PopoverPrimitive.Description
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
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
      <PopoverTrigger render={trigger} />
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

export {
  LazyPopover,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  createPopoverHandle,

  PopoverDescription,
}
export type { PopoverHandle }
