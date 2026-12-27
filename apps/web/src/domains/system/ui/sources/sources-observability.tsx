import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import { ImpactLedger } from "~/domains/system/ui/impact-ledger";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCompactCurrency, formatCount } from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip, wakeTime } from "../freshness-strip";
import { CoverageCalendar } from "./coverage-calendar";
import {
  EmailFunnelSummary,
  TemplateDriftAlerts,
  VendorFunnelTable,
} from "./email-funnel";
import { GoogleCalendarSyncPanel } from "./google-calendar-sync";
import { AttachmentSearch, BankBalanceSheet } from "./intake-ledgers";
import { MessageIntakePanel } from "./message-intake";
import { ParcelSyncPanel } from "./parcel-sync";
import { isBlockedGate } from "./provider-gate-model";
import { OrderRecoveryInbox, PurchaseConvergence } from "./reconciliation";
import { ShopSyncTimeline } from "./shop-sync";
import {
  sourceIdForDiagnosticKind,
  sourceIdForFocusKey,
  type SourceId,
  type WorkDiagnosticsData,
} from "./source-recovery-model";
import { SourceTelemetry, sourceTelemetryPeriods } from "./source-telemetry";
import type { SourcesView } from "./sources-search";
import { UnifiedSourcesList } from "./unified-sources-list";

type Meta = SourcesOverview["meta"];
type Data = NonNullable<SourcesOverview["data"]>;

const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});
const diagnosticsQueryOptions = () => workQueue.diagnostics.queryOptions({});

/** Filter diagnostics down to household-wide items not already hosted in a Source row. */
function unmappedDiagnostics(
  diagnostics: WorkDiagnosticsData,
): WorkDiagnosticsData {
  return {
    ...diagnostics,
    groups: diagnostics.groups.filter(
      (group) =>
        group.type === "integrity" ||
        sourceIdForDiagnosticKind(group.kind) === null,
    ),
    failures: diagnostics.failures.filter(
      (failure) =>
        failure.target.type === "scope" ||
        sourceIdForDiagnosticKind(failure.kind) === null,
    ),
  };
}

function hasUnmappedRecovery(
  diagnostics: WorkDiagnosticsData,
  nonSourceFocus: string | undefined,
): boolean {
  if (nonSourceFocus) return true;
  if (diagnostics.groups.length > 0) return true;
  if (diagnostics.otherMemberStuckWork) return true;
  if (
    !diagnostics.sources.runsAvailable ||
    !diagnostics.sources.providersAvailable ||
    diagnostics.sources.unavailableIntegrityChecks.length > 0
  ) {
    return true;
  }
  const recompute = diagnostics.derivedRecompute;
  if (recompute && !recompute.available) return true;
  if (
    recompute &&
    recompute.available &&
    (recompute.health !== "ok" ||
      recompute.pendingWrites > 0 ||
      recompute.waitingSweeps > 0 ||
      recompute.runningSweeps > 0 ||
      (recompute.queuedSweeps ?? 0) > 0)
  ) {
    return true;
  }
  return false;
}

function SourcesOverviewTab({
  data,
  sourceStatuses,
  diagnostics,
  diagnosticsError,
  diagnosticsErrorObj,
  diagnosticsFetching,
  onRefetchOverview,
  onRefetchDiagnostics,
  selectedSource,
  focus,
  onSelectSource,
  onFocusChange,
  onOpenView,
}: {
  data: Data;
  sourceStatuses: SourcesOverview["sourceStatuses"];
  diagnostics: WorkDiagnosticsData | undefined;
  diagnosticsError: boolean;
  diagnosticsErrorObj: unknown;
  diagnosticsFetching: boolean;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
  selectedSource?: string;
  focus?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onFocusChange?: (next: string | null) => void;
  onOpenView?: (view: SourcesView) => void;
}) {
  const openGates = data.providerGates.filter(
    (gate) => gate.status === "open",
  ).length;
  const blockedGates = data.providerGates.filter((gate) =>
    isBlockedGate(gate),
  ).length;
  const disconnectedGates = data.providerGates.filter(
    (gate) => gate.status === "disconnected",
  ).length;
  const gateContext = [
    blockedGates > 0 ? `${formatCount(openGates)} open` : null,
    disconnectedGates > 0
      ? `${formatCount(disconnectedGates)} disconnected`
      : null,
    blockedGates === 0 && disconnectedGates === 0
      ? `${formatCount(data.providerGates.length)} total gates`
      : `${formatCount(data.providerGates.length)} total`,
  ]
    .filter(Boolean)
    .join(" · ");
  const recoveryCents = data.orderRecoveryInbox.reduce(
    (sum, item) => sum + item.totalCents,
    0,
  );

  const nonSourceFocus =
    focus && sourceIdForFocusKey(focus) === null ? focus : undefined;
  const otherRecovery = useMemo(
    () => (diagnostics ? unmappedDiagnostics(diagnostics) : undefined),
    [diagnostics],
  );
  const showOtherRecovery = Boolean(
    otherRecovery && hasUnmappedRecovery(otherRecovery, nonSourceFocus),
  );

  return (
    <SeriesCursorProvider
      periods={
        sourceTelemetryPeriods(data.receiptHistory).length
          ? sourceTelemetryPeriods(data.receiptHistory)
          : (data.activityHistory?.map(({ day }) => day) ?? [])
      }
    >
      <Stack gap="lg">
        <KeyNumbers
          layout="strip"
          label="Household sources summary"
          items={[
            {
              id: "gates",
              label: "Provider gates",
              value:
                blockedGates > 0
                  ? `${formatCount(blockedGates)} blocked`
                  : `${formatCount(openGates)} open`,
              tone:
                blockedGates > 0
                  ? "warning"
                  : openGates > 0
                    ? "positive"
                    : "muted",
              context: gateContext,
            },
            {
              id: "email-linked",
              label: "Emails linked",
              value: `${formatCount(data.globalEmailFunnel.linked)} / ${formatCount(data.globalEmailFunnel.related)}`,
              tone: data.globalEmailFunnel.failed > 0 ? "warning" : undefined,
              context: `${formatCount(data.globalEmailFunnel.failed)} failed · ${formatCount(data.mailImportQueue.readyToImport)} ready`,
            },
            {
              id: "convergence",
              label: "3-way matched",
              value: `${formatCount(data.purchaseConvergence.threeWayMatched)} / ${formatCount(data.purchaseConvergence.total)}`,
              context: `${formatCount(data.purchaseConvergence.missingEvidence)} missing evidence`,
            },
            {
              id: "recovery",
              label: "Order recovery",
              value: formatCount(data.orderRecoveryInbox.length),
              tone: data.orderRecoveryInbox.length > 0 ? "warning" : "positive",
              context:
                recoveryCents > 0
                  ? `${formatCompactCurrency(recoveryCents / 100)} recoverable value`
                  : "All leads matched",
            },
          ]}
        />
        {diagnosticsError && !diagnostics ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              Live Run and provider recovery diagnostics are temporarily
              unavailable.
            </span>
            <Button
              size="xs"
              variant="outline"
              disabled={diagnosticsFetching}
              onClick={onRefetchDiagnostics}
            >
              Retry recovery diagnostics
            </Button>
          </div>
        ) : null}
        <UnifiedSourcesList
          data={data}
          sourceStatuses={sourceStatuses}
          diagnostics={diagnostics}
          selectedSource={selectedSource}
          focusKey={focus}
          onSelectSource={onSelectSource}
          onOpenView={onOpenView}
          onRefetchOverview={onRefetchOverview}
          onRefetchDiagnostics={onRefetchDiagnostics}
        />
        {showOtherRecovery && otherRecovery ? (
          <ImpactLedger
            title="Other household recovery"
            data={otherRecovery}
            now={Date.parse(otherRecovery.observedAt)}
            isError={diagnosticsError}
            error={diagnosticsErrorObj}
            isFetching={diagnosticsFetching}
            onRefetch={onRefetchDiagnostics}
            focus={nonSourceFocus}
            onFocusChange={onFocusChange}
          />
        ) : null}
        {data.receiptHistory ? (
          <SourceTelemetry history={data.receiptHistory} />
        ) : null}
      </Stack>
    </SeriesCursorProvider>
  );
}

function ColdNight({ meta }: { meta: Meta }) {
  return (
    <EmptyState size="inline">
      {meta.nightMode
        ? `No snapshot was retained before quiet hours. Refresh now or wait until ${wakeTime(meta)}.`
        : "No snapshot yet. Refresh to read source coverage."}
    </EmptyState>
  );
}

/**
 * The multi-source console split into four focused views:
 * - overview: KPI strip, one unified Sources list with in-place auto-expanded
 *   failures/delays/setup detail, unmapped household recovery, and 7d telemetry
 * - mail: Email intake summary + queue, MailCoveragePage, Per-Vendor funnel RTable
 * - reconciliation: Purchase convergence, Order recovery RTable, Bank balance sheet
 * - history: Historical coverage calendar, Shop/Parcel/Messages timelines, Attachment search
 */
export function SourcesObservability({
  view = "overview",
  selectedSource,
  focus,
  onSelectSource,
  onFocusChange,
  onViewChange,
  mailCoverage,
}: {
  view?: SourcesView;
  selectedSource?: string;
  focus?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onFocusChange?: (next: string | null) => void;
  onViewChange?: (view: SourcesView) => void;
  mailCoverage: ReactNode;
}) {
  const queryClient = useQueryClient();
  const read = useQuery(sourcesOverviewQueryOptions());
  const overview = read.data;
  const data = overview?.data ?? null;
  const diagnostics = useQuery({
    ...diagnosticsQueryOptions(),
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
          {data && view === "mail" ? (
            <TemplateDriftAlerts alerts={data.templateDriftAlerts} />
          ) : null}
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

      {view === "mail" ? (
        <Stack gap="lg">
          {data ? <EmailFunnelSummary data={data} /> : null}
          {mailCoverage}
          {data ? (
            <VendorFunnelTable
              vendors={data.vendorFunnels}
              overlapNote={data.vendorOverlapNote}
            />
          ) : null}
        </Stack>
      ) : null}

      {view === "reconciliation" && data ? (
        <Stack gap="lg">
          <PurchaseConvergence convergence={data.purchaseConvergence} />
          <OrderRecoveryInbox items={data.orderRecoveryInbox} />
          <BankBalanceSheet bank={data.bankBalanceSheet} />
        </Stack>
      ) : null}

      {view === "history" && data ? (
        <Stack gap="lg">
          <CoverageCalendar months={data.coverageCalendar} />
          <ShopSyncTimeline timeline={data.shopTimeline} />
          <ParcelSyncPanel timeline={data.parcelTimeline} />
          <GoogleCalendarSyncPanel timeline={data.googleCalendarTimeline} />
          <MessageIntakePanel timeline={data.messageIntakeTimeline} />
          <AttachmentSearch attachments={data.attachmentSearch} />
        </Stack>
      ) : null}
    </Stack>
  );
}
