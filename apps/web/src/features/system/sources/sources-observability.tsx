import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { EmptyState } from "~/ui/feedback/empty-state";
import { showErrorToast } from "~/ui/feedback/error-details";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Facts } from "~/ui/records/facts";
import { StateBadge } from "~/ui/records/state-badge";

import { CoverageCalendar } from "./coverage-calendar";
import { EmailFunnel, TemplateDriftAlerts } from "./email-funnel";
import { IntakeLedgers } from "./intake-ledgers";
import { ProviderGatesPanel } from "./provider-gates";
import { OrderRecoveryInbox, PurchaseConvergence } from "./reconciliation";
import { ShopSyncTimeline } from "./shop-sync";

type Meta = SourcesOverview["meta"];

export const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});

/** Quiet hours end at a fixed Pacific hour; the server names the instant. */
function wakeTime(meta: Meta) {
  return meta.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : "morning";
}

function snapshotText(meta: Meta, now: number | undefined) {
  if (meta.nightMode)
    return `Night cache · Neon sleeping until ${wakeTime(meta)}`;
  if (!meta.computedAt) return "No snapshot yet";
  return now === undefined
    ? `Snapshot ${formatInstant(meta.computedAt, "clock")}`
    : `Snapshot ${formatCompactRelative(meta.computedAt, now)}`;
}

/** When the numbers were read, whether Neon may wake for new ones, and the manual refresh. */
function FreshnessStrip({
  meta,
  refreshing,
  onRefresh,
}: {
  meta: Meta;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useDisplayNow();
  const hintId = useId();
  const quiet = meta.quietHoursActive;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline pb-2">
      <Facts
        layout="inline"
        facts={[
          {
            label: "Snapshot",
            labelHidden: true,
            value: snapshotText(meta, now),
            title: meta.computedAt
              ? formatInstant(meta.computedAt, "timestampExact")
              : undefined,
            className: "font-mono tabular-nums",
          },
          {
            label: "Quiet hours",
            value: quiet ? (
              <StateBadge
                option={{ label: "Quiet hours", stage: "waiting" }}
                phase="active"
                reason={`until ${wakeTime(meta)}`}
              />
            ) : (
              <StateBadge
                option={{ label: "Live reads", stage: "done" }}
                phase="finished"
              />
            ),
          },
          {
            label: "Source",
            value: meta.fromCache ? "Retained snapshot" : "Fresh read",
          },
        ]}
      />
      <div className="flex items-center gap-2 text-xs">
        {quiet ? (
          <span id={hintId} className="text-muted-foreground">
            Refresh resumes {wakeTime(meta)} so Neon can sleep
          </span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={quiet || refreshing}
          aria-describedby={quiet ? hintId : undefined}
          title={
            quiet ? `Quiet hours: refresh resumes ${wakeTime(meta)}` : undefined
          }
          onClick={onRefresh}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
    </div>
  );
}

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
