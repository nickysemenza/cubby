import type { BackgroundOverview } from "@cubby/schemas/background-overview";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Stack } from "~/ui/surfaces/stack";

import { AccountInspector } from "./account-inspector";
import { GoalLedger } from "./goal-ledger";
import {
  RecentActivitySection,
  WhyEventSidePanel,
} from "./recent-activity-why";
import {
  BackgroundFreshnessBar,
  SharedLimitsStrip,
} from "./shared-limits-strip";
import { StuckItemsSection } from "./stuck-items-section";

const overviewQueryOptions = () =>
  observability.backgroundOverview.queryOptions({});

function NoSnapshotNotice({
  meta,
  refreshing,
  onRefresh,
}: {
  meta: BackgroundOverview["meta"];
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const isNight = meta.nightMode || meta.quietHoursActive;
  if (isNight) {
    return (
      <EmptyState size="inline">
        No quiet-hours copy was retained. Live reads resume{" "}
        {meta.quietHoursUntil
          ? `at ${formatInstant(meta.quietHoursUntil, "clock")}`
          : "after quiet hours"}
        .
      </EmptyState>
    );
  }
  return (
    <EmptyState
      size="inline"
      action={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={refreshing}
          onClick={onRefresh}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      }
    >
      No background overview snapshot yet.
    </EmptyState>
  );
}

export function BackgroundOverviewView({
  initialAccountId,
  onSelectAccountUrl,
  onOpenProviders,
}: {
  initialAccountId?: VendorAccountShortcode;
  onSelectAccountUrl?: (accountId: VendorAccountShortcode | null) => void;
  onOpenProviders?: () => void;
}) {
  const queryClient = useQueryClient();
  const isPhone = useIsMobile();
  const read = useQuery(overviewQueryOptions());
  const overview = read.data;
  const data = overview?.data ?? null;

  const [localAccountId, setLocalAccountId] =
    useState<VendorAccountShortcode | null>(initialAccountId ?? null);
  const selectedAccountId = onSelectAccountUrl
    ? (initialAccountId ?? null)
    : localAccountId;

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [mobileWhyOpen, setMobileWhyOpen] = useState(false);

  const setAccount = (next: VendorAccountShortcode | null) => {
    if (next) setMobileWhyOpen(false);
    if (onSelectAccountUrl) onSelectAccountUrl(next);
    else setLocalAccountId(next);
  };

  const refresh = useMutation({
    mutationFn: () =>
      observability.backgroundOverview.call({ forceRefresh: true }),
    onSuccess: (next) => {
      queryClient.setQueryData(overviewQueryOptions().queryKey, next);
    },
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });

  const knownAccounts = useMemo(() => {
    if (!data) return [];
    const seen = new Set<VendorAccountShortcode>();
    for (const goal of data.goals) {
      for (const source of goal.sources) {
        for (const account of source.accounts) {
          if (account.vendorAccountId) seen.add(account.vendorAccountId);
        }
      }
    }
    for (const event of data.recentEvents) {
      if (event.vendorAccountId) seen.add(event.vendorAccountId);
    }
    return [...seen];
  }, [data]);

  const accountIndex = selectedAccountId
    ? knownAccounts.indexOf(selectedAccountId)
    : -1;

  const activeMobileEvent = useMemo(() => {
    if (!isPhone || !mobileWhyOpen || !data || !selectedEventId) return null;
    return (
      data.recentEvents.find((event) => event.id === selectedEventId) ?? null
    );
  }, [data, isPhone, mobileWhyOpen, selectedEventId]);

  const mobileEventIndex =
    activeMobileEvent && data
      ? data.recentEvents.findIndex(
          (event) => event.id === activeMobileEvent.id,
        )
      : -1;

  const inspectorPanel = selectedAccountId ? (
    <AccountInspector
      vendorAccountId={selectedAccountId}
      onClose={() => setAccount(null)}
      onPrev={
        accountIndex > 0
          ? () => setAccount(knownAccounts[accountIndex - 1]!)
          : undefined
      }
      onNext={
        accountIndex >= 0 && accountIndex < knownAccounts.length - 1
          ? () => setAccount(knownAccounts[accountIndex + 1]!)
          : undefined
      }
    />
  ) : activeMobileEvent && data ? (
    <WhyEventSidePanel
      event={activeMobileEvent}
      goal={data.goals.find((goal) => goal.id === activeMobileEvent.goalId)}
      onClose={() => setMobileWhyOpen(false)}
      onPrev={
        mobileEventIndex > 0
          ? () =>
              setSelectedEventId(data.recentEvents[mobileEventIndex - 1]!.id)
          : undefined
      }
      onNext={
        mobileEventIndex >= 0 && mobileEventIndex < data.recentEvents.length - 1
          ? () =>
              setSelectedEventId(data.recentEvents[mobileEventIndex + 1]!.id)
          : undefined
      }
      onInspectAccount={(accountId) => setAccount(accountId)}
    />
  ) : null;

  const inspectorTitle = selectedAccountId
    ? "Retailer account"
    : activeMobileEvent
      ? activeMobileEvent.subject
      : "Inspector";

  const handleCloseInspector = () => {
    if (selectedAccountId) setAccount(null);
    else setMobileWhyOpen(false);
  };

  if (read.isError && !overview) {
    return <QueryError query={read} title="background work overview" />;
  }

  if (!overview) {
    return (
      <Stack gap="md" aria-busy="true" aria-label="Loading background work">
        <Skeleton className="h-20 w-full rounded-sheet" />
        <Skeleton className="h-64 w-full rounded-sheet" />
      </Stack>
    );
  }

  return (
    <FloatingInspectorLayout
      panel={inspectorPanel}
      title={inspectorTitle}
      onClose={handleCloseInspector}
    >
      <Stack gap="lg">
        {read.isError ? (
          <QueryError query={read} title="background work refresh" />
        ) : null}

        <BackgroundFreshnessBar
          meta={overview.meta}
          data={data}
          refreshing={refresh.isPending}
          onRefresh={() => refresh.mutate()}
        />

        {!data ? (
          <NoSnapshotNotice
            meta={overview.meta}
            refreshing={refresh.isPending}
            onRefresh={() => refresh.mutate()}
          />
        ) : (
          <>
            <SharedLimitsStrip
              limits={data.sharedLimits}
              onOpenProviders={onOpenProviders}
            />

            <GoalLedger
              goals={data.goals}
              runsByHour={data.runsByHour}
              selectedAccountId={selectedAccountId}
              onSelectAccount={(accountId) => setAccount(accountId)}
            />

            <RecentActivitySection
              events={data.recentEvents}
              goals={data.goals}
              selectedEventId={selectedEventId}
              onSelectEvent={(eventId) => {
                setSelectedEventId(eventId);
                if (isPhone) {
                  setAccount(null);
                  setMobileWhyOpen(true);
                }
              }}
              onInspectAccount={(accountId) => setAccount(accountId)}
            />

            <StuckItemsSection
              stuck={data.stuck}
              providerGates={data.sharedLimits.providerGates}
              quietHoursActive={
                overview.meta.nightMode || overview.meta.quietHoursActive
              }
              onClearedGate={() => {
                if (!overview.meta.nightMode && !overview.meta.quietHoursActive)
                  refresh.mutate();
              }}
            />
          </>
        )}
      </Stack>
    </FloatingInspectorLayout>
  );
}
