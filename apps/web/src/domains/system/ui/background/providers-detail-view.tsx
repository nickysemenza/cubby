import { DATA_SOURCES } from "@cubby/schemas/data-sources";
import type { SourcesOverview } from "@cubby/schemas/observability";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ComponentProps, ReactNode } from "react";

import { useMemberScope } from "~/domains/ledger-party/ui/member-scope";
import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import { FreshnessStrip, wakeTime } from "~/domains/system/ui/freshness-strip";
import { CoverageCalendar } from "~/domains/system/ui/sources/coverage-calendar";
import { GoogleCalendarSyncPanel } from "~/domains/system/ui/sources/google-calendar-sync";
import {
  AttachmentSearch,
  BankBalanceSheet,
} from "~/domains/system/ui/sources/intake-ledgers";
import { MessageIntakePanel } from "~/domains/system/ui/sources/message-intake";
import { ParcelSyncPanel } from "~/domains/system/ui/sources/parcel-sync";
import {
  canClearProviderBlock,
  GATE_STATUS_LABEL,
} from "~/domains/system/ui/sources/provider-gate-model";
import {
  OrderRecoveryInbox,
  PurchaseConvergence,
} from "~/domains/system/ui/sources/reconciliation";
import { ShopSyncTimeline } from "~/domains/system/ui/sources/shop-sync";
import { SourceTelemetry } from "~/domains/system/ui/sources/source-telemetry";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  type ProviderDetailId,
  providerDetailSchema,
} from "./background-search";

const sourcesOverviewQueryOptions = () =>
  observability.sourcesOverview.queryOptions({});

const PROVIDER_LABELS: Record<ProviderDetailId, string> = {
  shop: "Shop",
  parcel: "Parcel",
  google_calendar: "Calendar",
  messages: "Messages",
  attachments: "Attachments",
  calendar_feed: "Calendar feed",
};

const PROVIDER_OPTIONS = providerDetailSchema.options.map((value) => ({
  value,
  label: PROVIDER_LABELS[value],
}));

const SETTINGS_LINKS = [
  {
    label: "Google & Gmail",
    to: "/settings/purchases",
    hash: "purchase-email",
  },
  {
    label: "Mail import switches",
    to: "/settings/purchases",
    hash: "mail-import",
  },
  { label: "Shop connection", to: "/settings/connections", hash: "shop" },
  { label: "Parcel connection", to: "/settings/connections", hash: "parcel" },
  {
    label: "Calendar settings",
    to: "/settings/connections",
    hash: "calendar",
  },
  {
    label: "Browser Companion",
    to: "/settings/connections",
    hash: "browser-companion",
  },
  { label: "AI plan", to: "/settings/connections", hash: "chatgpt" },
] as const;

function ColdSnapshot({ meta }: { meta: SourcesOverview["meta"] }) {
  return (
    <EmptyState size="inline">
      {meta.nightMode
        ? `No snapshot was retained before quiet hours. Live reads resume at ${wakeTime(meta)}.`
        : "No snapshot yet. Refresh to read provider details."}
    </EmptyState>
  );
}

type SourceStatus = SourcesOverview["sourceStatuses"][number];

const SOURCE_STATE = {
  ok: { option: { label: "OK", stage: "done" }, phase: "finished" },
  due: { option: { label: "Due today", stage: "needs_you" }, phase: "needs" },
  overdue: { option: { label: "Overdue", stage: "stuck" }, phase: "needs" },
  never: {
    option: { label: "None recorded yet", stage: "waiting" },
    phase: "active",
  },
  not_connected: {
    option: { label: "Not connected", stage: "ended" },
    phase: "finished",
  },
} as const satisfies Record<
  SourceStatus["state"],
  ComponentProps<typeof StateBadge>
>;

const when = (iso: string | null) =>
  iso ? formatInstant(iso, "dateShortTime") : "—";

const SOURCE_COLUMNS: StaticTableColumn<SourceStatus>[] = [
  {
    id: "source",
    header: "Source",
    rowHeader: true,
    cellClassName: "h-auto py-2 align-top whitespace-normal",
    cell: ({ key }) => (
      <>
        <span className="block font-medium text-foreground">
          {DATA_SOURCES[key].label}
        </span>
        <span className="block text-2xs font-normal text-muted-foreground">
          {DATA_SOURCES[key].description}
        </span>
      </>
    ),
  },
  {
    id: "state",
    header: "Status",
    cellClassName: "h-auto py-2 align-top",
    cell: ({ state }) => <StateBadge {...SOURCE_STATE[state]} />,
  },
  {
    id: "checked",
    header: "Last good check",
    cellClassName: "h-auto py-2 align-top font-mono tabular-nums",
    cell: (row) => when(row.lastSuccessfulCheckAt),
  },
  {
    id: "new",
    header: "Last new data",
    cellClassName: "h-auto py-2 align-top font-mono tabular-nums",
    cell: (row) => when(row.lastNewEvidenceAt),
  },
  {
    id: "cadence",
    header: "Expected",
    cellClassName: "h-auto py-2 align-top text-muted-foreground",
    cell: ({ key }) => {
      const { arrival, rhythmDays } = DATA_SOURCES[key];
      if (rhythmDays !== null)
        return `Every ${countLabel(rhythmDays, "day")}, by hand`;
      return arrival === "by_hand" ? "By hand" : "Automatic";
    },
  },
];

const STATE_ORDER = ["overdue", "due", "not_connected", "never", "ok"] as const;

/** Every source with its last good check, overdue ones first. */
function SourceStatusTable({
  statuses,
}: {
  statuses: readonly SourceStatus[];
}) {
  if (statuses.length === 0) return null;
  return (
    <Section headingAs="h2" title="All sources">
      <StaticTable
        aria-label="All sources"
        rows={statuses.toSorted(
          (a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state),
        )}
        rowKey={({ key }) => key}
        columns={SOURCE_COLUMNS}
        className="min-w-3xl"
      />
    </Section>
  );
}

function ProviderGatesSection({
  providerGates,
  quietHoursActive,
  onClearedGate,
}: {
  providerGates: readonly ProviderGateState[];
  quietHoursActive: boolean;
  onClearedGate: () => void;
}) {
  const now = useDisplayNow();
  const clearGate = useMutation(
    maintenance.clearProviderGate.mutationOptions({
      onSuccess: onClearedGate,
      onError: (error: Error) =>
        showErrorToast(error, "Couldn't clear expired block"),
    }),
  );

  const blockedGates = providerGates.filter(
    (gate) => gate.status !== "open" && gate.status !== "disconnected",
  );
  if (blockedGates.length === 0) return null;

  return (
    <Section
      headingAs="h2"
      title="Blocked providers"
      count={formatCount(blockedGates.length)}
    >
      <div className="overflow-hidden rounded-sheet bg-sheet shadow-sheet">
        <ul aria-label="Blocked providers" className="divide-y divide-border">
          {blockedGates.map((gate) => {
            const canClear =
              !quietHoursActive &&
              now !== undefined &&
              canClearProviderBlock({
                status: gate.status,
                blockedUntil: gate.blockedUntil,
                nowMs: now,
              });

            return (
              <li
                key={gate.gateKey}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm"
              >
                <div className="flex min-w-0 flex-auto flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <StateBadge
                      option={{
                        label: GATE_STATUS_LABEL[gate.status],
                        stage: "stuck",
                      }}
                      phase="needs"
                    />
                    <span className="font-medium text-foreground">
                      {gate.label}
                    </span>
                    {gate.waitingRunCount > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {countLabel(gate.waitingRunCount, "waiting run")}
                      </span>
                    ) : null}
                  </div>
                  {gate.blockedUntil ? (
                    <p className="text-xs text-foreground-secondary">
                      Blocked until{" "}
                      <span
                        className="font-mono tabular-nums"
                        title={formatInstant(
                          gate.blockedUntil,
                          "timestampExact",
                        )}
                      >
                        {now === undefined
                          ? formatInstant(gate.blockedUntil, "dateShortTime")
                          : formatCompactRelative(gate.blockedUntil, now)}
                      </span>
                    </p>
                  ) : null}
                  {gate.lastErrorDetail ? (
                    <p className="font-mono text-2xs break-words text-muted-foreground">
                      {gate.lastErrorDetail}
                    </p>
                  ) : null}
                </div>

                {canClear ? (
                  <div className="flex shrink-0 items-center">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={clearGate.isPending}
                      onClick={() =>
                        clearGate.mutate({ gateKey: gate.gateKey })
                      }
                    >
                      Clear expired block
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </Section>
  );
}

function useSourcesSnapshot() {
  const queryClient = useQueryClient();
  const read = useQuery(sourcesOverviewQueryOptions());
  const refresh = useMutation({
    mutationFn: () =>
      observability.sourcesOverview.call({ forceRefresh: true }),
    onSuccess: (next) => {
      queryClient.setQueryData(sourcesOverviewQueryOptions().queryKey, next);
    },
    onError: (error: Error) => showErrorToast(error, "Refresh didn't finish"),
  });
  return { read, refresh };
}

/** Provider detail drill-down: Shop, Parcel, Calendar, Messages (+ test sandbox), Attachments, Calendar feed & reconnect links. */
export function ProvidersDetailView({
  provider,
  onProviderChange,
}: {
  provider: ProviderDetailId;
  onProviderChange: (next: ProviderDetailId) => void;
}) {
  const scope = useMemberScope();
  const { read, refresh } = useSourcesSnapshot();
  const overview = read.data;
  const data = overview?.data ?? null;

  const panels = data
    ? ({
        shop: () => (
          <ShopSyncTimeline
            timeline={data.shopTimeline}
            scope={scope}
            days={data.sourceDaysByMember}
          />
        ),
        parcel: () => (
          <ParcelSyncPanel
            timeline={data.parcelTimeline}
            scope={scope}
            days={data.sourceDaysByMember}
          />
        ),
        google_calendar: () => (
          <GoogleCalendarSyncPanel
            timeline={data.googleCalendarTimeline}
            scope={scope}
            days={data.sourceDaysByMember}
          />
        ),
        messages: () => (
          <MessageIntakePanel
            timeline={data.messageIntakeTimeline}
            scope={scope}
            days={data.sourceDaysByMember}
          />
        ),
        attachments: () => (
          <AttachmentSearch attachments={data.attachmentSearch} />
        ),
        calendar_feed: () => <CalendarFeedInspectorCard />,
      } satisfies Record<ProviderDetailId, () => ReactNode>)
    : null;

  return (
    <Stack gap="lg">
      {read.isError ? (
        <QueryError query={read} title="provider details" />
      ) : !overview ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading provider details">
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-24 w-full" />
        </Stack>
      ) : (
        <FreshnessStrip
          meta={overview.meta}
          refreshing={refresh.isPending}
          onRefresh={() => refresh.mutate()}
        />
      )}

      {overview ? (
        <SourceStatusTable statuses={overview.sourceStatuses} />
      ) : null}

      {overview && data ? (
        <ProviderGatesSection
          providerGates={data.providerGates}
          quietHoursActive={
            overview.meta.nightMode || overview.meta.quietHoursActive
          }
          onClearedGate={() => {
            if (!overview.meta.nightMode && !overview.meta.quietHoursActive) {
              refresh.mutate();
            }
          }}
        />
      ) : null}

      <Picker
        mode="segmented"
        label="Provider detail"
        compact
        options={PROVIDER_OPTIONS}
        value={provider}
        onValueChange={(value) => {
          const parsed = providerDetailSchema.safeParse(value);
          if (parsed.success) onProviderChange(parsed.data);
        }}
      />

      {provider === "calendar_feed" ? (
        <CalendarFeedInspectorCard />
      ) : overview && !data ? (
        <ColdSnapshot meta={overview.meta} />
      ) : panels && data ? (
        <>
          {panels[provider]()}
          <CoverageCalendar months={data.coverageCalendar} />
          {data.receiptHistory ? (
            <SourceTelemetry history={data.receiptHistory} />
          ) : null}
        </>
      ) : null}

      <Section
        headingAs="h2"
        compact
        title="Connections & settings"
        caption="Reconnect accounts, manage keys, or toggle mailbox sync switches in personal Settings."
      >
        <Row align="center" gap="sm" wrap>
          {SETTINGS_LINKS.map((link) => (
            <Link
              key={`${link.to}#${link.hash}`}
              to={link.to}
              hash={link.hash}
              className={buttonVariants({ size: "xs", variant: "outline" })}
            >
              {link.label}
            </Link>
          ))}
        </Row>
      </Section>
    </Stack>
  );
}

/** Reconciliation drill-down: 3-way purchase convergence, order recovery inbox, and bank balance sheet. */
export function ReconciliationDetailView() {
  const { read, refresh } = useSourcesSnapshot();
  const overview = read.data;
  const data = overview?.data ?? null;

  return (
    <Stack gap="lg">
      {read.isError ? (
        <QueryError query={read} title="reconciliation" />
      ) : !overview ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading reconciliation">
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-24 w-full" />
        </Stack>
      ) : (
        <>
          <FreshnessStrip
            meta={overview.meta}
            refreshing={refresh.isPending}
            onRefresh={() => refresh.mutate()}
          />
          {!data ? (
            <ColdSnapshot meta={overview.meta} />
          ) : (
            <>
              <PurchaseConvergence convergence={data.purchaseConvergence} />
              <OrderRecoveryInbox items={data.orderRecoveryInbox} />
              <BankBalanceSheet bank={data.bankBalanceSheet} />
            </>
          )}
        </>
      )}
    </Stack>
  );
}
