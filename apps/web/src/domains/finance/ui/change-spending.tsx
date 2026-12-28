import { useIsMutating } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";

import {
  InspectorDraftProvider,
  useInspectorDraft,
  useInspectorDrafts,
} from "~/entity/fields/explanation/inspector-draft";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";
import { Button } from "~/ui/primitives/button";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";

/**
 * Opens a reviewed spending change: preview, then apply. Closing with an
 * unapplied draft asks first; the last applied change can still be undone on
 * reopening. While a change or its undo is being saved the dialog stays open,
 * so a failed save is always seen.
 */
export function ChangeSpending({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const drafts = useInspectorDrafts();
  // An inspector behind the dialog stays on this record too.
  useInspectorDraft(drafts.open);
  // Undo saves through the same operation, so this covers both.
  const saving =
    useIsMutating({
      mutationKey: spendingClassification.apply.mutationOptions().mutationKey,
      exact: true,
    }) > 0;
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        size="xs"
        aria-haspopup="dialog"
        aria-label="Change spending"
        className="text-xs text-link"
        onClick={() => setOpen(true)}
      >
        Change…
      </Button>
      <Overlay
        size="lg"
        title="Change spending"
        finalFocus={trigger}
        open={open}
        pending={saving}
        onOpenChange={(next) => {
          if (!next && drafts.open) setLeaving(true);
          else setOpen(next);
        }}
      >
        <InspectorDraftProvider value={drafts.setDraft}>
          {children}
        </InspectorDraftProvider>
        <ConfirmDialog
          open={leaving}
          onOpenChange={setLeaving}
          title="Discard unsaved edits?"
          description="Your changes will be lost."
          action="Discard edits"
          cancel="Keep editing"
          irreversible
          onConfirm={() => {
            setLeaving(false);
            setOpen(false);
          }}
        />
      </Overlay>
    </>
  );
}
