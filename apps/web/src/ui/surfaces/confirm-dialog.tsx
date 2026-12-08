import type { ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/ui/primitives/alert-dialog";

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
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>{cancel}</AlertDialogCancel>
          <AlertDialogAction
            variant={irreversible ? "destructive" : "default"}
            disabled={pending}
            onClick={onConfirm}
          >
            {pending && pendingAction ? pendingAction : action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
