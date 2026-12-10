import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip, wakeTime } from "../freshness-strip";
import { CoverageCalendar } from "./coverage-calendar";
import { EmailFunnel, TemplateDriftAlerts } from "./email-funnel";
import { IntakeLedgers } from "./intake-ledgers";
import { MessageIntakePanel } from "./message-intake";
import { ParcelSyncPanel } from "./parcel-sync";
import { ProviderGatesPanel } from "./provider-gates";
import { OrderRecoveryInbox, PurchaseConvergence } from "./reconciliation";
import { ShopSyncTimeline } from "./shop-sync";

type Meta = SourcesOverview["meta"];

export const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});

function ColdNight({ meta }: { meta: Meta }) {
  return (
    <EmptyState size="inline">
      {meta.nightMode
        ? `No snapshot was retained before quiet hours. Source figures return after ${wakeTime(meta)}, when Neon wakes.`
        : "No snapshot yet. Refresh to read source coverage."}
    </EmptyState>
  );
}

/**
 * The multi-source console: freshness, email intake, then the caller's Mail
 * coverage ledger, then calendar, Shop sync, purchase evidence, recovery and
 * intake ledgers. Mail coverage renders whatever the snapshot's state.
 */
export function SourcesObservability({
  mailCoverage,
}: {
  mailCoverage: ReactNode;
}) {
  const queryClient = useQueryClient();
  const read = useQuery(sourcesOverviewQueryOptions());
  const refresh = useMutation({
    mutationFn: () =>
      observability.sourcesOverview.call({ forceRefresh: true }),
    onSuccess: (next) =>
      queryClient.setQueryData(sourcesOverviewQueryOptions().queryKey, next),
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });
  const overview = read.data;
  const data = overview?.data ?? null;
  return (
    <Stack gap="lg">
      {read.isError ? (
        <ErrorDisplay
          title="source overview"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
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
          {data ? (
            <>
              <TemplateDriftAlerts alerts={data.templateDriftAlerts} />
              <EmailFunnel data={data} />
            </>
          ) : (
            <ColdNight meta={overview.meta} />
          )}
        </>
      )}
      {mailCoverage}
      {data ? (
        <>
          <CoverageCalendar months={data.coverageCalendar} />
          <ProviderGatesPanel gates={data.providerGates} />
          <ShopSyncTimeline timeline={data.shopTimeline} />
          <ParcelSyncPanel timeline={data.parcelTimeline} />
          <MessageIntakePanel timeline={data.messageIntakeTimeline} />
          <PurchaseConvergence convergence={data.purchaseConvergence} />
          <OrderRecoveryInbox items={data.orderRecoveryInbox} />
          <IntakeLedgers
            bank={data.bankBalanceSheet}
            attachments={data.attachmentSearch}
          />
        </>
      ) : null}
    </Stack>
  );
}
