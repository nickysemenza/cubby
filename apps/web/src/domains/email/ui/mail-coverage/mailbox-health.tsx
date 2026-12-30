import type { MailCoverage } from "@cubby/schemas/mail-coverage";
import { mailCoverageLabel } from "@cubby/schemas/mail-coverage";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo } from "react";

import { SyncDayStrip } from "~/domains/account/ui/source-sync-card";
import {
  HouseholdTag,
  type MemberTarget,
} from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { firstNameOf } from "~/entity/components/member-full-name";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { EChart, type EChartsCoreOption } from "~/ui/data-ink/echarts";
import {
  cursorIndex,
  SeriesCursorProvider,
  seriesControls,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { Button } from "~/ui/primitives/button";
import { StatusText } from "~/ui/primitives/status-text";
import { Switch } from "~/ui/primitives/switch";
import { Panel } from "~/ui/surfaces/panel";

import type { MailCoverageDiscovery, MailCoverageMailbox } from "./types";

type MailByMemberEntry = NonNullable<
  NonNullable<SourcesOverview["data"]>["mailByMember"]
>[number];

const EMPTY_RECEIVED_DAYS: readonly MailByMemberEntry["days"][number][] = [];
const EMPTY_SEARCH_DAYS: readonly MailCoverageDiscovery["searchDays"][number][] =
  [];

/**
 * Daily bars of mail received with a "linked by now" overlay on the same zero
 * baseline. Never says "linked on" because linked has no event timestamp.
 */
function ReceivedLinkedChart({
  days,
  memberName,
}: {
  days: readonly MailByMemberEntry["days"][number][];
  memberName: string;
}) {
  const tokens = useChartTokens();
  const periods = useMemo(() => days.map((entry) => entry.day), [days]);
  const selection = useSeriesCursor((period) => periods.includes(period));
  const index = cursorIndex(selection, periods);
  const active = index < 0 ? null : index;

  const option = useMemo<EChartsCoreOption>(() => {
    const receivedColor = tokens.resolveColor("var(--brand-work-running)");
    const linkedColor = tokens.positive;
    const hairline = tokens.resolveColor("var(--hairline-strong)");
    const lastIdx = days.length - 1;
    const receivedData = days.map((entry, idx) =>
      idx === lastIdx
        ? {
            value: entry.received,
            itemStyle: {
              color: tokens.card,
              borderColor: receivedColor,
              borderWidth: 1,
              borderType: [2, 1.5],
              opacity: 0.55,
            },
          }
        : {
            value: entry.received,
            itemStyle: { color: receivedColor, opacity: 0.32 },
          },
    );
    const linkedData = days.map((entry, idx) => ({
      value: Math.min(entry.linked, entry.received),
      itemStyle: {
        color: linkedColor,
        opacity: idx === lastIdx ? 0.65 : 0.92,
      },
    }));
    return {
      animation: false,
      backgroundColor: "transparent",
      aria: { enabled: false },
      tooltip: { show: false },
      axisPointer: { show: false },
      grid: { left: 2, right: 2, top: 3, bottom: 3, containLabel: false },
      xAxis: {
        type: "category",
        show: false,
        boundaryGap: true,
        data: days.map((_, idx) => idx),
      },
      yAxis: { type: "value", show: false, scale: false },
      series: [
        {
          id: "received",
          type: "bar",
          data: receivedData,
          silent: true,
          barCategoryGap: "20%",
          barMinHeight: 1,
          emphasis: { itemStyle: { opacity: 0.55 } },
          markLine: {
            silent: true,
            symbol: "none",
            label: { show: false },
            data: [
              {
                yAxis: 0,
                lineStyle: { color: hairline, width: 1, type: "solid" },
              },
            ],
          },
        },
        {
          id: "linked",
          type: "bar",
          barGap: "-100%",
          data: linkedData,
          silent: true,
          barCategoryGap: "20%",
          emphasis: { itemStyle: { opacity: 1 } },
          z: 3,
        },
      ],
    };
  }, [days, tokens]);

  if (days.length < 2) return null;

  const totalReceived = days.reduce((sum, entry) => sum + entry.received, 0);
  const totalLinked = days.reduce((sum, entry) => sum + entry.linked, 0);
  const describe = (idx: number) => {
    const entry = days[idx];
    if (!entry) return "";
    return `${formatCalendarDay(entry.day, "monthDay")}: ${formatCount(entry.received)} received that day, ${formatCount(entry.linked)} linked by now`;
  };
  const activeEntry = active !== null ? days[active] : undefined;

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
        <p>
          Mail received a day,{" "}
          <span className="font-medium text-positive">linked by now</span>
        </p>
        <p className={activeEntry ? "font-mono tabular-nums" : undefined}>
          {activeEntry
            ? `${formatCalendarDay(activeEntry.day, "monthDay")}: ${formatCount(activeEntry.received)} · ${formatCount(activeEntry.linked)} linked`
            : `Last ${days.length} days`}
        </p>
      </div>
      <button
        {...seriesControls({
          periods,
          label: `${memberName} mail received that day and linked by now, last ${days.length} days, ${formatCount(totalReceived)} received, ${formatCount(totalLinked)} linked by now`,
          format: describe,
          selection,
          spacing: "bars",
        })}
        type="button"
        data-slot="spark-scrub"
        className="inline-flex h-7 w-full cursor-crosshair touch-pan-y touch-pinch-zoom items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-hidden="true" className="pointer-events-none size-full">
          <EChart
            renderer="svg"
            option={option}
            ariaLabel={`${memberName} mail received that day, linked by now`}
            activeBucketIndex={selection.cursor ? active : days.length - 1}
          />
        </span>
      </button>
    </div>
  );
}

function MailboxReceiptLookupRow({
  mailbox,
}: {
  mailbox: MailCoverageMailbox;
}) {
  const queryClient = useQueryClient();
  const isOther = !mailbox.isSelf;
  const memberParam = isOther ? { member: mailbox.memberId } : {};
  const statusOptions = purchaseImport.mailImport.queryOptions(memberParam);
  const status = useQuery({
    ...statusOptions,
    enabled: mailbox.canControl,
    retry: false,
  });
  const toggle = useActionMutation({
    mutationFn: () =>
      purchaseImport.setHouseholdReceiptLookup.mutationOptions(),
    success: isOther
      ? `Updated ${mailbox.memberName}’s household receipt lookup`
      : "Household receipt lookup updated",
    error: "Couldn't update household receipt lookup",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });

  const importMailbox = status.data?.mailboxes.find(
    (entry) => entry.mailboxId === mailbox.mailboxId,
  );
  if (!mailbox.canControl || !importMailbox) return null;

  const id = `mail-receipt-lookup-${mailbox.mailboxId}`;
  return (
    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs">
      <label
        htmlFor={id}
        className="flex min-w-0 items-center gap-1.5 text-muted-foreground"
        title="Let household members look up a specific receipt in this mailbox during an investigation, even when daily import is off."
      >
        <span className="truncate text-foreground">
          {isOther
            ? `Receipt lookup (${firstNameOf(mailbox.memberName)})`
            : "Receipt lookup"}
        </span>
        <HouseholdTag />
      </label>
      <Switch
        id={id}
        aria-label={
          isOther
            ? `Household receipt lookup for ${mailbox.memberName}’s mailbox`
            : "Household receipt lookup"
        }
        checked={importMailbox.householdReceiptLookup}
        disabled={toggle.isPending}
        onCheckedChange={(enabled) =>
          toggle.mutate({
            mailboxId: mailbox.mailboxId,
            enabled,
            ...memberParam,
          })
        }
      />
    </div>
  );
}

function MailboxHealthCard({
  mailbox,
  member,
  discovery,
  memberMail,
  waitingShopOrders,
  showMailboxLabel,
}: {
  mailbox: MailCoverageMailbox;
  member: MemberTarget | undefined;
  discovery: MailCoverageDiscovery | undefined;
  memberMail: MailByMemberEntry | undefined;
  waitingShopOrders: number;
  showMailboxLabel: boolean;
}) {
  const queryClient = useQueryClient();
  const isOther = !mailbox.isSelf;
  const ownerFirstName = firstNameOf(mailbox.memberName);
  const memberParam = isOther ? { member: mailbox.memberId } : {};

  const mailImportOptions = purchaseImport.mailImport.queryOptions(memberParam);

  const turnOnImport = useActionMutation({
    mutationFn: () => purchaseImport.setMailImport.mutationOptions(),
    success: isOther
      ? `Turned on automatic Mail import for ${mailbox.memberName}`
      : "Turned on automatic Mail import",
    error: "Couldn't turn on Mail import",
    onSuccess: (data) => {
      queryClient.setQueryData(mailImportOptions.queryKey, data);
    },
  });

  const resumeImport = useActionMutation({
    mutationFn: () =>
      purchaseImport.resumeControlledMailImport.mutationOptions(),
    success: isOther
      ? `Restored ${mailbox.memberName}’s automatic Mail import`
      : "Previous Mail import setting restored",
    error: "Couldn't resume automatic Mail import",
    onSuccess: (data) => {
      queryClient.setQueryData(mailImportOptions.queryKey, data);
    },
  });

  const isOff = !mailbox.enabled && mailbox.resumeEnabled === null;
  const isPaused = !mailbox.enabled && mailbox.resumeEnabled !== null;
  const searchesCompleted = discovery?.searchesCompleted ?? 0;
  const searchesTotal = discovery?.searchesTotal ?? 0;
  const searchDays = discovery?.searchDays ?? EMPTY_SEARCH_DAYS;
  const receivedDays = memberMail?.days ?? EMPTY_RECEIVED_DAYS;
  const hasReceivedChart = receivedDays.length >= 2;
  const hasSearchChart = searchDays.length >= 2;
  const cursorPeriods = useMemo(() => {
    const set = new Set<string>();
    for (const entry of receivedDays) set.add(entry.day);
    for (const entry of searchDays) set.add(entry.day);
    return [...set].sort();
  }, [receivedDays, searchDays]);

  return (
    <Panel
      tone="default"
      aria-label={`${mailbox.label} health`}
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex min-w-0 items-center gap-1.5"
          title={mailbox.label}
        >
          <MemberAvatar
            ledgerPartyId={mailbox.memberId}
            userId={member?.userId}
            email={member?.email}
            name={member?.name ?? mailbox.memberName}
            image={member?.image}
          />
          <span className="truncate text-sm font-medium text-foreground-strong">
            {showMailboxLabel ? mailbox.label : ownerFirstName}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {isOff ? (
            <StatusText tone="warning">Import off</StatusText>
          ) : isPaused ? (
            <StatusText tone="warning">Import paused</StatusText>
          ) : (
            <span className="text-muted-foreground">
              {discovery?.lastPolledAt ? (
                <>
                  New mail read{" "}
                  <DateDisplay timestamp={discovery.lastPolledAt} />
                </>
              ) : (
                "New mail not read yet"
              )}
            </span>
          )}
          {!isOff && discovery?.newMailCatchupPending ? (
            <StatusText tone="warning">Catching up</StatusText>
          ) : null}
          {!isOff && discovery?.runId ? (
            <EntityRefLink
              entity="run"
              id={discovery.runId}
              name={mailCoverageLabel(discovery.runStatus ?? "running")}
            />
          ) : null}
        </div>
      </div>

      {isOff ? (
        <div className="flex flex-1 flex-col gap-2">
          <p className="max-w-prose text-xs text-foreground">
            Gmail is connected, but automatic import is off.
            {waitingShopOrders > 0 ? (
              <>
                {" "}
                <span className="font-mono tabular-nums">
                  {formatCount(waitingShopOrders)}
                </span>{" "}
                of {mailbox.isSelf ? "your" : `${ownerFirstName}’s`} Shop{" "}
                {waitingShopOrders === 1 ? "order is" : "orders are"} waiting on
                this mailbox.
              </>
            ) : null}
          </p>
          <div className="mt-auto flex flex-wrap items-center gap-2">
            {mailbox.canControl ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={turnOnImport.isPending}
                onClick={() =>
                  turnOnImport.mutate({
                    mailboxId: mailbox.mailboxId,
                    enabled: true,
                    ...memberParam,
                  })
                }
              >
                {turnOnImport.isPending
                  ? "Turning on…"
                  : isOther
                    ? `Turn on import for ${ownerFirstName}`
                    : "Turn on import"}
              </Button>
            ) : (
              <StatusText tone="muted">
                Only {ownerFirstName} can turn on import.
              </StatusText>
            )}
            <span className="text-xs text-muted-foreground">
              <span className="font-mono text-foreground tabular-nums">
                {formatCount(searchesCompleted)} / {formatCount(searchesTotal)}
              </span>{" "}
              history searches done
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-2">
          {hasReceivedChart || hasSearchChart ? (
            <SeriesCursorProvider periods={cursorPeriods}>
              <div
                className={cn(
                  "grid grid-cols-1 gap-3",
                  hasReceivedChart && hasSearchChart && "sm:grid-cols-2",
                )}
              >
                {hasReceivedChart ? (
                  <ReceivedLinkedChart
                    days={receivedDays}
                    memberName={ownerFirstName}
                  />
                ) : null}
                {hasSearchChart ? (
                  <SyncDayStrip
                    caption="History searches a day"
                    days={searchDays}
                    unit="searches"
                  />
                ) : null}
              </div>
            </SeriesCursorProvider>
          ) : null}
          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              <span className="font-mono text-foreground tabular-nums">
                {formatCount(searchesCompleted)} / {formatCount(searchesTotal)}
              </span>{" "}
              history searches done
            </span>
            {isPaused && mailbox.canControl ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={resumeImport.isPending}
                onClick={() =>
                  resumeImport.mutate({
                    mailboxId: mailbox.mailboxId,
                    ...memberParam,
                  })
                }
              >
                {resumeImport.isPending
                  ? "Resuming…"
                  : isOther
                    ? `Resume ${ownerFirstName}’s import`
                    : "Resume automatic import"}
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <MailboxReceiptLookupRow mailbox={mailbox} />
    </Panel>
  );
}

export function MailboxHealthCards({
  coverage,
  mailboxes,
  members,
  mailByMember,
}: {
  coverage: MailCoverage;
  mailboxes: readonly MailCoverageMailbox[];
  members: readonly MemberTarget[];
  mailByMember: readonly MailByMemberEntry[] | undefined;
}) {
  if (mailboxes.length === 0) return null;

  const mailboxCountByMember = new Map<string, number>();
  for (const mailbox of mailboxes) {
    mailboxCountByMember.set(
      mailbox.memberId,
      (mailboxCountByMember.get(mailbox.memberId) ?? 0) + 1,
    );
  }

  return (
    <section
      aria-label="Mailbox health"
      className={cn(
        "grid grid-cols-1 gap-3",
        mailboxes.length > 1 && "md:grid-cols-2",
      )}
    >
      {mailboxes.map((mailbox) => {
        const discovery = coverage.discovery.find(
          (entry) => entry.mailboxId === mailbox.mailboxId,
        );
        const memberMail = mailByMember?.find(
          (entry) => entry.ledgerPartyId === mailbox.memberId,
        );
        const member = members.find(
          (entry) => entry.shortcode === mailbox.memberId,
        );
        const waitingShopOrders = coverage.orderCoverageLeads.filter(
          (lead) => lead.memberId === mailbox.memberId,
        ).length;

        return (
          <MailboxHealthCard
            key={mailbox.mailboxId}
            mailbox={mailbox}
            member={member}
            discovery={discovery}
            memberMail={memberMail}
            waitingShopOrders={waitingShopOrders}
            showMailboxLabel={
              (mailboxCountByMember.get(mailbox.memberId) ?? 0) > 1
            }
          />
        );
      })}
    </section>
  );
}

/** Shared household historical-search toggle and coverage refresh status. */
export function HouseholdMailControls({
  isFetching,
  dataUpdatedAt,
  onRefresh,
}: {
  isFetching: boolean;
  dataUpdatedAt: number;
  onRefresh: () => void;
}) {
  const hydrated = useHydrated();
  const queryClient = useQueryClient();
  const statusOptions = purchaseImport.mailImport.queryOptions({});
  const status = useQuery({
    ...statusOptions,
    retry: false,
  });
  const historicalToggle = useActionMutation({
    mutationFn: () => purchaseImport.setMailHistory.mutationOptions(),
    success: "Historical search updated",
    error: "Couldn't update historical search",
    onSuccess: (data) => {
      queryClient.setQueryData(statusOptions.queryKey, data);
    },
  });

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {status.data ? (
          <label
            htmlFor="mail-historical-search"
            className="inline-flex items-center gap-2 text-foreground"
            title="Automatically searches older mailbox history across enabled household mailboxes."
          >
            <Switch
              id="mail-historical-search"
              checked={status.data.historicalEnabled}
              disabled={historicalToggle.isPending}
              onCheckedChange={(enabled) =>
                historicalToggle.mutate({ enabled })
              }
            />
            <span>Historical search</span>
            <HouseholdTag />
          </label>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={isFetching}
          onClick={onRefresh}
        >
          {isFetching ? "Refreshing…" : "Refresh coverage"}
        </Button>
        {/* The cache stamps streamed data when the browser receives it, so
            the server's stamp cannot match the first client render. */}
        {hydrated && dataUpdatedAt > 0 ? (
          <span className="text-muted-foreground">
            Updated{" "}
            <DateDisplay timestamp={new Date(dataUpdatedAt).toISOString()} />
          </span>
        ) : null}
      </div>
    </div>
  );
}
