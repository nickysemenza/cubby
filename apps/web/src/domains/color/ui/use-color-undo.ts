import type {
  ProductColorOut,
  SetProductColorInput,
  setColorOut,
} from "@cubby/schemas/color";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import type { z } from "zod";

import { color as colorOperations } from "~/integrations/tanstack-query/generated/domains/color.gen";

/** What sets a product back to the shade it has now, when that can be said. */
export function restoreOwn({
  productId,
  own,
  unset,
}: ProductColorOut): SetProductColorInput | undefined {
  if (!own) return { productId, own: null, unset };
  const { family } = own;
  // Older products can keep a shade without a family, which cannot be saved.
  return family ? { productId, own: { ...own, family } } : undefined;
}

/** Report a saved color, with Undo when the save changed something. */
export function useColorSaved() {
  const undoColor = useMutation(
    colorOperations.undoColorChange.mutationOptions(),
  );
  const setOwn = useMutation(colorOperations.setProductColor.mutationOptions());
  return (
    message: string,
    {
      color,
      own,
    }: { color?: z.infer<typeof setColorOut>; own?: SetProductColorInput },
  ) => {
    const undo = async () => {
      try {
        if (color?.changed)
          await undoColor.mutateAsync({
            id: color.id,
            savedAt: color.updatedAt,
          });
        if (own) await setOwn.mutateAsync(own);
        toast.success("Change undone");
      } catch (error) {
        toast.error(`Couldn’t undo. ${getErrorMessage(error)}`);
      }
    };
    toast.success(
      message,
      color?.changed || own
        ? { action: { label: "Undo", onClick: () => void undo() } }
        : undefined,
    );
  };
}
