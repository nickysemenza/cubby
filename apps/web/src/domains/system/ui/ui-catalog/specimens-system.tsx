import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

import {
  type MemberScope,
  type MemberTarget,
  type MemberView,
  MemberViewToggle,
} from "~/domains/ledger-party/ui/member-scope";
import { FreshnessStrip } from "~/domains/system/ui/freshness-strip";
import { ImpactLedger } from "~/domains/system/ui/impact-ledger";
import { CodeLink, Count, Pct } from "~/domains/system/ui/quality/shared";
import { RecoveryFailureList } from "~/domains/system/ui/recovery-detail";
import { GoogleCalendarSyncPanel } from "~/domains/system/ui/sources/google-calendar-sync";
import {
  AttachmentSearch,
  BankBalanceSheet,
} from "~/domains/system/ui/sources/intake-ledgers";
import {
  HouseholdFacts,
  OwnedValue,
  PagedTable,
} from "~/domains/system/ui/sources/paged-table";
import { ParcelSyncPanel } from "~/domains/system/ui/sources/parcel-sync";
import { ShopSyncTimeline } from "~/domains/system/ui/sources/shop-sync";
import { SourceDaysChart } from "~/domains/system/ui/sources/source-days-chart";
import type { WorkDiagnosticsData } from "~/domains/system/ui/sources/source-recovery-model";
import {
  type ReferenceTitle,
  referenceTitleQueryOptions,
} from "~/entity/components/ref-link/reference-title";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";

import { useFixture } from "./sandbox-context";
import { Demo } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

type Data = NonNullable<SourcesOverview["data"]>;

const MEMBER_A = ledgerPartyShortcode.parse("LPY-2D9F");
const MEMBER_B = ledgerPartyShortcode.parse("LPY-7H3K");
const MEMBERS: readonly MemberTarget[] = [
  {
    shortcode: MEMBER_A,
    name: "Avery Lin",
    email: "avery@example.com",
    userId: null,
    image: null,
    isSelf: true,
  },
  {
    shortcode: MEMBER_B,
    name: "Robin Park",
    email: "robin@example.com",
    userId: null,
    image: null,
    isSelf: false,
  },
];

/** The Mine / Both switch, held locally instead of the stored preference. */
function useSampleScope(): MemberScope {
  const [view, setView] = useState<MemberView>("both");
  const shown = view === "mine" ? MEMBERS.slice(0, 1) : [...MEMBERS];
  return {
    view,
    setView,
    members: [...MEMBERS],
    selfMember: MEMBERS[0]!,
    showToggle: true,
    shown,
    includes: (id) => id == null || view === "both" || id === MEMBER_A,
    isBoth: shown.length > 1,
  };
}

function QualityValuesSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="Count (zero, plain, warning)" className="gap-x-4">
        <Count value={0} />
        <Count value={f.bigCount} />
        <Count value={3} tone="warning" />
      </Demo>
      <Demo label="Pct (measured, no population)" className="gap-x-4">
        <Pct value={87.5} />
        <Pct value={null} />
      </Demo>
      <Demo label="CodeLink (routed, unknown, missing)" className="gap-x-4">
        <CodeLink code="TSK-4M7Q" name="Swap furnace filter" />
        <CodeLink code="ZZZ-4K7M" name="Unrouted record" />
        <CodeLink code={null} />
      </Demo>
    </div>
  );
}

const DIAGNOSTICS: WorkDiagnosticsData = {
  observedAt: "2026-12-17T19:00:00.000Z",
  sources: {
    runsAvailable: true,
    providersAvailable: true,
    unavailableIntegrityChecks: ["sample_orphan_check"],
  },
  retainedWriteFailures: [],
  lastFinishedAt: "2026-12-17T18:00:00.000Z",
  groups: [
    {
      type: "pass",
      kind: "provider:shop",
      reason: "provider_blocked",
      count: 1,
    },
    { type: "pass", kind: "parcel_sync", reason: "attempt_limit", count: 2 },
    {
      type: "integrity",
      kind: "sample_integrity",
      reason: "integrity_violation",
      count: 4,
      countAtLeast: true,
    },
  ],
  writeGate: {
    observedAt: "2026-12-17T19:00:00.000Z",
    waiting: 0,
    longestCurrentWaitMs: null,
    holderTransactionAgeMs: null,
    retainedRefusalCount: 0,
    refusalCount: 0,
  },
  failures: [
    {
      target: { type: "pass", kind: "provider:shop", key: "sample" },
      kind: "provider:shop",
      reason: "provider_blocked",
      record: null,
      label: "Shop",
      unknown: false,
      error: "Rate limited until 2026-12-17T20:00:00Z",
      failureClass: "rate_limited",
      at: "2026-12-17T17:00:00.000Z",
    },
    {
      target: { type: "pass", kind: "parcel_sync", key: "sample-a" },
      kind: "parcel_sync",
      reason: "attempt_limit",
      record: { entity: "task", id: "TSK-4M7Q" },
      label: "Sample follow-up",
      unknown: true,
      error: "The sample provider did not answer.",
      failureClass: null,
      at: "2026-12-16T12:00:00.000Z",
    },
    {
      target: { type: "pass", kind: "parcel_sync", key: "sample-b" },
      kind: "parcel_sync",
      reason: "attempt_limit",
      record: null,
      label: "Sample sync",
      unknown: false,
      error: "The sample provider did not answer.",
      failureClass: null,
      at: "2026-12-16T13:00:00.000Z",
    },
  ],
};

/** Relative times read against the real clock, so these start near it. */
const hoursFromNow = (hours: number) =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

function FreshnessRecoverySpecimen() {
  const [refreshing, setRefreshing] = useState(false);
  const [computedAt] = useState(() => hoursFromNow(-1));
  const meta = {
    computedAt,
    fromCache: false,
    quietHoursActive: false,
    quietHoursUntil: null,
  };
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="FreshnessStrip: live and quiet hours" stack>
        <FreshnessStrip
          meta={meta}
          refreshing={refreshing}
          onRefresh={() => setRefreshing((value) => !value)}
        />
        <FreshnessStrip
          meta={{
            computedAt: null,
            fromCache: true,
            quietHoursActive: true,
            quietHoursUntil: "2026-12-18T15:00:00.000Z",
          }}
          refreshing={false}
          onRefresh={() => {}}
        />
      </Demo>
      <Demo label="RecoveryFailureList (grouped by error, sample cap)" stack>
        <RecoveryFailureList
          failures={DIAGNOSTICS.failures}
          totalCount={12}
          countAtLeast
          now={Date.parse(DIAGNOSTICS.observedAt)}
          onRetried={() => {}}
        />
      </Demo>
      <Demo label="ImpactLedger (select a row to inspect)" stack>
        <ImpactLedger
          data={DIAGNOSTICS}
          now={Date.parse(DIAGNOSTICS.observedAt)}
          isError={false}
          error={null}
          isFetching={false}
          onRefetch={() => {}}
        />
      </Demo>
    </div>
  );
}

interface SampleRow {
  id: string;
  name: string;
  count: number;
  owner: typeof MEMBER_A | null;
}

const SAMPLE_ROWS: readonly SampleRow[] = Array.from(
  { length: 13 },
  (_, index) => ({
    id: `row-${index}`,
    name: `Sample record ${index + 1}`,
    count: (index * 7) % 23,
    owner: index % 5 === 4 ? null : index % 2 ? MEMBER_B : MEMBER_A,
  }),
);

const rowHelper = createCubbyColumnHelper<SampleRow>();
const sampleColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<SampleRow>((add) => {
    add(
      rowHelper.accessor("name", {
        id: "name",
        header: "Name",
        size: 220,
        meta: attachCubbyColumnMeta<SampleRow>({
          entityColumnRole: "identity",
        }),
      }),
    );
    add(
      rowHelper.accessor("count", {
        id: "count",
        header: "Count",
        size: 120,
        meta: attachCubbyColumnMeta<SampleRow>({ numeric: true }),
        cell: ({ row, getValue }) => (
          <OwnedValue scope={scope} owners={row.original.owner}>
            {getValue()}
          </OwnedValue>
        ),
      }),
    );
  });
const sampleOwners = (row: SampleRow) => row.owner;
const sampleRowId = (row: SampleRow) => row.id;

function SourceTablesSpecimen() {
  const scope = useSampleScope();
  return (
    <div className="grid min-w-0 gap-4">
      <MemberViewToggle view={scope.view} onChange={scope.setView} />
      <Demo label="HouseholdFacts" stack>
        <HouseholdFacts
          facts={[
            { label: "Connected", value: "2" },
            { label: "Held back", value: "0" },
          ]}
        />
      </Demo>
      <Demo label="PagedTable (Whose column, or OwnedValue tags on Mine)" stack>
        <PagedTable
          rows={SAMPLE_ROWS}
          columns={sampleColumns(scope)}
          scope={scope}
          ownersOf={sampleOwners}
          getRowId={sampleRowId}
          initialSorting={[{ id: "name", desc: false }]}
          ariaLabel="Sample source rows"
          emptyState="No rows yet."
          withoutImages="Sample rows."
        />
        <PagedTable
          rows={[]}
          columns={sampleColumns(scope)}
          scope={scope}
          ownersOf={sampleOwners}
          getRowId={sampleRowId}
          initialSorting={[]}
          ariaLabel="Empty source rows"
          emptyState="No sync has finished yet."
          withoutImages="Sample rows."
        />
      </Demo>
    </div>
  );
}

const sampleDays = (length: number, scale: number) =>
  Array.from({ length }, (_, index) => ({
    day: `2026-12-${String(18 - length + index).padStart(2, "0")}`,
    count: (index * scale) % 11,
  }));

const SOURCE_DAYS: NonNullable<Data["sourceDaysByMember"]> = [
  { source: "shop", ledgerPartyId: MEMBER_A, days: sampleDays(14, 3) },
  { source: "shop", ledgerPartyId: MEMBER_B, days: sampleDays(8, 5) },
  { source: "parcel", ledgerPartyId: MEMBER_A, days: sampleDays(14, 7) },
  { source: "google-calendar", ledgerPartyId: null, days: sampleDays(14, 4) },
];

const SHOP_TIMELINE: Data["shopTimeline"] = {
  connectedMembers: 2,
  activeRetryAt: null,
  totalUpstream429s: 1,
  totalLocalDeferrals: 2,
  recentWindows: [0, 1].map((index) => ({
    runId: null,
    ledgerPartyId: index ? MEMBER_B : MEMBER_A,
    mode: index ? "backfill" : "incremental",
    windowFrom: "2026-12-01T00:00:00.000Z",
    windowTo: "2026-12-16T00:00:00.000Z",
    completedAt: `2026-12-1${7 - index}T18:00:00.000Z`,
    nativeOrders: 3,
    emailOrders: 1,
    standaloneShipments: 0,
    linkedPurchases: 2,
    pagesFetched: 4,
    upstream429Count: index,
    localDeferralCount: 0,
  })),
};

const PARCEL_TIMELINE: Data["parcelTimeline"] = {
  connectedMembers: 2,
  unavailableAccounts: 1,
  activeRetryAt: null,
  totalUpstream429s: 1,
  totalLocalDeferrals: 0,
  capWarningAccounts: [
    { ledgerPartyId: MEMBER_B, recentDeliveryCount: 172, capReachedAt: null },
  ],
  activeQuota: { readUsed: 4, readLimit: 36, addUsed: 3, addLimit: 30 },
  recentReceipts: [null, "Sample outage"].map((error, index) => ({
    runId: null,
    ledgerPartyId: index ? MEMBER_B : MEMBER_A,
    mode: index ? "manual" : "hourly",
    deliveriesSeen: 40,
    registeredCount: 2,
    updatedShipments: 3,
    standaloneShipments: 0,
    upstream429Count: 0,
    localDeferralCount: 0,
    capWarning: false,
    error,
    warning: null,
    completedAt: `2026-12-17T1${7 - index}:00:00.000Z`,
  })),
};

const CALENDAR_TIMELINE: Data["googleCalendarTimeline"] = {
  connectedAccounts: 1,
  enabledCalendars: 3,
  failingCalendars: 1,
  authRequiredCalendars: 1,
  lastSuccessAt: "2026-12-17T18:00:00.000Z",
  recentReceipts: (["ok", "auth_required", "error"] as const).map(
    (status, index) => ({
      createdAt: `2026-12-17T1${7 - index}:00:00.000Z`,
      sourceName: index === 2 ? null : "Household",
      ledgerPartyId: index ? null : MEMBER_A,
      trigger: index ? "manual" : "scheduled",
      status,
      errorMessage: status === "ok" ? null : "Sample refusal",
      errorCode: null,
      sourceKind: index === 2 ? null : "google",
      eventsUpserted: 4,
      eventsDeleted: 1,
      durationMs: 2_400,
    }),
  ),
};

/** The Parcel cap note names a member by pill; its title is seeded here. */
function seededTitleClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const title: ReferenceTitle = {
    title: "Robin Park",
    emoji: null,
    qualifier: null,
    fact: null,
  };
  client.setQueryData<ReferenceTitle>(
    referenceTitleQueryOptions("ledgerParty", MEMBER_B).queryKey,
    title,
  );
  return client;
}

function SourceSyncsSpecimen() {
  const scope = useSampleScope();
  const [client] = useState(seededTitleClient);
  const [retryAt] = useState(() => hoursFromNow(2));
  return (
    <QueryClientProvider client={client}>
      <div className="grid min-w-0 gap-6" onClickCapture={interceptLinks}>
        <MemberViewToggle view={scope.view} onChange={scope.setView} />
        <ShopSyncTimeline
          timeline={SHOP_TIMELINE}
          scope={scope}
          days={SOURCE_DAYS}
        />
        <ParcelSyncPanel
          timeline={{ ...PARCEL_TIMELINE, activeRetryAt: retryAt }}
          scope={scope}
          days={SOURCE_DAYS}
        />
        <GoogleCalendarSyncPanel
          timeline={CALENDAR_TIMELINE}
          scope={scope}
          days={SOURCE_DAYS}
        />
        <Demo label="SourceDaysChart with no receipts" stack>
          <SourceDaysChart
            entries={[]}
            source="shop"
            noun={{ one: "sync", many: "syncs" }}
            scope={scope}
          />
        </Demo>
      </div>
    </QueryClientProvider>
  );
}

function IntakeLedgersSpecimen() {
  return (
    <div className="grid min-w-0 gap-6">
      <BankBalanceSheet
        bank={{
          declaredRows: 200,
          retainedMemberships: 198,
          uniqueOccurrences: 190,
          acceptedTransactions: 185,
          allocatedPurchases: 170,
          heldOrReviewCount: 2,
          unmatchedCount: 3,
        }}
      />
      <AttachmentSearch
        attachments={{
          totalImages: 60,
          photoVectorsReady: 40,
          photoVectorsPending: 5,
          photoVectorsBackingOff: 3,
          photoVectorsParked: 2,
          pdfTotal: 10,
          pdfMarkdownCached: 9,
          textVectorsReady: 300,
          textVectorsStale: 10,
          textVectorsMissing: 5,
        }}
      />
    </div>
  );
}

export const systemSpecimens = {
  "quality-values": QualityValuesSpecimen,
  "freshness-recovery": FreshnessRecoverySpecimen,
  "source-tables": SourceTablesSpecimen,
  "source-syncs": SourceSyncsSpecimen,
  "intake-ledgers": IntakeLedgersSpecimen,
};
