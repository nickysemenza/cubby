
import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";

import { cn } from "cn";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";
import { Button } from "~/ui/primitives/button";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CellSurfaceProvider } from "~/ui/data-ink/table/cell-surface";
import { Unfolded } from "~/ui/surfaces/disclosure";

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogOverlay({
  className,
  instant = false,
  keepMounted = false,
  ...props
}: DialogPrimitive.Backdrop.Props & {
  instant?: boolean;
  keepMounted?: boolean;
}) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        "bg-foreground/20 fixed inset-0 isolate z-50 backdrop-blur-[2px]",
        !instant &&
          "transition-opacity duration-(--brand-motion-fast) ease-cozy data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) motion-reduce:transition-opacity",
        keepMounted &&
          cn(
            "data-closed:invisible data-closed:pointer-events-none",
            !instant &&
              "transition-[opacity,visibility] transition-discrete motion-reduce:transition-[opacity,visibility]",
          ),
        className,
      )}
      {...props}
    />
  );
}

type DialogSize = "sm" | "md" | "lg" | "xl" | "2xl" | "full" | "viewport";

// Width scale all modals opt into via `size`. Mobile is always
// max-w-[calc(100%-2rem)]; the sm: cap widens per size on larger screens.
const dialogSizes: Record<DialogSize, string> = {
  sm: "sm:max-w-sm", // 384 — confirmations / alerts
  md: "sm:max-w-lg", // 512 — simple forms
  lg: "sm:max-w-2xl", // 672 — content-heavy
  xl: "sm:max-w-4xl", // 896 — product form (fields + preview side-by-side)
  "2xl": "sm:max-w-5xl", // 1024 — conversion / debug
  full: "sm:max-w-[90vw]",
  viewport:
    "top-0 left-0 flex h-dvh max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:max-w-none",
};

function DialogContent({
  className,
  children,
  showCloseButton = true,
  closeDisabled = false,
  instant = false,
  keepMounted = false,
  size = "sm",
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  closeDisabled?: boolean;
  /** Skip open/close animation for high-frequency keyboard overlays (e.g. Cmd+K). */
  instant?: boolean;
  keepMounted?: boolean;
  size?: DialogSize;
}) {
  return (
    // Context crosses portals; a dialog opened from a table cell is not a cell.
    <CellSurfaceProvider value="inline">
    <Unfolded value={false}>
    <DialogPortal keepMounted={keepMounted}>
      <DialogOverlay instant={instant} keepMounted={keepMounted} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          popoverElevationClassName,
          !instant &&
            "transition-[opacity,transform,scale] duration-(--brand-motion-standard) ease-cozy data-starting-style:opacity-0 data-starting-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:duration-(--brand-motion-exit) motion-reduce:transition-opacity motion-reduce:data-starting-style:scale-100 motion-reduce:data-ending-style:scale-100",
          keepMounted &&
            cn(
              "data-closed:invisible data-closed:pointer-events-none",
              !instant &&
                "transition-[opacity,transform,scale,visibility] transition-discrete motion-reduce:transition-[opacity,visibility]",
            ),
          "bg-sheet text-foreground border-border fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[90dvh] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto overscroll-contain rounded-sheet border p-4 text-sm/relaxed outline-none",
          dialogSizes[size],
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            disabled={closeDisabled}
            render={
              <Button
                variant="ghost"
                className="absolute top-2.5 right-2.5"
                size="icon-sm"
              />
            }
          >
            <CloseIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
    </Unfolded>
    </CellSurfaceProvider>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-1 pr-8", className)}
      {...props}
    />
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-lg/6 font-semibold tracking-[-0.02em] text-foreground-strong",
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-foreground-secondary *:[a]:text-link *:[a]:hover:text-foreground text-sm/5 *:[a]:underline *:[a]:underline-offset-3",
        className,
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
