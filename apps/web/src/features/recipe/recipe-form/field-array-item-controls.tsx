import type { FC } from "react";

import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { Button } from "~/ui/primitives/button";

interface FieldArrayItemControlsProps {
  move: (from: number, to: number) => void;
  remove: (index: number) => void;
  index: number;
  fieldsLength: number;
  itemLabel?: string;
  className?: string;
  removeDisabled?: boolean;
}

export const FieldArrayItemControls: FC<FieldArrayItemControlsProps> = ({
  move,
  remove,
  index,
  fieldsLength,
  itemLabel = "item",
  className = "mt-6 flex flex-col space-y-1",
  removeDisabled = false,
}) => (
  <div className={className}>
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="max-sm:min-h-11 max-sm:min-w-11"
      aria-label={`Move ${itemLabel} ${index + 1} up`}
      onClick={() => move(index, Math.max(0, index - 1))}
      disabled={index === 0}
    >
      <ChevronUpIcon className="size-4" />
    </Button>
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="max-sm:min-h-11 max-sm:min-w-11"
      aria-label={`Move ${itemLabel} ${index + 1} down`}
      onClick={() => move(index, Math.min(fieldsLength - 1, index + 1))}
      disabled={index === fieldsLength - 1}
    >
      <ChevronDownIcon className="size-4" />
    </Button>
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="max-sm:min-h-11 max-sm:min-w-11"
      aria-label={`Remove ${itemLabel} ${index + 1}`}
      onClick={() => remove(index)}
      disabled={removeDisabled}
    >
      <DeleteIcon className="size-4" />
    </Button>
  </div>
);
