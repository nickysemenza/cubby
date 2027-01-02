import type { ControlledMailImportInput } from "@cubby/schemas/mail-coverage-control";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { Overlay } from "~/ui/surfaces/overlay";

type ImportMailHistoryScope = Pick<
  ControlledMailImportInput,
  "vendorId" | "vendorAccountId"
>;

/** Controlled mail history import trigger + dialog; confirmation stays identical to the account page. */
function ImportMailHistory({ scope }: { scope: ImportMailHistoryScope }) {
  const [open, setOpen] = useState(false);
  const [selectedMailbox, setSelectedMailbox] = useState("");
  const mail = useQuery({
    ...purchaseImport.mailImport.queryOptions({}),
    enabled: open,
  });
  const start = useActionMutation({
    mutationFn: () => purchaseImport.controlledMailImport.mutationOptions(),
    success: "Mail history import requested",
    error: "Couldn't import mail history",
  });
  const changeOpen = (nextOpen: boolean) => {
    if (!nextOpen) start.reset();
    setOpen(nextOpen);
  };
  const mailboxes = mail.data?.mailboxes ?? [];
  const mailboxId =
    mailboxes.find((mailbox) => mailbox.mailboxId === selectedMailbox)
      ?.mailboxId ?? mailboxes[0]?.mailboxId;
  return (
    <Overlay
      open={open}
      onOpenChange={changeOpen}
      title="Import mail history"
      description={`Searches this ${scope.vendorAccountId ? "account’s Vendor" : "Vendor’s history"} in the selected mailbox, after any search already running there. Automatic imports keep running. Paid AI uses the household budget.`}
      trigger={
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Import mail history
        </Button>
      }
      primary={
        start.data
          ? undefined
          : {
              label: "Start import",
              pendingLabel: "Requesting…",
              pending: start.isPending,
              disabled: !mailboxId,
              onClick: () => {
                if (mailboxId) start.mutate({ ...scope, mailboxId });
              },
            }
      }
    >
      {mail.isLoading ? (
        <LoadingLine label="Loading connected mailboxes…" />
      ) : null}
      {mail.error ? (
        <InlineLoadFailure
          title="connected mailboxes"
          error={mail.error}
          onRetry={() => void mail.refetch()}
        />
      ) : null}
      {mail.data && !mailboxes.length ? (
        <StatusText>
          Connect Gmail in Settings to import mail history.
        </StatusText>
      ) : null}
      {mailboxes.length > 0 && !start.data ? (
        <Picker
          mode="choose"
          label="Mailbox"
          value={mailboxId ?? ""}
          options={mailboxes.map(({ mailboxId, label }) => ({
            value: mailboxId,
            label,
          }))}
          onValueChange={(value) => setSelectedMailbox(value ?? "")}
        />
      ) : null}
      {start.data ? <EntityRefLink entity="run" id={start.data.run} /> : null}
    </Overlay>
  );
}

export function VendorMailHistory({
  record,
}: {
  record: DetailRecordOf<"vendor">;
}) {
  return <ImportMailHistory scope={{ vendorId: record.id }} />;
}

export function VendorAccountMailHistory({
  record,
}: {
  record: DetailRecordOf<"vendorAccount">;
}) {
  return <ImportMailHistory scope={{ vendorAccountId: record.id }} />;
}
