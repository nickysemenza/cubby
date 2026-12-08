
import * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";

import { cn } from "cn";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";
import { Button } from "~/ui/primitives/button";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { Unfolded } from "~/ui/surfaces/disclosure";

function Sheet({ ...props }: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({ className, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-foreground/20 backdrop-blur-[2px] transition-opacity duration-(--brand-motion-fast) ease-cozy data-ending-style:duration-(--brand-motion-exit) data-ending-style:opacity-0 data-starting-style:opacity-0",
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
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        data-side={side}
        data-variant={variant}
        className={cn(
          popoverElevationClassName,
          "bg-sheet text-foreground fixed z-50 flex min-w-0 max-w-full flex-col overflow-x-clip overscroll-contain bg-clip-padding text-sm/relaxed outline-none",
          "transition-[opacity,transform,translate] duration-(--brand-motion-standard) ease-cozy data-ending-style:duration-(--brand-motion-exit)",
          "data-starting-style:opacity-0 data-ending-style:opacity-0",
          "data-[side=right]:data-starting-style:translate-x-10 data-[side=right]:data-ending-style:translate-x-10",
          "data-[side=left]:data-starting-style:-translate-x-10 data-[side=left]:data-ending-style:-translate-x-10",
          "data-[side=top]:data-starting-style:-translate-y-10 data-[side=top]:data-ending-style:-translate-y-10",
          "data-[side=bottom]:data-starting-style:translate-y-10 data-[side=bottom]:data-ending-style:translate-y-10",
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
                className="absolute top-2 right-2 max-md:min-h-11 max-md:min-w-11"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPortal>
    </Unfolded>
    </CellSurfaceProvider>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 border-b border-border px-4 pt-4 pr-9 pb-3", className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(
        "text-foreground-strong font-heading text-lg font-[650] tracking-[-0.02em]",
        className,
      )}
      {...props}
    />
  );
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 px-4 py-3", className)}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-xs/relaxed text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetContent,
  SheetHeader,

  SheetTitle,

  SheetTrigger,
  SheetClose,
  SheetFooter,
  SheetDescription,
};
