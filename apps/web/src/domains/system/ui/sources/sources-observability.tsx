import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";

import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import RTable from "~/entity/table/table";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCompactCurrency, formatCount } from "~/lib/number-format";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip, wakeTime } from "../freshness-strip";
import { CoverageCalendar } from "./coverage-calendar";
import { DataSourcesTable } from "./data-sources-table";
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
import { ProviderGatesPanel } from "./provider-gates";
import { OrderRecoveryInbox, PurchaseConvergence } from "./reconciliation";
import { ShopSyncTimeline } from "./shop-sync";
import { SourceTelemetry, sourceTelemetryPeriods } from "./source-telemetry";
import type { SourcesView } from "./sources-search";

type Meta = SourcesOverview["meta"];
type Data = NonNullable<SourcesOverview["data"]>;

const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});

type SourceRowId =
  | "mail"
  | "shop"
  | "parcel"
  | "google-calendar"
  | "messages"
  | "bank"
  | "attachments"
  | "calendar";

type SourceSummaryRow = {
  id: SourceRowId;
  name: string;
  status: string;
  tone: BadgeVariant;
  metric: string;
  detail: string;
  trend?: { label: string; days: { day: string; value: number }[] };
};

const sourceHelper = createCubbyColumnHelper<SourceSummaryRow>();

const sourceColumns = createCubbyColumnCollection<SourceSummaryRow>((add) => {
  add(
    sourceHelper.accessor("name", {
      id: "name",
      header: "Source",
      size: 160,
      meta: attachCubbyColumnMeta<SourceSummaryRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ getValue }) => <span className="font-medium">{getValue()}</span>,
    }),
  );
  add(
    sourceHelper.accessor("status", {
      id: "status",
      header: "Status",
      size: 130,
      meta: attachCubbyColumnMeta<SourceSummaryRow>({ widthKind: "state" }),
      cell: ({ row }) => (
        <Badge variant={row.original.tone} size="sm">
          {row.original.status}
        </Badge>
      ),
    }),
  );
  add(
    sourceHelper.accessor("metric", {
      id: "metric",
      header: "Coverage / activity",
      size: 230,
      meta: attachCubbyColumnMeta<SourceSummaryRow>({ prose: true }),
      cell: ({ getValue }) => (
        <span className="font-mono text-xs tabular-nums">{getValue()}</span>
      ),
    }),
  );
  add(
    sourceHelper.display({
      id: "trend",
      header: "Last 7 days UTC",
      size: 175,
      meta: attachCubbyColumnMeta<SourceSummaryRow>({ numeric: true }),
      cell: ({ row }) => {
        const trend = row.original.trend;
        if (!trend?.days.length)
          return <span className="text-muted-foreground">—</span>;
        const total = trend.days.reduce((sum, { value }) => sum + value, 0);
        return (
          <span className="block w-full min-w-0" title={trend.label}>
            <InlineSparkCell
              values={trend.days.map(({ value }) => value)}
              periods={trend.days.map(({ day }) => day)}
              partialLast
              label={`${row.original.name} · ${trend.label}`}
              formatValue={formatCount}
              value={formatCount(total)}
            />
          </span>
        );
      },
    }),
  );
  add(
    sourceHelper.accessor("detail", {
      id: "detail",
      header: "Notes",
      size: 320,
      meta: attachCubbyColumnMeta<SourceSummaryRow>({ prose: true }),
      cell: ({ getValue }) => (
        <span className="text-xs text-muted-foreground">{getValue()}</span>
      ),
    }),
  );
});

function buildSourceRows(data: Data): SourceSummaryRow[] {
  const mailGates = data.providerGates.filter((g) => g.provider === "gmail");
  const mailBlocked = mailGates.some((g) => isBlockedGate(g));
  const shopGates = data.providerGates.filter((g) => g.provider === "shop");
  const shopBlocked = shopGates.some((g) => isBlockedGate(g));
  const parcelGates = data.providerGates.filter((g) => g.provider === "parcel");
  const parcelBlocked = parcelGates.some((g) => isBlockedGate(g));

  const mailFunnel = data.globalEmailFunnel;
  const mailQueue = data.mailImportQueue;

  const photoTotal =
    data.attachmentSearch.photoVectorsReady +
    data.attachmentSearch.photoVectorsPending +
    data.attachmentSearch.photoVectorsBackingOff +
    data.attachmentSearch.photoVectorsParked;

  const messages7d = data.messageIntakeTimeline.last7Days;

  const rows: SourceSummaryRow[] = [
    {
      id: "mail",
      name: "Mail",
      status: mailBlocked
        ? "Gate blocked"
        : mailFunnel.failed > 0 || data.templateDriftAlerts.length > 0
          ? "Attention"
          : "Healthy",
      tone: mailBlocked
        ? "destructive"
        : mailFunnel.failed > 0 || data.templateDriftAlerts.length > 0
          ? "warning"
          : "positive",
      metric: `${formatCount(mailFunnel.linked)} / ${formatCount(mailFunnel.related)} linked`,
      detail: `${formatCount(mailQueue.readyToImport)} ready · ${formatCount(mailFunnel.failed)} failed · ${formatCount(mailQueue.activeRuns)}/${formatCount(mailQueue.maxActiveRuns)} active runs`,
    },
    {
      id: "shop",
      name: "Shop",
      status: shopBlocked
        ? "Rate limited"
        : data.shopTimeline.connectedMembers > 0
          ? "Healthy"
          : "Unconnected",
      tone: shopBlocked
        ? "warning"
        : data.shopTimeline.connectedMembers > 0
          ? "positive"
          : "slate",
      metric: `${formatCount(data.shopTimeline.connectedMembers)} connected · ${formatCount(data.shopTimeline.recentWindows.length)} windows`,
      detail: `${formatCount(data.shopTimeline.totalUpstream429s)} 429s · ${formatCount(data.shopTimeline.totalLocalDeferrals)} deferrals`,
    },
    {
      id: "parcel",
      name: "Parcel",
      status: parcelBlocked
        ? "Gate blocked"
        : data.parcelTimeline.capWarningAccounts.length > 0 ||
            data.parcelTimeline.unavailableAccounts > 0
          ? "Cap warning"
          : data.parcelTimeline.connectedMembers > 0
            ? "Healthy"
            : "Unconnected",
      tone: parcelBlocked
        ? "destructive"
        : data.parcelTimeline.capWarningAccounts.length > 0 ||
            data.parcelTimeline.unavailableAccounts > 0
          ? "warning"
          : data.parcelTimeline.connectedMembers > 0
            ? "positive"
            : "slate",
      metric: `${formatCount(data.parcelTimeline.connectedMembers)} connected · ${formatCount(data.parcelTimeline.recentReceipts.length)} recent syncs`,
      detail: data.parcelTimeline.activeQuota
        ? `${data.parcelTimeline.activeQuota.readUsed}/${data.parcelTimeline.activeQuota.readLimit} reads · ${data.parcelTimeline.activeQuota.addUsed}/${data.parcelTimeline.activeQuota.addLimit} adds`
        : `${formatCount(data.parcelTimeline.totalUpstream429s)} 429s`,
    },
    {
      id: "google-calendar",
      name: "Google Calendar",
      status:
        data.googleCalendarTimeline.authRequiredCalendars > 0
          ? "Reconnect"
          : data.googleCalendarTimeline.failingCalendars > 0
            ? "Attention"
            : data.googleCalendarTimeline.enabledCalendars > 0
              ? "Healthy"
              : data.googleCalendarTimeline.connectedAccounts > 0
                ? "No calendars enabled"
                : "Unconnected",
      tone:
        data.googleCalendarTimeline.authRequiredCalendars > 0
          ? "destructive"
          : data.googleCalendarTimeline.failingCalendars > 0
            ? "warning"
            : data.googleCalendarTimeline.enabledCalendars > 0
              ? "positive"
              : "slate",
      metric: `${formatCount(data.googleCalendarTimeline.enabledCalendars)} enabled · ${formatCount(data.googleCalendarTimeline.recentReceipts.length)} recent syncs`,
      detail: `${formatCount(data.googleCalendarTimeline.connectedAccounts)} accounts · ${formatCount(data.googleCalendarTimeline.failingCalendars)} failing`,
    },
    {
      id: "messages",
      name: "Messages",
      status: messages7d.failed > 0 ? "Attention" : "Healthy",
      tone: messages7d.failed > 0 ? "warning" : "positive",
      metric: `${formatCount(messages7d.recorded)} / ${formatCount(messages7d.total)} recorded (7d)`,
      detail: `${formatCount(messages7d.unmatched)} unmatched · ${formatCount(messages7d.failed)} failed`,
    },
    {
      id: "bank",
      name: "Bank & card imports",
      status:
        data.bankBalanceSheet.unmatchedCount > 0 ? "Unmatched" : "Healthy",
      tone: data.bankBalanceSheet.unmatchedCount > 0 ? "warning" : "positive",
      metric: `${formatCount(data.bankBalanceSheet.allocatedPurchases)} allocated / ${formatCount(data.bankBalanceSheet.acceptedTransactions)} accepted`,
      detail: `${formatCount(data.bankBalanceSheet.heldOrReviewCount)} held · ${formatCount(data.bankBalanceSheet.unmatchedCount)} unmatched`,
    },
    {
      id: "attachments",
      name: "Attachment search",
      status:
        data.attachmentSearch.photoVectorsParked > 0 ? "Parked" : "Healthy",
      tone:
        data.attachmentSearch.photoVectorsParked > 0 ? "warning" : "positive",
      metric: `${formatCount(data.attachmentSearch.photoVectorsReady)} / ${formatCount(photoTotal)} photos · ${formatCount(data.attachmentSearch.pdfMarkdownCached)} / ${formatCount(data.attachmentSearch.pdfTotal)} PDFs`,
      detail: `${formatCount(data.attachmentSearch.textVectorsReady)} text vectors ready · ${formatCount(data.attachmentSearch.textVectorsStale)} stale`,
    },
    {
      id: "calendar",
      name: "Calendar feed",
      status: "On-demand probe",
      tone: "slate",
      metric: "Durable Object state",
      detail: "Inspect feed token, cached ICS, and last refresh in side panel",
    },
  ];
  const activity = data.activityHistory;
  const trends = {
    mail: activity?.map(({ day, emailsAdded }) => ({
      day,
      value: emailsAdded,
    })),
    bank: activity?.map(({ day, bankImports }) => ({
      day,
      value: bankImports,
    })),
    attachments: activity?.map(({ day, photosLastEmbedded }) => ({
      day,
      value: photosLastEmbedded,
    })),
    calendar: activity?.map(({ day, calDavWrites }) => ({
      day,
      value: calDavWrites,
    })),
  };
  const labels = {
    mail: "Emails added",
    bank: "Bank imports",
    attachments: "Photos last embedded",
    calendar: "CalDAV writes",
  };
  return rows.map((row) => {
    const { id } = row;
    if (
      id === "mail" ||
      id === "bank" ||
      id === "attachments" ||
      id === "calendar"
    ) {
      const days = trends[id];
      return days ? { ...row, trend: { label: labels[id], days } } : row;
    }
    const receipts = data.receiptHistory?.[id];
    return receipts
      ? {
          ...row,
          trend: {
            label: "Sync receipts",
            days: receipts.map(({ day, receipts }) => ({
              day,
              value: receipts,
            })),
          },
        }
      : row;
  });
}

function SourceInspector({
  selected,
  data,
  onClose,
  onOpenView,
}: {
  selected: SourceRowId;
  data: Data;
  onClose: () => void;
  onOpenView?: (view: SourcesView) => void;
}) {
  const titleById: Record<SourceRowId, string> = {
    mail: "Mail",
    shop: "Shop sync",
    parcel: "Parcel sync",
    "google-calendar": "Google Calendar sync",
    messages: "Message intake",
    bank: "Bank & card imports",
    attachments: "Attachment search",
    calendar: "Calendar feed",
  };

  return (
    <SidePanel
      label={titleById[selected]}
      title={titleById[selected]}
      onClose={onClose}
    >
      <Stack gap="md" className="p-4">
        {selected === "mail" ? (
          <>
            {onOpenView ? (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenView("mail")}
                >
                  Open full Mail view
                </Button>
              </div>
            ) : null}
            <EmailFunnelSummary data={data} />
          </>
        ) : null}
        {selected === "shop" ? (
          <ShopSyncTimeline timeline={data.shopTimeline} />
        ) : null}
        {selected === "parcel" ? (
          <ParcelSyncPanel timeline={data.parcelTimeline} />
        ) : null}
        {selected === "google-calendar" ? (
          <GoogleCalendarSyncPanel timeline={data.googleCalendarTimeline} />
        ) : null}
        {selected === "messages" ? (
          <MessageIntakePanel timeline={data.messageIntakeTimeline} />
        ) : null}
        {selected === "bank" ? (
          <>
            {onOpenView ? (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenView("reconciliation")}
                >
                  Open Reconciliation view
                </Button>
              </div>
            ) : null}
            <BankBalanceSheet bank={data.bankBalanceSheet} />
          </>
        ) : null}
        {selected === "attachments" ? (
          <AttachmentSearch attachments={data.attachmentSearch} />
        ) : null}
        {selected === "calendar" ? <CalendarFeedInspectorCard /> : null}
      </Stack>
    </SidePanel>
  );
}

function SourcesOverviewTab({
  data,
  sourceStatuses,
  onOpenView,
}: {
  data: Data;
  sourceStatuses: SourcesOverview["sourceStatuses"];
  onOpenView?: (view: SourcesView) => void;
}) {
  const [selected, setSelected] = useState<SourceRowId | null>(null);
  const rows = useMemo(() => buildSourceRows(data), [data]);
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

  const table = useLocalTable({
    rows,
    columns: sourceColumns,
    getRowId: (row) => row.id,
  });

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
        {data.receiptHistory ? (
          <SourceTelemetry history={data.receiptHistory} />
        ) : null}
        <DataSourcesTable sourceStatuses={sourceStatuses} />
        <Section
          headingAs="h2"
          title="Source processing"
          count={rows.length}
          caption="Click any source to inspect its timeline, ledgers, or live probe in the side panel."
        >
          <RTable
            table={table}
            embedded
            ariaLabel="Source processing"
            withoutImages="Rows summarize each household data source."
            currentRowId={selected ?? undefined}
            onRowClick={(row) =>
              setSelected((prev) =>
                prev === row.original.id ? null : row.original.id,
              )
            }
            inspector={{
              content: selected ? (
                <SourceInspector
                  selected={selected}
                  data={data}
                  onClose={() => setSelected(null)}
                  onOpenView={onOpenView}
                />
              ) : null,
              title: "Source detail",
              onClose: () => setSelected(null),
            }}
          />
        </Section>
        <ProviderGatesPanel gates={data.providerGates} />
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
 * - overview: KPI strip, 7-row Sources RTable + SidePanel inspector, Provider gates
 * - mail: Email intake summary + queue, MailCoveragePage, Per-Vendor funnel RTable
 * - reconciliation: Purchase convergence, Order recovery RTable, Bank balance sheet
 * - history: Historical coverage calendar, Shop/Parcel/Messages timelines, Attachment search
 */
export function SourcesObservability({
  view = "overview",
  onViewChange,
  mailCoverage,
}: {
  view?: SourcesView;
  onViewChange?: (view: SourcesView) => void;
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
          {data && (view === "overview" || view === "mail") ? (
            <TemplateDriftAlerts alerts={data.templateDriftAlerts} />
          ) : null}
          {!data ? <ColdNight meta={overview.meta} /> : null}
        </>
      )}

      {view === "overview" && overview && data ? (
        <SourcesOverviewTab
          data={data}
          sourceStatuses={overview.sourceStatuses}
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
