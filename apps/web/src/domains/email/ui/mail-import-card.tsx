import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import {
  instantFigure,
  SourceSyncCard,
  SyncDayStrip,
  type SyncJob,
  type SyncJobState,
} from "~/domains/account/ui/source-sync-card";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { entityListHref } from "~/entity/entity-list-href";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { scheduleWords } from "~/lib/household-schedule";
import { formatCount } from "~/lib/number-format";
import { scheduledJobDescriptor } from "~/lib/schedule-descriptors";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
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

const CHECKS = scheduleWords(scheduledJobDescriptor("mailbox-discovery"));
/** Days of searches the History crawl's pace adds up. */
const SEARCH_PACE_DAYS = 7;
/** Discovery reads the mailbox several times a day, so a day without a read is late. */
const CHECK_LATE_AFTER_HOURS = 24;
/** A crawl left on with searches to run has stalled once two days pass without one. */
const CRAWL_STALLED_AFTER_MS = 48 * 3_600_000;

function backfillState(input: {
  crawling: boolean;
  mailboxOn: boolean;
  remaining: number;
  searching: boolean;
  lastSearchAt: string | null;
  now: number | undefined;
}): SyncJobState {
  const { crawling, mailboxOn, remaining, searching, lastSearchAt, now } =
    input;
  if (remaining <= 0) return { label: "Caught up", stage: "done" };
  if (!crawling)
    return { label: "Off", stage: "ended", reason: "History crawl is off" };
  if (!mailboxOn)
    return { label: "Paused", stage: "ended", reason: "Mail checks off" };
  return {
    label: "On",
    stage: "waiting",
    reason: searching ? "Part-way through a search" : undefined,
    // A long search finishes nothing for days, so only an idle crawl stalls.
    stalled:
      !searching &&
      now !== undefined &&
      lastSearchAt !== null &&
      now - Date.parse(lastSearchAt) > CRAWL_STALLED_AFTER_MS,
  };
}

/** Discovery spends within the household AI funding budgets. */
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
  const displayNow = useDisplayNow();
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

  return (
    <Stack gap="md">
      {status.isLoading ? (
        <StatusText>Loading connected mailboxes…</StatusText>
      ) : null}
      {status.error ? <InlineLoadFailure error={status.error} /> : null}
      {status.data && mailboxes.length === 0 ? (
        <Description size="xs">
          {isOther && target
            ? `${target.name} has no connected Google mailbox yet.`
            : "Connect Google & Gmail above to turn on Mail import."}
        </Description>
      ) : null}

      {mailboxes.map((mailbox) => {
        const id = `mail-import-${mailbox.mailboxId}`;
        const importState: SyncJobState = !mailbox.enabled
          ? { label: "Paused", stage: "ended", reason: "Mail checks off" }
          : displayNow !== undefined &&
              mailbox.lastCheckedAt !== null &&
              displayNow - Date.parse(mailbox.lastCheckedAt) >
                CHECK_LATE_AFTER_HOURS * 3_600_000
            ? {
                label: "Quiet",
                stage: "waiting",
                reason: `Mailbox not read for over ${CHECK_LATE_AFTER_HOURS} h`,
              }
            : // History searches move the same timestamp, so it cannot prove new mail is healthy.
              { label: "On", stage: "waiting" };
        const { vendors, charges, senders, inProgress } = mailbox.searches;
        const finished =
          vendors.completed + charges.completed + senders.completed;
        const total = vendors.total + charges.total + senders.total;
        const remainingSearches = total - finished;
        const jobs: SyncJob[] = [
          {
            name: "Daily import",
            state: importState,
            moved: instantFigure(
              mailbox.lastCheckedAt,
              displayNow,
              "last mailbox read",
            ),
            pace: mailbox.enabled
              ? { value: CHECKS.pace, detail: CHECKS.hours }
              : undefined,
          },
          {
            name: "History backfill",
            state: backfillState({
              crawling: status.data?.historicalEnabled ?? false,
              mailboxOn: mailbox.enabled,
              remaining: remainingSearches,
              searching: inProgress !== null,
              lastSearchAt: mailbox.lastSearchAt,
              now: displayNow,
            }),
            moved: instantFigure(
              mailbox.lastSearchAt,
              displayNow,
              mailbox.lastSearchAt ? "last search" : undefined,
            ),
            progress: {
              value: `${formatCount(finished)} / ${formatCount(total)} searches`,
              detail: [
                ["vendors", vendors] as const,
                ["charges", charges] as const,
                ...(senders.total > 0 ? [["senders", senders] as const] : []),
              ]
                .map(
                  ([label, search]) =>
                    `${formatCount(search.completed)} / ${formatCount(search.total)} ${label}`,
                )
                .join(" · "),
            },
            pace: {
              value: countLabel(
                mailbox.searchDays
                  .slice(-SEARCH_PACE_DAYS)
                  .reduce((sum, day) => sum + day.count, 0),
                "search",
                { formatted: true },
              ),
              detail: `in the last ${SEARCH_PACE_DAYS} days`,
            },
            about: inProgress ? (
              <>
                Current query{" "}
                <span className="font-mono break-all">{inProgress.query}</span>
              </>
            ) : undefined,
            history: (
              <SyncDayStrip
                caption="Searches a day"
                days={mailbox.searchDays}
                unit="searches"
              />
            ),
          },
        ];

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

            <SourceSyncCard
              name={mailbox.label}
              jobs={jobs}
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
    return <InlineLoadFailure error={status.error} />;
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
