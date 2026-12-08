import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";

import { Button } from "~/ui/primitives/button";

export function InlineEditActions({
  onSave,
  onCancel,
  disabled,
}: {
  onSave: () => void;
  onCancel: () => void;
  disabled?: boolean;
}) {
  return (
    // Phones widen the gap so the two 44px touch targets never overlap.
    <span className="inline-flex items-center gap-1 max-md:gap-3">
      <Button
        type="button"
        size="icon"
        variant="ghost"
        onClick={onSave}
        disabled={disabled}
        aria-label="Save value"
        className="text-primary hover:bg-action-create-surface hover:text-primary"
      >
        <CheckIcon aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        onClick={onCancel}
        disabled={disabled}
        aria-label="Cancel editing"
      >
        <XIcon aria-hidden />
      </Button>
    </span>
  );
}
