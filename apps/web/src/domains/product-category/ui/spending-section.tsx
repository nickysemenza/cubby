import { useRef, useState } from "react";

import { ProductCategoryClassification } from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import {
  InspectorDraftProvider,
  useInspectorDraft,
  useInspectorDrafts,
} from "~/entity/fields/explanation/inspector-draft";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { Button } from "~/ui/primitives/button";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";

type CategorySlot = DetailSlotComponent<"productCategory">;

/** Where a category's spending goes, and which category decided it. */
export const CategorySpending: CategorySlot = ({ record }) => {
  const mapping = record.spendingCategoryMapping;
  const category = mapping?.category;
  const source = mapping?.state === "inherited" ? mapping.source : null;
  return (
    <div className="grid min-w-0 justify-items-start gap-1 text-sm">
      {category ? (
        <SpendingCategoryLabel
          id={category.id}
          name={category.name}
          emoji={category.emoji}
        />
      ) : (
        <span className="text-muted-foreground">No spending category</span>
      )}
      <span className="text-xs text-muted-foreground">
        {source ? (
          <>
            <InheritedMarker /> Inherited from{" "}
            <EntityRefLink
              entity="productCategory"
              id={source.id}
              name={source.name}
              bare
              className="text-link hover:underline"
            />
          </>
        ) : mapping?.state === "blocked" ? (
          "Kept unresolved on this category"
        ) : mapping?.state === "direct" ? (
          "Set on this category"
        ) : (
          "No category above this one sets it"
        )}
      </span>
    </div>
  );
};

/**
 * Opens the reviewed change: preview, then apply. Closing with an unapplied
 * draft asks first; the last applied change can still be undone on reopening.
 */
export const ChangeCategorySpending: CategorySlot = ({ record }) => {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const drafts = useInspectorDrafts();
  // An inspector behind the dialog stays on this record too.
  useInspectorDraft(drafts.open);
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
        onOpenChange={(next) => {
          if (!next && drafts.open) setLeaving(true);
          else setOpen(next);
        }}
      >
        <InspectorDraftProvider value={drafts.setDraft}>
          <ProductCategoryClassification record={record} />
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
};
