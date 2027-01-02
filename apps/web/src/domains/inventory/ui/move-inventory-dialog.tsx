/**
 * MoveInventoryDialog — move one inventory row or a whole selection (a
 * bulk of one is the single-row case) to another location.
 */

import type { LocationShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { uniq } from "es-toolkit";
import pluralize from "pluralize";
import { useState } from "react";
import { toast } from "sonner";

import type { InventoryDialogItem } from "~/domains/inventory/ui/dialog-item";
import {
  LocationDestinationPicker,
  refuseSourceLocations,
} from "~/domains/location/ui/location-move-dialog";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { tryFormatAmount } from "~/lib/quantity-presentation-core";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { BulkActionDialog } from "~/ui/surfaces/bulk-action-dialog";

interface MoveInventoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: InventoryDialogItem[];
  onSuccess: () => void;
}

export function MoveInventoryDialog({
  open,
  onOpenChange,
  items,
  onSuccess,
}: MoveInventoryDialogProps) {
  const queryClient = useQueryClient();
  const invalidateInventory = () => {
    void invalidateOperationTags(queryClient, ripple.inventory);
  };
  const [targetLocation, setTargetLocation] =
    useState<ComboboxItem<LocationShortcode> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sourceLocationIds = uniq(items.map((item) => item.location.id));

  const moveMutation = useMutation(inventory.moveEntries.mutationOptions());

  const handleSubmit = async () => {
    if (sourceLocationIds.length === 0) {
      setError("No source location available");
      return;
    }
    if (!targetLocation) {
      setError("Please select a target location");
      return;
    }
    const targetLocationId = targetLocation.id;
    if (sourceLocationIds.includes(targetLocationId)) {
      setError(
        "Target location must be different from every selected item's current location",
      );
      return;
    }

    setError(null);

    try {
      await moveMutation.mutateAsync({
        items: items.map((item) => ({
          inventoryEntryId: item.id,
          targetLocationId,
          quantity: item.amount,
        })),
      });
    } catch (error) {
      invalidateInventory();
      setError(getErrorMessage(error));
      return;
    }

    toast.success(`Successfully moved ${countLabel(items.length, "item")}`);
    invalidateInventory();
    setTargetLocation(null);
    onSuccess();
    onOpenChange(false);
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) {
      setTargetLocation(null);
      setError(null);
    }
    onOpenChange(newOpen);
  };

  return (
    <BulkActionDialog
      open={open}
      onOpenChange={handleOpenChange}
      items={items}
      action="Move"
      outcome="change"
      pendingLabel="Moving..."
      description={`Select a destination location for the selected inventory ${pluralize("item", items.length)}.`}
      renderItem={(item) =>
        `${item.product.name} - ${tryFormatAmount(item.amount)}`
      }
      // No blocked/unchanged arm: `LocationDestinationPicker` disables every
      // source location in the picker, so a row cannot be asked to move
      // where it already is.
      effect={
        targetLocation
          ? (item) => ({
              from: item.location.name,
              to: targetLocation.name,
            })
          : undefined
      }
      onSubmit={handleSubmit}
      isPending={moveMutation.isPending}
      error={error}
    >
      <LocationDestinationPicker
        label="Move to Location"
        value={targetLocation}
        setValue={(item) => {
          setTargetLocation(item);
          setError(null);
        }}
        disabledReason={refuseSourceLocations(sourceLocationIds)}
      />
    </BulkActionDialog>
  );
}
