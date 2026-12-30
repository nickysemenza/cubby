import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip, wakeTime } from "../freshness-strip";
import { HistoryView } from "./history-view";
import { BankBalanceSheet } from "./intake-ledgers";
import { OrderRecoveryInbox, PurchaseConvergence } from "./reconciliation";
import type { SourceId } from "./source-recovery-model";
import { SourcesOverviewTab } from "./sources-overview";
import {
  type HistorySource,
  resolveHistorySource,
  type SourcesView,
} from "./sources-search";

type Meta = SourcesOverview["meta"];

const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});

function ColdNight({ meta }: { meta: Meta }) {
  return (
    <EmptyState size="inline">
      {meta.nightMode
        ? `No snapshot was retained before quiet hours. Refresh now or wait until ${wakeTime(meta)}.`
        : "No snapshot yet. Refresh to read source coverage."}
    </EmptyState>
  );
}

export function SourcesObservability({
  view = "overview",
  selectedSource,
  focus,
  onSelectSource,
  onFocusChange,
  onViewChange,
  historySource = resolveHistorySource({}),
  onHistorySourceChange,
  mailCoverage,
}: {
  view?: SourcesView;
  selectedSource?: string;
  focus?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onFocusChange?: (next: string | null) => void;
  onViewChange?: (view: SourcesView) => void;
  historySource?: HistorySource;
  onHistorySourceChange?: (next: HistorySource) => void;
  mailCoverage: ReactNode;
}) {
  const queryClient = useQueryClient();
  const read = useQuery(sourcesOverviewQueryOptions());
  const overview = read.data;
  const data = overview?.data ?? null;
  const diagnostics = useQuery({
    ...workQueue.diagnostics.queryOptions({}),
    // Never wake Neon on a cold quiet-hours snapshot or non-overview tabs.
    enabled: view === "overview" && Boolean(data),
  });
  const refresh = useMutation({
    mutationFn: () =>
      observability.sourcesOverview.call({ forceRefresh: true }),
    onSuccess: (next) => {
      queryClient.setQueryData(sourcesOverviewQueryOptions().queryKey, next);
      if (view === "overview" && next.data) {
        void diagnostics.refetch();
      }
    },
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });

  return (
    <Stack gap="lg">
      {read.isError ? (
        <QueryError query={read} title="source overview" />
      ) : !overview ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading source overview">
          <Skeleton className="h-5.5 w-2/3" />
          <Skeleton className="h-5.5 w-full" />
        </Stack>
      ) : (
        <>
          <FreshnessStrip
            meta={overview.meta}
            refreshing={refresh.isPending}
            onRefresh={() => refresh.mutate()}
          />
          {!data ? <ColdNight meta={overview.meta} /> : null}
        </>
      )}

      {view === "overview" && overview && data ? (
        <SourcesOverviewTab
          data={data}
          sourceStatuses={overview.sourceStatuses}
          diagnostics={diagnostics.data}
          diagnosticsError={diagnostics.isError}
          diagnosticsErrorObj={diagnostics.error}
          diagnosticsFetching={diagnostics.isFetching}
          onRefetchOverview={() => void read.refetch()}
          onRefetchDiagnostics={() => void diagnostics.refetch()}
          selectedSource={selectedSource}
          focus={focus}
          onSelectSource={onSelectSource}
          onFocusChange={onFocusChange}
          onOpenView={onViewChange}
        />
      ) : null}

      {view === "overview" && !data && overview ? (
        <CalendarFeedInspectorCard />
      ) : null}

      {view === "mail" ? mailCoverage : null}

      {view === "reconciliation" && data ? (
        <Stack gap="lg">
          <PurchaseConvergence convergence={data.purchaseConvergence} />
          <OrderRecoveryInbox items={data.orderRecoveryInbox} />
          <BankBalanceSheet bank={data.bankBalanceSheet} />
        </Stack>
      ) : null}

      {view === "history" && data ? (
        <HistoryView
          data={data}
          source={historySource}
          onSourceChange={onHistorySourceChange}
        />
      ) : null}
    </Stack>
  );
}
