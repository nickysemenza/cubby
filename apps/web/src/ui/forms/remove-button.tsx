import type { ComponentProps } from "react";

import { CloseIcon } from "~/ui/icons/close.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { Button } from "~/ui/primitives/button";

type Props = Omit<
  ComponentProps<typeof Button>,
  "children" | "variant" | "aria-label"
> & {
  "aria-label": string;
  meaning?: "remove" | "delete";
};

export function RemoveButton({
  meaning = "remove",
  size = "icon-sm",
  ...props
}: Props) {
  return (
    <Button type="button" variant="ghost" size={size} {...props}>
      {meaning === "delete" ? (
        <DeleteIcon aria-hidden />
      ) : (
        <CloseIcon aria-hidden />
      )}
    </Button>
  );
}
