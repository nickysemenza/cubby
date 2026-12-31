import {
  BACKGROUND_ACCOUNT_LIMIT_MAX,
  type BackgroundOverview,
} from "@cubby/schemas/background-overview";
import type { EntityRef } from "@cubby/schemas/entity";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { quietHoursEnd } from "~/lib/household-date";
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

/** Wait briefly for the server's afterResponse refresh before re-reading stale counts once. */
export const STALE_REFETCH_DELAY_MS = 2_500;

const overviewQueryOptions = () =>
  observability.backgroundOverview.queryOptions({
    accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
  });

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
  const [whyPanelOpen, setWhyPanelOpen] = useState(false);

  const setAccount = (next: VendorAccountShortcode | null) => {
    if (next) setWhyPanelOpen(false);
    if (onSelectAccountUrl) onSelectAccountUrl(next);
    else setLocalAccountId(next);
  };

  const openWhyEvent = (eventId: string) => {
    setAccount(null);
    setSelectedEventId(eventId);
    setWhyPanelOpen(true);
  };

  const refresh = useMutation({
    mutationFn: () =>
      observability.backgroundOverview.call({
        forceRefresh: true,
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
      }),
    onSuccess: (next) => {
      queryClient.setQueryData(overviewQueryOptions().queryKey, next);
    },
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });

  const isNight = Boolean(
    overview?.meta.nightMode || overview?.meta.quietHoursActive,
  );
  const isStale = Boolean(overview?.meta.stale);
  const staleRefetchAttempted = useRef(false);
  const { refetch, isFetching } = read;
  const isRefreshing = refresh.isPending;

  useEffect(() => {
    if (!isStale) {
      staleRefetchAttempted.current = false;
      return;
    }
    if (
      isNight ||
      quietHoursEnd(new Date()) !== null ||
      isFetching ||
      isRefreshing ||
      staleRefetchAttempted.current
    ) {
      return;
    }
    const timer = setTimeout(() => {
      staleRefetchAttempted.current = true;
      void refetch();
    }, STALE_REFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isStale, isNight, isFetching, isRefreshing, refetch]);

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

  const topLevelImageRefs = useMemo<EntityRef[]>(() => {
    if (!data) return [];
    const refs: EntityRef[] = [];
    for (const item of data.activeNow.items) {
      refs.push({ entityKind: "run", entityId: item.runId });
    }
    for (const event of data.recentEvents) {
      if (event.runId) refs.push({ entityKind: "run", entityId: event.runId });
      if (event.vendorAccountId) {
        refs.push({
          entityKind: "vendorAccount",
          entityId: event.vendorAccountId,
        });
      } else if (event.vendorId) {
        refs.push({ entityKind: "vendor", entityId: event.vendorId });
      }
      if (event.memberShortcode) {
        refs.push({
          entityKind: "ledgerParty",
          entityId: event.memberShortcode,
        });
      }
    }
    for (const item of data.stuck.items) {
      if (item.runId) refs.push({ entityKind: "run", entityId: item.runId });
    }
    return refs;
  }, [data]);

  const activeInspectorEvent = useMemo(() => {
    if (!whyPanelOpen || !data || !selectedEventId) return null;
    return (
      data.recentEvents.find((event) => event.id === selectedEventId) ?? null
    );
  }, [data, whyPanelOpen, selectedEventId]);

  const inspectorEventIndex =
    activeInspectorEvent && data
      ? data.recentEvents.findIndex(
          (event) => event.id === activeInspectorEvent.id,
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
  ) : activeInspectorEvent && data ? (
    <WhyEventSidePanel
      event={activeInspectorEvent}
      goal={data.goals.find((goal) => goal.id === activeInspectorEvent.goalId)}
      onClose={() => setWhyPanelOpen(false)}
      onPrev={
        inspectorEventIndex > 0
          ? () =>
              setSelectedEventId(data.recentEvents[inspectorEventIndex - 1]!.id)
          : undefined
      }
      onNext={
        inspectorEventIndex >= 0 &&
        inspectorEventIndex < data.recentEvents.length - 1
          ? () =>
              setSelectedEventId(data.recentEvents[inspectorEventIndex + 1]!.id)
          : undefined
      }
      onInspectAccount={(accountId) => setAccount(accountId)}
    />
  ) : null;

  const inspectorTitle = selectedAccountId
    ? "Retailer account"
    : activeInspectorEvent
      ? activeInspectorEvent.subject
      : "Inspector";

  const handleCloseInspector = () => {
    if (selectedAccountId) setAccount(null);
    else setWhyPanelOpen(false);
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
          <EntityDisplayImagesProvider refs={topLevelImageRefs}>
            <SharedLimitsStrip
              limits={data.sharedLimits}
              onOpenProviders={onOpenProviders}
            />

            <GoalLedger
              goals={data.goals}
              runsByHour={data.runsByHour}
              activeItems={data.activeNow.items}
              recentEvents={data.recentEvents}
              stuckItems={data.stuck.items}
              selectedAccountId={selectedAccountId}
              onSelectAccount={(accountId) => setAccount(accountId)}
              onOpenWhyEvent={openWhyEvent}
            />

            <RecentActivitySection
              events={data.recentEvents}
              goals={data.goals}
              selectedEventId={selectedEventId}
              onSelectEvent={(eventId) => {
                setSelectedEventId(eventId);
                if (isPhone) {
                  setAccount(null);
                  setWhyPanelOpen(true);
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
          </EntityDisplayImagesProvider>
        )}
      </Stack>
    </FloatingInspectorLayout>
  );
}
