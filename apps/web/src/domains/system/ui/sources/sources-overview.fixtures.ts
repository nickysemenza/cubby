import {
  ledgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { SYNC_ACTIVITY_DAYS } from "@cubby/schemas/sync-activity";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";

import type { WorkDiagnosticsData } from "./source-recovery-model";

/** Synthetic Sources snapshots for the Overview tests. */
const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const daysAgo = (days: number) =>
  new Date(NOW - days * 24 * 60 * 60_000).toISOString();

const ALEX = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SAM = parseShortcodeFor("ledgerParty", "LPY-8N3P");

export const ROSTER = {
  users: [],
  parties: [
    { shortcode: ALEX, name: "Alex Example", userId: "user-alex" },
    { shortcode: SAM, name: "Sam Example", userId: "user-sam" },
  ],
};

export const syntheticOverview: SourcesOverview = {
  meta: {
    computedAt: at(-4),
    fromCache: false,
    nightMode: false,
    quietHoursActive: false,
    quietHoursUntil: null,
  },
  sourceStatuses: [
    {
      key: "monarch",
      lastReportedAt: daysAgo(10),
      lastSuccessfulCheckAt: daysAgo(10),
      lastNewEvidenceAt: daysAgo(10),
      connected: null,
      state: "overdue",
    },
    {
      key: "browser_capture",
      lastReportedAt: at(-180),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: at(-180),
      connected: true,
      state: "ok",
    },
    {
      key: "order_export",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: null,
      state: "never",
    },
    {
      key: "statement_import",
      lastReportedAt: daysAgo(14),
      lastSuccessfulCheckAt: daysAgo(14),
      lastNewEvidenceAt: daysAgo(14),
      connected: null,
      state: "ok",
    },
    {
      key: "home_assistant",
      lastReportedAt: daysAgo(12),
      lastSuccessfulCheckAt: daysAgo(12),
      lastNewEvidenceAt: daysAgo(13),
      connected: null,
      state: "ok",
    },
    {
      key: "water_portal",
      lastReportedAt: daysAgo(36),
      lastSuccessfulCheckAt: daysAgo(36),
      lastNewEvidenceAt: daysAgo(37),
      connected: null,
      state: "overdue",
    },
    {
      key: "utility_bills",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: null,
      state: "never",
    },
    {
      key: "gmail",
      lastReportedAt: at(-12),
      lastSuccessfulCheckAt: at(-12),
      lastNewEvidenceAt: at(-50),
      connected: true,
      state: "ok",
    },
    {
      key: "shop",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: false,
      state: "not_connected",
    },
    {
      key: "parcel",
      lastReportedAt: at(-25),
      lastSuccessfulCheckAt: at(-25),
      lastNewEvidenceAt: daysAgo(1),
      connected: true,
      state: "ok",
    },
    {
      key: "tracking_links",
      lastReportedAt: at(-40),
      lastSuccessfulCheckAt: at(-40),
      lastNewEvidenceAt: daysAgo(2),
      connected: null,
      state: "ok",
    },
    {
      key: "google_calendar",
      lastReportedAt: at(-10),
      lastSuccessfulCheckAt: at(-10),
      lastNewEvidenceAt: at(-10),
      connected: true,
      state: "ok",
    },
    {
      key: "messages",
      lastReportedAt: at(-95),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: daysAgo(1),
      connected: null,
      state: "ok",
    },
    {
      key: "health",
      lastReportedAt: at(-35),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: true,
      state: "ok",
    },
  ],
  data: {
    sources: [],
    globalEmailFunnel: {
      known: 900,
      related: 120,
      disregarded: 780,
      bodyDropped: 3,
      previewReady: 110,
      previewSkipped: 6,
      accepted: 104,
      linked: 98,
      failed: 0,
      pending: 4,
      unsettled: 8,
      approximateInboxNote: "Synthetic inbox totals.",
    },
    mailImportQueue: {
      readyToImport: 6,
      waitingClassification: 2,
      researching: 4,
      activeRuns: 1,
      maxActiveRuns: 4,
      oldestReadyReceivedAt: at(-60),
      newestReadyReceivedAt: at(-5),
      lastHourCompletedRuns: 2,
      lastHourCompletedEmails: 18,
      lastHourAvgEmailsPerRun: 9,
      lastHourMedianDurationSec: 45,
    },
    coverageCalendar: [],
    shopTimeline: {
      connectedMembers: 0,
      activeRetryAt: null,
      totalUpstream429s: 0,
      totalLocalDeferrals: 0,
      recentWindows: [],
    },
    providerGates: [
      {
        gateKey: "gmail:LPY-2345",
        provider: "gmail",
        label: "Gmail · Fixture Member",
        connected: true,
        status: "open",
        blockedUntil: null,
        streak: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastErrorDetail: null,
        waitingRunCount: 0,
        updatedAt: null,
      },
    ],
    purchaseConvergence: {
      total: 10,
      threeWayMatched: 8,
      twoWayMatched: 1,
      singleSource: 1,
      shippingNotExpected: 0,
      missingEvidence: 0,
      recent: [],
    },
    orderRecoveryInbox: [],
    bankBalanceSheet: {
      declaredRows: 200,
      retainedMemberships: 198,
      uniqueOccurrences: 190,
      acceptedTransactions: 185,
      allocatedPurchases: 170,
      heldOrReviewCount: 2,
      unmatchedCount: 0,
    },
    attachmentSearch: {
      totalImages: 60,
      photoVectorsReady: 60,
      photoVectorsPending: 0,
      photoVectorsBackingOff: 0,
      photoVectorsParked: 0,
      pdfTotal: 10,
      pdfMarkdownCached: 10,
      textVectorsReady: 300,
      textVectorsStale: 0,
      textVectorsMissing: 0,
    },
    parcelTimeline: {
      connectedMembers: 1,
      unavailableAccounts: 0,
      activeRetryAt: null,
      totalUpstream429s: 0,
      totalLocalDeferrals: 0,
      capWarningAccounts: [],
      activeQuota: { readUsed: 2, readLimit: 18, addUsed: 1, addLimit: 15 },
      recentReceipts: [],
    },
    googleCalendarTimeline: {
      connectedAccounts: 1,
      enabledCalendars: 2,
      failingCalendars: 0,
      authRequiredCalendars: 0,
      lastSuccessAt: at(-10),
      recentReceipts: [
        {
          sourceName: "Personal",
          sourceKind: "google",
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          trigger: "scheduled",
          status: "ok",
          eventsUpserted: 4,
          eventsDeleted: 0,
          durationMs: 220,
          errorCode: null,
          errorMessage: null,
          createdAt: at(-10),
        },
      ],
    },
    messageIntakeTimeline: {
      last7Days: {
        total: 3,
        queued: 0,
        recorded: 3,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 0,
      },
      last30Days: {
        total: 12,
        queued: 0,
        recorded: 12,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 0,
      },
      recent: [],
    },
  },
};

export const emptyDiagnostics: WorkDiagnosticsData = {
  observedAt: at(0),
  quietHoursActive: false,
  quietHoursUntil: null,
  sources: {
    runsAvailable: true,
    providersAvailable: true,
    unavailableIntegrityChecks: [],
  },
  otherMemberStuckWork: false,
  groups: [],
  failures: [],
  lastFinishedAt: at(-5),
  writeGate: {
    observedAt: at(0),
    waiting: 0,
    longestCurrentWaitMs: null,
    holderTransactionAgeMs: null,
    retainedRefusalCount: 0,
    refusalCount: null,
  },
  retainedWriteFailures: [],
};

type Data = NonNullable<SourcesOverview["data"]>;

const today = householdLocalDate(new Date(NOW));
const dayList = (length: number) =>
  Array.from({ length }, (_, index) =>
    shiftPlainDate(today, index + 1 - length),
  );
const wave = (index: number, size: number) =>
  Math.round(size * (1 + Math.sin(index * 1.7)) * (index % 7 === 3 ? 0 : 1));
const counts = (size: number, length = SYNC_ACTIVITY_DAYS) =>
  dayList(length).map((day, index) => ({ day, count: wave(index, size) }));

const gate = (
  provider: Data["providerGates"][number]["provider"],
  scope: string,
  label: string,
  overrides: Partial<Data["providerGates"][number]> = {},
): Data["providerGates"][number] => ({
  gateKey: `${provider}:${scope}`,
  provider,
  label,
  connected: true,
  status: "open",
  blockedUntil: null,
  streak: 0,
  upstream429Count: 0,
  localDeferralCount: 0,
  lastErrorDetail: null,
  waitingRunCount: 0,
  updatedAt: null,
  ...overrides,
});

const shopWindow = (
  ledgerPartyId: typeof ALEX,
  completedAt: string,
): Data["shopTimeline"]["recentWindows"][number] => ({
  runId: null,
  ledgerPartyId,
  mode: "incremental",
  windowFrom: daysAgo(7),
  windowTo: completedAt,
  completedAt,
  nativeOrders: 2,
  emailOrders: 1,
  standaloneShipments: 0,
  linkedPurchases: 2,
  pagesFetched: 1,
  upstream429Count: 0,
  localDeferralCount: 0,
});

const base = syntheticOverview.data!;
const utcDays = dayList(7);

/**
 * Two members with every per-member field: Alex's mail has a failure, Sam's
 * Shop is rate limited, and only Sam forwards texts.
 */
export const twoMemberOverview: SourcesOverview = {
  ...syntheticOverview,
  sourceStatuses: syntheticOverview.sourceStatuses.map((status) =>
    status.key === "shop"
      ? {
          ...status,
          connected: true,
          state: "ok",
          lastSuccessfulCheckAt: at(-20),
          lastReportedAt: at(-20),
          lastNewEvidenceAt: at(-300),
        }
      : status,
  ),
  data: {
    ...base,
    globalEmailFunnel: { ...base.globalEmailFunnel, failed: 3 },
    mailByMember: [
      {
        ledgerPartyId: ALEX,
        funnel: { known: 600, related: 80, linked: 65, failed: 3, pending: 2 },
        queue: {
          readyToImport: 4,
          waitingClassification: 1,
          researching: 2,
          activeRuns: 1,
        },
        days: counts(4).map(({ day, count }) => ({
          day,
          received: count,
          linked: Math.floor(count * 0.7),
        })),
      },
      {
        ledgerPartyId: SAM,
        funnel: { known: 300, related: 40, linked: 33, failed: 0, pending: 2 },
        queue: {
          readyToImport: 2,
          waitingClassification: 1,
          researching: 2,
          activeRuns: 0,
        },
        days: counts(2).map(({ day, count }) => ({
          day,
          received: count,
          linked: Math.floor(count * 0.5),
        })),
      },
    ],
    sourceDaysByMember: [
      { source: "shop", ledgerPartyId: ALEX, days: counts(3) },
      { source: "shop", ledgerPartyId: SAM, days: counts(5, 12) },
      { source: "parcel", ledgerPartyId: ALEX, days: counts(8) },
      { source: "google-calendar", ledgerPartyId: ALEX, days: counts(6) },
      { source: "google-calendar", ledgerPartyId: SAM, days: counts(4) },
      { source: "google-calendar", ledgerPartyId: null, days: counts(1) },
      { source: "messages", ledgerPartyId: SAM, days: counts(1, 20) },
    ],
    receiptHistory: {
      shop: utcDays.map((day, index) => ({
        day,
        receipts: 4,
        upstream429Count: index === 5 ? 3 : 0,
        localDeferralCount: index % 2,
      })),
      parcel: utcDays.map((day) => ({
        day,
        receipts: 9,
        upstream429Count: 0,
        localDeferralCount: 1,
      })),
      "google-calendar": utcDays.map((day) => ({
        day,
        receipts: 8,
        upstream429Count: 0,
        localDeferralCount: null,
      })),
      messages: utcDays.map((day) => ({
        day,
        receipts: 1,
        upstream429Count: null,
        localDeferralCount: null,
      })),
    },
    activityHistory: utcDays.map((day, index) => ({
      day,
      emailsAdded: wave(index, 6),
      bankImports: index === 2 ? 1 : 0,
      photosLastEmbedded: wave(index, 3),
      calDavWrites: wave(index, 2),
    })),
    shopTimeline: {
      ...base.shopTimeline,
      connectedMembers: 2,
      activeRetryAt: at(12),
      totalUpstream429s: 3,
      recentWindows: [shopWindow(SAM, at(-20)), shopWindow(ALEX, at(-180))],
    },
    googleCalendarTimeline: {
      ...base.googleCalendarTimeline,
      recentReceipts: base.googleCalendarTimeline.recentReceipts.map(
        (receipt) => ({ ...receipt, ledgerPartyId: ALEX }),
      ),
    },
    providerGates: [
      gate("gmail", ALEX, "Gmail · Alex Example"),
      gate("gmail", SAM, "Gmail · Sam Example"),
      gate("shop", ALEX, "Shop · Alex Example"),
      gate("shop", SAM, "Shop · Sam Example", {
        status: "rate_limited",
        blockedUntil: at(12),
        upstream429Count: 3,
        lastErrorDetail: "Synthetic 429: slow down",
      }),
      gate("parcel", ALEX, "Parcel · Alex Example"),
      gate("ai", "gateway", "AI gateway"),
    ],
    purchaseConvergence: { ...base.purchaseConvergence, missingEvidence: 2 },
    orderRecoveryInbox: ([[ALEX], [SAM], []] as const).map(
      (ledgerPartyIds, index) => ({
        kind: "unallocated_charge",
        vendorName: `Fixture Store ${index + 1}`,
        vendorShortcode: null,
        orderCount: 1,
        totalCents: 1_000 * (index + 1),
        effort: "low",
        actionLabel: "Review charges",
        targetLink: "/financial-transactions?filters=none",
        ledgerPartyIds: [...ledgerPartyIds],
      }),
    ),
  },
};

/** The same household from a snapshot taken before the per-member fields. */
export const unsplitOverview: SourcesOverview = {
  ...twoMemberOverview,
  data: {
    ...twoMemberOverview.data!,
    mailByMember: undefined,
    sourceDaysByMember: undefined,
    orderRecoveryInbox: twoMemberOverview.data!.orderRecoveryInbox.map(
      (item) => ({ ...item, ledgerPartyIds: undefined }),
    ),
  },
};
