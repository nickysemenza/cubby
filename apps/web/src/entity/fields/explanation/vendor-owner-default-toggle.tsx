import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";

export function VendorOwnerDefaultToggle({
  accountId,
  partyId,
  enabled,
}: {
  accountId: string;
  partyId: string;
  enabled: boolean;
}) {
  const vendorAccountId = parseShortcodeFor("vendorAccount", accountId);
  const expectedLedgerPartyId = parseShortcodeFor("ledgerParty", partyId);
  const mutation = useMutation({
    ...inventory.setVendorAccountOwnerDefault.mutationOptions(),
    onSuccess: ({ message, undo }) => {
      toast.success(
        message,
        undo
          ? {
              action: {
                label: "Undo",
                onClick: () => mutation.mutate(undo),
              },
            }
          : undefined,
      );
    },
    onError: (error) => {
      showErrorToast(error, "Couldn’t update store owner default");
    },
  });

  return (
    <div className="pt-0.5">
      <Button
        type="button"
        variant="link"
        size="xs"
        className="h-auto justify-start p-0 text-xs"
        disabled={mutation.isPending}
        onClick={() => {
          if (mutation.isPending) return;
          mutation.mutate({
            vendorAccountId,
            enabled: !enabled,
            expectedEnabled: enabled,
            expectedLedgerPartyId,
          });
        }}
      >
        {mutation.isPending
          ? "Updating…"
          : enabled
            ? "Stop defaulting owner from this store"
            : "Default owner from this store"}
      </Button>
    </div>
  );
}
