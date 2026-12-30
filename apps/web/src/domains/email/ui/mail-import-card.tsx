import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import {
  type SettingsMemberTarget,
  UnlinkedMemberNotice,
} from "~/domains/account/ui/settings-member-scope";
import {
  SourceSyncStrip,
  type SourceSyncState,
} from "~/domains/account/ui/source-sync-strip";
import { entityListHref } from "~/entity/entity-list-href";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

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

/** Discovery spends within the household AI funding budgets. */
export function MailImportSettings({
  target,
  showHistoryCrawl = true,
  showFooterLinks = true,
}: {
  target?: SettingsMemberTarget;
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
  target?: SettingsMemberTarget;
  showHistoryCrawl: boolean;
  showFooterLinks: boolean;
}) {
  const queryClient = useQueryClient();
  const displayNow = useDisplayNow();
  const isOther = Boolean(target && !target.isSelf);
  const memberParam = isOther && target ? { member: target.shortcode } : {};
  const statusOptions = purchaseImport.mailImport.queryOptions(memberParam);
  const status = useQuery({
    ...statusOptions,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
  const pulse = useQuery(observability.householdPulse.queryOptions({}));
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
  const householdLookupToggle = useActionMutation({
    mutationFn: () =>
      purchaseImport.setHouseholdReceiptLookup.mutationOptions(),
    success:
      isOther && target
        ? `Updated ${target.name}'s household receipt lookup`
        : "Household receipt lookup updated",
    error: "Couldn't update household receipt lookup",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });
  const historicalToggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailHistory.mutationOptions(),
    success: "Continuous history crawl updated",
    error: "Couldn't update history crawl",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });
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
  const gmailHeartbeat = pulse.data?.data?.sourceHeartbeats.find(
    (h) => h.key === "gmail",
  );

  return (
    <Stack gap="md">
      {status.isLoading ? (
        <StatusText>Loading connected mailboxes…</StatusText>
      ) : null}
      {status.error ? <ErrorDisplay error={status.error} /> : null}
      {status.data && mailboxes.length === 0 ? (
        <Description size="xs">
          {isOther && target
            ? `${target.name} has no connected Google mailbox yet.`
            : "Connect Google & Gmail above to turn on Mail import."}
        </Description>
      ) : null}

      {mailboxes.map((mailbox) => {
        const id = `mail-import-${mailbox.mailboxId}`;
        const stripStatus: SourceSyncState = !mailbox.enabled
          ? { label: "Paused", stage: "ended", reason: "mail checks off" }
          : gmailHeartbeat?.status === "quiet"
            ? {
                label: "Quiet",
                stage: "waiting",
                reason: gmailHeartbeat.detail,
              }
            : { label: "Active", stage: "done" };

        const facts: Fact[] = [];
        if (gmailHeartbeat?.lastSeenAt) {
          facts.push({
            label: "Last checked",
            value:
              displayNow === undefined
                ? formatInstant(gmailHeartbeat.lastSeenAt, "monthDayTime")
                : formatCompactRelative(gmailHeartbeat.lastSeenAt, displayNow),
            title: formatInstant(gmailHeartbeat.lastSeenAt, "timestampExact"),
            className: "font-mono tabular-nums",
          });
        }
        facts.push(
          {
            label: "Vendor backfill",
            value: `${formatCount(mailbox.searches.vendors.completed)} / ${formatCount(mailbox.searches.vendors.total)}`,
            className: "font-mono tabular-nums",
          },
          {
            label: "Charge searches",
            value: `${formatCount(mailbox.searches.charges.completed)} / ${formatCount(mailbox.searches.charges.total)}`,
            className: "font-mono tabular-nums",
          },
        );
        if (mailbox.searches.inProgress) {
          facts.push({
            label: "Current query",
            value: mailbox.searches.inProgress.query,
            className: "font-mono",
          });
        }

        const remainingSearches =
          mailbox.searches.vendors.total -
          mailbox.searches.vendors.completed +
          (mailbox.searches.charges.total - mailbox.searches.charges.completed);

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
                    {mailbox.label} · checks new mail hourly, 7 a.m.–10 p.m. PT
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

            <SourceSyncStrip
              status={stripStatus}
              facts={facts}
              sourcesLinkLabel="Mail coverage & vendors"
              sourcesView="mail"
              actions={
                <>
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
                    disabled={
                      advanceBackfill.isPending || remainingSearches <= 0
                    }
                    onClick={() =>
                      advanceBackfill.mutate({
                        mailboxId: mailbox.mailboxId,
                        maxQueries: 1,
                        ...memberParam,
                      })
                    }
                  >
                    {advanceBackfill.isPending
                      ? "Advancing…"
                      : "Advance backfill"}
                  </Button>
                </>
              }
            />
          </Stack>
        );
      })}

      {showHistoryCrawl && status.data ? (
        <div className="border-t border-border/60 pt-3">
          <label
            htmlFor="historical-mail-import"
            className="flex min-h-11 items-center justify-between gap-4 text-sm"
          >
            <span className="min-w-0">
              <span className="block font-medium">
                Continuous history crawl
              </span>
              <span className="block text-xs text-muted-foreground">
                Automatically crawls older mailbox history in the background.
                Progress is saved when off.
              </span>
            </span>
            <Switch
              id="historical-mail-import"
              checked={status.data.historicalEnabled}
              disabled={historicalToggle.isPending}
              onCheckedChange={(enabled) =>
                historicalToggle.mutate({ enabled })
              }
            />
          </label>
        </div>
      ) : null}

      {showFooterLinks && mailboxes.length > 0 ? (
        <Row align="center" gap="md" wrap>
          <NeedsYouLink />
          <Link
            to="/system/pipelines"
            search={{ view: "queue" }}
            className="text-xs underline underline-offset-2"
          >
            Background queue
          </Link>
        </Row>
      ) : null}
    </Stack>
  );
}

/** Shared household continuous-history crawl toggle for the side-by-side layout. */
export function HouseholdHistoryCrawlSettings() {
  const queryClient = useQueryClient();
  const statusOptions = purchaseImport.mailImport.queryOptions({});
  const status = useQuery({
    ...statusOptions,
    refetchOnMount: true,
  });
  const historicalToggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailHistory.mutationOptions(),
    success: "Continuous history crawl updated",
    error: "Couldn't update history crawl",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });

  if (status.isLoading) {
    return <StatusText>Loading history crawl setting…</StatusText>;
  }
  if (status.error) {
    return <ErrorDisplay error={status.error} />;
  }

  return (
    <Stack gap="sm">
      <label
        htmlFor="household-historical-mail-import"
        className="flex min-h-11 items-center justify-between gap-4 text-sm"
      >
        <span className="min-w-0">
          <span className="block font-medium">Continuous history crawl</span>
          <span className="block text-xs text-muted-foreground">
            Automatically crawls older mailbox history across enabled household
            mailboxes in the background. Progress is saved when off.
          </span>
        </span>
        <Switch
          id="household-historical-mail-import"
          checked={status.data?.historicalEnabled ?? false}
          disabled={historicalToggle.isPending}
          onCheckedChange={(enabled) => historicalToggle.mutate({ enabled })}
        />
      </label>
      <Row align="center" gap="md" wrap>
        <NeedsYouLink />
        <Link
          to="/system/pipelines"
          search={{ view: "queue" }}
          className="text-xs underline underline-offset-2"
        >
          Background queue
        </Link>
      </Row>
    </Stack>
  );
}
