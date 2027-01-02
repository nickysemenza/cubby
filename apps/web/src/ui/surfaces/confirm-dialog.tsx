import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

/**
 * The one confirm step before a consequential action. `irreversible` is
 * required so every caller decides: an action that cannot be taken back
 * (delete, revoke, discard) confirms in destructive red; one that can be
 * redone or relinked keeps the primary button.
 */
export function ConfirmDialog({
  title,
  description,
  action,
  pendingAction,
  pending = false,
  irreversible,
  cancel = "Cancel",
  open,
  onOpenChange,
  onConfirm,
  onCancel,
}: {
  title: ReactNode;
  description: ReactNode;
  /** The confirm button: the verb, never "OK" or "Yes". */
  action: string;
  /** The confirm button while the action runs ("Deleting…"). */
  pendingAction?: string;
  pending?: boolean;
  irreversible: boolean;
  /** The way out, when "Cancel" undersells it ("Keep editing"). */
  cancel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCancel?: () => void;
}) {
  return (
    <AlertDialogPrimitive.Root
      data-slot="alert-dialog"
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal">
        <AlertDialogPrimitive.Backdrop
          data-slot="alert-dialog-overlay"
          className="fixed inset-0 isolate z-50 bg-foreground/20 backdrop-blur-[2px] transition-opacity duration-(--brand-motion-fast) ease-cozy data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) data-starting-style:opacity-0"
        />
        <AlertDialogPrimitive.Popup
          data-slot="alert-dialog-content"
          aria-busy={pending || undefined}
          className={cn(
            popoverElevationClassName,
            "group fixed top-1/2 left-1/2 z-50 grid max-h-[90dvh] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto overscroll-contain rounded-sheet border border-border bg-sheet p-4 text-foreground outline-none sm:max-w-sm",
            "transition-[opacity,transform,scale] duration-(--brand-motion-standard) ease-cozy data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) data-starting-style:scale-[0.98] data-starting-style:opacity-0 motion-reduce:transition-opacity motion-reduce:data-ending-style:scale-100 motion-reduce:data-starting-style:scale-100",
          )}
        >
          <div
            data-slot="alert-dialog-header"
            className="grid grid-rows-[auto_1fr] place-items-center gap-1 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:place-items-start sm:text-left sm:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]"
          >
            <AlertDialogPrimitive.Title
              data-slot="alert-dialog-title"
              className="font-heading text-base font-semibold tracking-tight sm:group-has-data-[slot=alert-dialog-media]:col-start-2"
            >
              {title}
            </AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description
              data-slot="alert-dialog-description"
              className="text-xs/relaxed text-balance text-muted-foreground md:text-pretty *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground"
            >
              {description}
            </AlertDialogPrimitive.Description>
          </div>
          <div
            data-slot="alert-dialog-footer"
            className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
          >
            <AlertDialogPrimitive.Close
              data-slot="alert-dialog-cancel"
              disabled={pending}
              render={
                <Button variant="outline" size="default" disabled={pending} />
              }
              onClick={onCancel}
            >
              {cancel}
            </AlertDialogPrimitive.Close>
            <Button
              data-slot="alert-dialog-action"
              variant={irreversible ? "destructive" : "default"}
              disabled={pending}
              onClick={onConfirm}
            >
              {pending && <Spinner size="sm" aria-hidden="true" />}
              {pending && pendingAction ? pendingAction : action}
            </Button>
          </div>
        </AlertDialogPrimitive.Popup>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
