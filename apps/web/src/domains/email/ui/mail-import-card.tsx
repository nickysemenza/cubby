import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { entityListHref } from "~/entity/entity-list-href";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { scheduleWords } from "~/lib/household-schedule";
import { scheduledJobDescriptor } from "~/lib/schedule-descriptors";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function useHouseholdReceiptLookupMutation(
  queryKey: readonly unknown[],
  options: { isOther: boolean; targetName?: string },
) {
  const queryClient = useQueryClient();
  return useActionMutation({
    mutationFn: () =>
      purchaseImport.setHouseholdReceiptLookup.mutationOptions(),
    success:
      options.isOther && options.targetName
        ? `Updated ${options.targetName}'s household receipt lookup`
        : "Household receipt lookup updated",
    error: "Couldn't update household receipt lookup",
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
  });
}

export function useMailHistoryMutation(
  queryKey: readonly unknown[],
  options?: { success?: string; error?: string },
) {
  const queryClient = useQueryClient();
  return useActionMutation({
    mutationFn: () => purchaseImport.setMailHistory.mutationOptions(),
    success: options?.success ?? "Continuous history crawl updated",
    error: options?.error ?? "Couldn't update history crawl",
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
  });
}

function HistoryCrawlToggle({
  id,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (enabled: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex min-h-11 items-center justify-between gap-4 text-sm"
    >
      <span className="min-w-0">
        <span className="block font-medium">Continuous history crawl</span>
        <span className="block text-xs text-muted-foreground">
          {description}
        </span>
      </span>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  );
}

function MailSettingsFooterLinks() {
  return (
    <Row align="center" gap="md" wrap>
      <NeedsYouLink />
      <Link to="/work" className="text-xs underline underline-offset-2">
        Work
      </Link>
    </Row>
  );
}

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
      className="text-xs underline underline-offset-2"
    >
      Mail needing review
    </Link>
  );
}

const CHECKS = scheduleWords(scheduledJobDescriptor("mailbox-discovery"));

/** Mailbox switches and manual triggers; ongoing progress lives on Background work. */
export function MailImportSettings({
  target,
  showHistoryCrawl = true,
  showFooterLinks = true,
}: {
  target?: MemberTarget;
  showHistoryCrawl?: boolean;
  showFooterLinks?: boolean;
} = {}) {
  const isOther = Boolean(target && !target.isSelf);
  if (isOther && target && !target.userId) {
    return <UnlinkedMemberNotice member={target} />;
  }
  return (
    <MailImportSettingsBody
      target={target}
      showHistoryCrawl={showHistoryCrawl}
      showFooterLinks={showFooterLinks}
    />
  );
}

function MailImportSettingsBody({
  target,
  showHistoryCrawl,
  showFooterLinks,
}: {
  target?: MemberTarget;
  showHistoryCrawl: boolean;
  showFooterLinks: boolean;
}) {
  const queryClient = useQueryClient();
  const isOther = Boolean(target && !target.isSelf);
  const memberParam = isOther && target ? { member: target.shortcode } : {};
  const statusOptions = purchaseImport.mailImport.queryOptions(memberParam);
  const status = useQuery({
    ...statusOptions,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
  const toggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailImport.mutationOptions(),
    success:
      isOther && target
        ? `Updated ${target.name}'s daily mail import`
        : "Daily mail import updated",
    error: "Couldn't update daily mail import",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });
  const householdLookupToggle = useHouseholdReceiptLookupMutation(
    statusOptions.queryKey,
    { isOther, targetName: target?.name },
  );
  const historicalToggle = useMailHistoryMutation(statusOptions.queryKey);
  const syncNow = useActionMutation({
    mutationFn: () => purchaseImport.discoverMail.mutationOptions(),
    success:
      isOther && target
        ? `Started Gmail sync for ${target.name}`
        : "Started Gmail sync",
    error: "Couldn't start Gmail sync",
  });
  const advanceBackfill = useActionMutation({
    mutationFn: () => purchaseImport.advanceMailBackfill.mutationOptions(),
    success:
      isOther && target
        ? `Started Gmail backfill for ${target.name}`
        : "Started Gmail backfill step",
    error: "Couldn't advance Gmail backfill",
  });

  const mailboxes = status.data?.mailboxes ?? [];

  return (
    <Stack gap="md">
      {status.isLoading ? (
        <LoadingLine label="Loading connected mailboxes…" />
      ) : null}
      {status.error ? (
        <InlineLoadFailure
          title="connected mailboxes"
          error={status.error}
          onRetry={() => void status.refetch()}
        />
      ) : null}
      {status.data && mailboxes.length === 0 ? (
        <Description size="xs">
          {isOther && target
            ? `${target.name} has no connected Google mailbox yet.`
            : "Connect Google & Gmail above to turn on Mail import."}
        </Description>
      ) : null}

      {mailboxes.map((mailbox) => {
        const id = `mail-import-${mailbox.mailboxId}`;
        const { vendors, charges, senders } = mailbox.searches;
        const finished =
          vendors.completed + charges.completed + senders.completed;
        const total = vendors.total + charges.total + senders.total;
        const remainingSearches = total - finished;

        return (
          <Stack key={mailbox.mailboxId} gap="sm">
            <div>
              <label
                htmlFor={id}
                className="flex min-h-11 items-center justify-between gap-4 text-sm"
              >
                <span className="min-w-0">
                  <span className="block font-medium">Daily mail import</span>
                  <span className="block text-xs text-muted-foreground">
                    {mailbox.label} · checks new mail{" "}
                    {CHECKS.pace.toLowerCase()}, {CHECKS.hours}
                  </span>
                </span>
                <Switch
                  id={id}
                  checked={mailbox.enabled}
                  disabled={toggle.isPending}
                  onCheckedChange={(enabled) =>
                    toggle.mutate({
                      mailboxId: mailbox.mailboxId,
                      enabled,
                      ...memberParam,
                    })
                  }
                />
              </label>
              <label
                htmlFor={`${id}-household-lookup`}
                className="flex min-h-11 items-center justify-between gap-4 text-sm"
              >
                <span className="min-w-0">
                  <span className="block font-medium">
                    Household receipt lookup
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    Let household members look up a specific receipt during an
                    investigation, even when daily import is off.
                  </span>
                </span>
                <Switch
                  id={`${id}-household-lookup`}
                  checked={mailbox.householdReceiptLookup}
                  disabled={householdLookupToggle.isPending}
                  onCheckedChange={(enabled) =>
                    householdLookupToggle.mutate({
                      mailboxId: mailbox.mailboxId,
                      enabled,
                      ...memberParam,
                    })
                  }
                />
              </label>
            </div>

            <Row align="center" gap="sm" wrap>
              <Button
                size="sm"
                disabled={syncNow.isPending}
                onClick={() =>
                  syncNow.mutate({
                    mailboxId: mailbox.mailboxId,
                    ...memberParam,
                  })
                }
              >
                {syncNow.isPending ? "Syncing…" : "Sync now"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={advanceBackfill.isPending || remainingSearches <= 0}
                onClick={() =>
                  advanceBackfill.mutate({
                    mailboxId: mailbox.mailboxId,
                    maxQueries: 1,
                    ...memberParam,
                  })
                }
              >
                {advanceBackfill.isPending ? "Advancing…" : "Advance backfill"}
              </Button>
              <Link
                to="/system/background"
                search={{ view: "mail" }}
                className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                Mail coverage &amp; vendors
              </Link>
            </Row>
          </Stack>
        );
      })}

      {showHistoryCrawl && status.data ? (
        <div className="border-t border-border/60 pt-3">
          <HistoryCrawlToggle
            id="historical-mail-import"
            description="Automatically crawls older mailbox history in the background. Progress is saved when off."
            checked={status.data.historicalEnabled}
            disabled={historicalToggle.isPending}
            onCheckedChange={(enabled) => historicalToggle.mutate({ enabled })}
          />
        </div>
      ) : null}

      {showFooterLinks && mailboxes.length > 0 ? (
        <MailSettingsFooterLinks />
      ) : null}
    </Stack>
  );
}

/** Shared household continuous-history crawl toggle for the side-by-side layout. */
export function HouseholdHistoryCrawlSettings() {
  const statusOptions = purchaseImport.mailImport.queryOptions({});
  const status = useQuery({
    ...statusOptions,
    refetchOnMount: true,
  });
  const historicalToggle = useMailHistoryMutation(statusOptions.queryKey);

  if (status.isLoading) {
    return <LoadingLine label="Loading history crawl setting…" />;
  }
  if (status.error) {
    return (
      <InlineLoadFailure
        title="history crawl setting"
        error={status.error}
        onRetry={() => void status.refetch()}
      />
    );
  }

  return (
    <Stack gap="sm">
      <HistoryCrawlToggle
        id="household-historical-mail-import"
        description="Automatically crawls older mailbox history across enabled household mailboxes in the background. Progress is saved when off."
        checked={status.data?.historicalEnabled ?? false}
        disabled={historicalToggle.isPending}
        onCheckedChange={(enabled) => historicalToggle.mutate({ enabled })}
      />
      <MailSettingsFooterLinks />
    </Stack>
  );
}
