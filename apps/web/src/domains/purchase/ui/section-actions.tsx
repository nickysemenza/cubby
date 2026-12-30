import { useState } from "react";

import type { SectionActionComponent } from "~/entity/entity-detail/section-actions";
import { LinkIcon } from "~/ui/icons/link.gen";
import { Button } from "~/ui/primitives/button";

import { LinkExpensesDialog } from "./link-expenses-dialog";
import { LinkProductsDialog } from "./link-products-dialog";
import { MatchStatementButton } from "./match-statement";

/** Review statement activity near the order and allocate one entry to it. */
export const MatchStatementAction: SectionActionComponent<"purchase"> = ({
  record: purchase,
  action,
}) => (
  <MatchStatementButton
    purchaseId={purchase.id}
    label={action.label}
    disabledReason={action.disabledReason}
  />
);

type AttachActionProps = Parameters<SectionActionComponent<"purchase">>[0];

function AttachAction({
  record: purchase,
  action,
  Dialog,
}: AttachActionProps & {
  Dialog: typeof LinkExpensesDialog;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={action.disabledReason !== null}
        onClick={() => setOpen(true)}
      >
        <LinkIcon />
        {action.label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen} purchase={purchase} />
    </>
  );
}

export const LinkExpensesAction: SectionActionComponent<"purchase"> = (
  props,
) => <AttachAction {...props} Dialog={LinkExpensesDialog} />;

export const LinkProductsAction: SectionActionComponent<"purchase"> = (
  props,
) => <AttachAction {...props} Dialog={LinkProductsDialog} />;
