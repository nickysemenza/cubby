import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { entityListHref } from "~/entity/entity-list-href";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Stack } from "~/ui/layout/stack";
import { Switch } from "~/ui/primitives/switch";
import { Description } from "~/ui/text/description";
import { StatusText } from "~/ui/text/status-text";

/**
 * Only Emails the import routed to the member (`needs_member`) wait on them;
 * waiting and needs-research Emails are Cubby's or an agent's to settle.
 */
function NeedsYouLink() {
  const queryClient = useQueryClient();
  const metadata = useQuery(entityMetadataQueryOptions("email"));
  if (metadata.error) throw metadata.error;
  if (!metadata.data) return null;
  return (
    <Link
      to={entityListHref(queryClient, "email", {
        filters: [{ id: "importOutcome", value: ["needs_member"] }],
      })}
      className="text-sm underline"
    >
      Mail imports that need you
    </Link>
  );
}

/** Discovery spends within the household AI funding budgets. */
export function MailImportSettings() {
  const queryClient = useQueryClient();
  const status = useQuery({
    ...purchaseImport.mailImport.queryOptions({}),
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
  const toggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailImport.mutationOptions(),
    success: "Mail import updated",
    error: "Couldn't update Mail import",
    onSuccess: (data) => {
      queryClient.setQueryData(
        purchaseImport.mailImport.queryOptions({}).queryKey,
        data,
      );
    },
  });
  const historicalToggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailHistory.mutationOptions(),
    success: "Historical mailbox import updated",
    error: "Couldn't update historical mailbox import",
    onSuccess: (data) => {
      queryClient.setQueryData(
        purchaseImport.mailImport.queryOptions({}).queryKey,
        data,
      );
    },
  });
  const mailboxes = status.data?.mailboxes ?? [];
  return (
    <div className="space-y-3">
      <Description size="xs">
        At 7 a.m. and 7 p.m. Pacific, Mail import checks for new mail.
        Unambiguous purchases are imported. Uncertain new mail waits in the{" "}
        <Link
          to="/system/pipelines"
          search={{ pane: "queue" }}
          className="underline"
        >
          work queue
        </Link>
        . Turning this off prevents new automatic imports; previously admitted
        work may finish. Inventory is never received automatically.
      </Description>

      <Stack gap="md">
        {status.isLoading ? (
          <StatusText>Loading connected mailboxes…</StatusText>
        ) : null}
        {status.error ? <ErrorDisplay error={status.error} /> : null}
        {status.data && mailboxes.length === 0 ? (
          <Description>
            Connect Google &amp; Gmail above to turn on Mail import.
          </Description>
        ) : null}
        {mailboxes.map((mailbox) => {
          const id = `mail-import-${mailbox.mailboxId}`;
          return (
            <div key={mailbox.mailboxId}>
              <label
                htmlFor={id}
                className="flex min-h-11 items-center justify-between gap-4 text-sm"
              >
                <span className="min-w-0 truncate">{mailbox.label}</span>
                <Switch
                  id={id}
                  checked={mailbox.enabled}
                  disabled={toggle.isPending}
                  onCheckedChange={(enabled) =>
                    toggle.mutate({ mailboxId: mailbox.mailboxId, enabled })
                  }
                />
              </label>
            </div>
          );
        })}
        {status.data ? (
          <div>
            <label
              htmlFor="historical-mail-import"
              className="flex min-h-11 items-center justify-between gap-4 text-sm"
            >
              <span>Historical mailbox import</span>
              <Switch
                id="historical-mail-import"
                checked={status.data.historicalEnabled}
                disabled={historicalToggle.isPending}
                onCheckedChange={(enabled) =>
                  historicalToggle.mutate({ enabled })
                }
              />
            </label>
            <Description size="xs">
              Runs the whole-mailbox crawl and automatic historical searches.
              Turning this off keeps their progress. Vendor and Vendor Account
              history imports remain available.
            </Description>
          </div>
        ) : null}
        {mailboxes.length > 0 ? <NeedsYouLink /> : null}
        <Link
          to="/system/sources"
          search={{}}
          className="self-start text-sm underline"
        >
          View Mail coverage and import a Vendor
        </Link>
      </Stack>
    </div>
  );
}
