import {
  parseShortcodeFor,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MailCoverage,
  MailCoverageRow,
} from "@cubby/schemas/mail-coverage";
import type { MailImportStatus } from "@cubby/schemas/mail-import-settings";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { SYNC_ACTIVITY_DAYS } from "@cubby/schemas/sync-activity";

import { shiftPlainDate } from "~/lib/household-date";

const ALEX_ID = parseShortcodeFor("ledgerParty", "LPY-4K7M");
export const SAM_ID = parseShortcodeFor("ledgerParty", "LPY-8N3P");
export const ALEX_MAILBOX = "alex@example.test";
export const SAM_MAILBOX = "sam@example.test";

const VENDOR_A = parseShortcodeFor("vendor", "VEN-4K7M");
const VENDOR_B = parseShortcodeFor("vendor", "VEN-8N3P");
const VENDOR_C = parseShortcodeFor("vendor", "VEN-2Q9W");
const VENDOR_D = parseShortcodeFor("vendor", "VEN-6R4T");
const VENDOR_E = parseShortcodeFor("vendor", "VEN-9X2K");
const VENDOR_ACCOUNT_A2 = parseShortcodeFor("vendorAccount", "VACCT-4K7M");
const RUN_1 = parseShortcodeFor("run", "RUN-4K7M");
const RUN_2 = parseShortcodeFor("run", "RUN-8N3P");
export const RUN_QUEUED = parseShortcodeFor("run", "RUN-9X2K");
const EMAIL_1 = parseShortcodeFor("email", "EML-4K7M");
const PURCHASE_1 = parseShortcodeFor("purchase", "PUR-4K7M");

export const SYNTHETIC_VENDORS = {
  hardware: VENDOR_A,
  market: VENDOR_B,
  supply: VENDOR_C,
  roasters: VENDOR_D,
  textiles: VENDOR_E,
} as const;

function syntheticDays(endDay: string, seed: number) {
  return Array.from({ length: SYNC_ACTIVITY_DAYS }, (_, idx) => {
    const day = shiftPlainDate(endDay, -(SYNC_ACTIVITY_DAYS - 1 - idx));
    const received = 12 + ((idx * 7 + seed * 5) % 24);
    const linked = Math.min(received, 2 + ((idx * 3 + seed) % 8));
    return { day, received, linked };
  });
}

function syntheticSearchDays(endDay: string, seed: number) {
  return Array.from({ length: SYNC_ACTIVITY_DAYS }, (_, idx) => ({
    day: shiftPlainDate(endDay, -(SYNC_ACTIVITY_DAYS - 1 - idx)),
    count: (idx + seed) % 4 === 0 ? 0 : 3 + ((idx * 5 + seed) % 14),
  }));
}

export const syntheticRoster = {
  users: [],
  parties: [
    { shortcode: ALEX_ID, name: "Alex Example", userId: "user-alex" },
    { shortcode: SAM_ID, name: "Sam Example", userId: "user-sam" },
  ],
};

function makeRow(
  overrides: Partial<MailCoverageRow> & {
    key: string;
    vendorId: MailCoverageRow["vendorId"];
    vendorName: string;
    mailboxId: string;
    memberId: LedgerPartyShortcode;
  },
): MailCoverageRow {
  return {
    vendorAccountId: null,
    vendorAccountName: null,
    searchTerms: [
      `from:orders@${overrides.vendorName.toLowerCase().replace(/\s+/g, "-")}.example`,
    ],
    domains: [
      `${overrides.vendorName.toLowerCase().replace(/\s+/g, "-")}.example`,
    ],
    senderAddresses: [
      `orders@${overrides.vendorName.toLowerCase().replace(/\s+/g, "-")}.example`,
    ],
    state: "complete",
    searchesCompleted: 2,
    searchesTotal: 2,
    searches: [
      {
        query: `from:orders@${overrides.vendorName.toLowerCase().replace(/\s+/g, "-")}.example`,
        state: "complete",
        completedAt: "2026-12-28T16:00:00Z",
        runId: RUN_1,
        queuePosition: null,
      },
    ],
    searchGap: null,
    queue: { state: "idle", position: null, runId: null, reason: null },
    lastSearchedAt: "2026-12-28T16:00:00Z",
    controlledRun: null,
    scanned: 24,
    classified: 24,
    retained: 10,
    linkedEmails: 8,
    linkedRetainedEmails: 6,
    unlinkedOrderEmails: 0,
    linkedPurchases: 6,
    linkedPurchaseIds: [PURCHASE_1],
    unallocatedCharges: { count: 0, amount: 0 },
    ...overrides,
  };
}

export function buildSyntheticMailCoverage(options?: {
  samCanControl?: boolean;
  emptyCharges?: boolean;
  shopOrderCount?: number;
  omitSearchDays?: boolean;
  samEnabled?: boolean;
  extraAlexVendors?: number;
  duplicateVendorAccountRow?: boolean;
}): MailCoverage {
  const samCanControl = options?.samCanControl ?? true;
  const emptyCharges = options?.emptyCharges ?? false;
  const shopOrderCount = options?.shopOrderCount ?? 4;
  const samEnabled = options?.samEnabled ?? false;
  const extraAlexVendors = options?.extraAlexVendors ?? 0;
  const duplicateVendorAccountRow = options?.duplicateVendorAccountRow ?? false;
  const today = "2026-12-30";

  const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const encodeCode = (seed: number) => {
    let n = seed;
    let code = "";
    for (let d = 0; d < 4; d++) {
      code = alphabet[n % alphabet.length]! + code;
      n = Math.floor(n / alphabet.length);
    }
    return code;
  };

  const rows: MailCoverageRow[] = [
    makeRow({
      key: `${VENDOR_A}:${ALEX_MAILBOX}`,
      vendorId: VENDOR_A,
      vendorName: "Fixture Hardware",
      mailboxId: ALEX_MAILBOX,
      memberId: ALEX_ID,
      unallocatedCharges: emptyCharges
        ? { count: 0, amount: 0 }
        : { count: 3, amount: 245.5 },
      unlinkedOrderEmails: 4,
      linkedPurchases: 14,
      weeklyMail: [1, 2, 0, 3, 1, 2, 4, 1, 0, 2, 3, 2],
    }),
    ...(duplicateVendorAccountRow
      ? [
          makeRow({
            key: `${VENDOR_A}:${ALEX_MAILBOX}:${VENDOR_ACCOUNT_A2}`,
            vendorId: VENDOR_A,
            vendorName: "Fixture Hardware",
            vendorAccountId: VENDOR_ACCOUNT_A2,
            vendorAccountName: "Fixture Hardware · Workshop",
            mailboxId: ALEX_MAILBOX,
            memberId: ALEX_ID,
            unlinkedOrderEmails: 2,
            linkedPurchases: 4,
          }),
        ]
      : []),
    makeRow({
      key: `${VENDOR_B}:${ALEX_MAILBOX}`,
      vendorId: VENDOR_B,
      vendorName: "Northwind Market",
      mailboxId: ALEX_MAILBOX,
      memberId: ALEX_ID,
      unlinkedOrderEmails: 9,
      linkedPurchases: 42,
      weeklyMail: [4, 5, 3, 6, 4, 7, 5, 4, 6, 3, 5, 4],
      controlledRun: {
        id: RUN_2,
        status: "running",
        queued: false,
        phase: "fetching",
        from: "2026-11-01",
        to: "2026-12-30",
        imports: {
          running: 1,
          paused: 0,
          needsReview: 0,
          failed: 0,
          completed: 2,
        },
      },
    }),
    ...Array.from({ length: extraAlexVendors }, (_, idx) => {
      const vendorId = parseShortcodeFor(
        "vendor",
        `VEN-${encodeCode(120 + idx)}`,
      );
      const label = `Synthetic Vendor ${String(idx + 1).padStart(2, "0")}`;
      return makeRow({
        key: `${vendorId}:${ALEX_MAILBOX}`,
        vendorId,
        vendorName: label,
        mailboxId: ALEX_MAILBOX,
        memberId: ALEX_ID,
        unlinkedOrderEmails: 1,
        linkedPurchases: 3,
      });
    }),
    makeRow({
      key: `${VENDOR_C}:${ALEX_MAILBOX}`,
      vendorId: VENDOR_C,
      vendorName: "Cedar Supply",
      mailboxId: ALEX_MAILBOX,
      memberId: ALEX_ID,
      state: "no_search_identity",
      searchTerms: [],
      domains: [],
      senderAddresses: [],
      searchesCompleted: 0,
      searchesTotal: 0,
      searches: [],
      lastSearchedAt: null,
      linkedPurchases: 2,
      searchGap: {
        problem: "No website or verified order sender on this Vendor",
        fix: "add_identity",
      },
    }),
    makeRow({
      key: `${VENDOR_D}:${SAM_MAILBOX}`,
      vendorId: VENDOR_D,
      vendorName: "Beacon Roasters",
      mailboxId: SAM_MAILBOX,
      memberId: SAM_ID,
      unallocatedCharges: emptyCharges
        ? { count: 0, amount: 0 }
        : { count: 2, amount: 88.25 },
      unlinkedOrderEmails: 3,
      linkedPurchases: 5,
      searchesCompleted: 0,
      searchesTotal: 2,
      lastSearchedAt: null,
    }),
    makeRow({
      key: `${VENDOR_E}:${SAM_MAILBOX}`,
      vendorId: VENDOR_E,
      vendorName: "Harbor Textiles",
      mailboxId: SAM_MAILBOX,
      memberId: SAM_ID,
      state: "no_search_identity",
      searchTerms: [],
      domains: [],
      senderAddresses: [],
      searchesCompleted: 0,
      searchesTotal: 0,
      searches: [],
      lastSearchedAt: null,
      linkedPurchases: 0,
      searchGap: {
        problem: "Shared sender domain needs attribution",
        fix: "attribute_sender",
      },
    }),
  ];

  const shopVendors = [
    {
      id: VENDOR_A,
      name: "Fixture Hardware",
      domain: "fixture-hardware.example",
    },
    {
      id: VENDOR_B,
      name: "Northwind Market",
      domain: "northwind-market.example",
    },
    {
      id: VENDOR_D,
      name: "Beacon Roasters",
      domain: "beacon-roasters.example",
    },
  ] as const;

  const orderCoverageLeads: MailCoverage["orderCoverageLeads"] = Array.from(
    { length: shopOrderCount },
    (_, idx) => {
      const v = shopVendors[idx % shopVendors.length]!;
      const isSam = idx % 3 === 2;
      const num = String(idx + 1).padStart(4, "0");
      return {
        shopOrderId: parseShortcodeFor(
          "shopOrder",
          `SHO-${encodeCode(idx + 1)}`,
        ),
        vendorId: v.id,
        vendorName: v.name,
        vendorDomain: v.domain,
        placedDate: shiftPlainDate(today, -(idx % 45)),
        orderRef: `SYN-ORD-${num}`,
        sourceKind: "shop_order",
        memberId: isSam ? SAM_ID : ALEX_ID,
      };
    },
  );

  const alexSenderAttr = {
    sender: "receipts@synthetic-tools.example",
    state: "unmapped" as const,
    origin: null,
    vendorId: null,
    vendors: [],
    evidenceCount: 0,
    evidence: [],
  };
  const samSenderAttr = {
    sender: "orders@synthetic-goods.example",
    state: "disputed" as const,
    origin: "learned" as const,
    vendorId: null,
    vendors: [{ id: VENDOR_D, name: "Beacon Roasters" }],
    evidenceCount: 1,
    evidence: [
      {
        emailId: EMAIL_1,
        purchaseId: PURCHASE_1,
        vendorId: VENDOR_D,
        vendorName: "Beacon Roasters",
      },
    ],
  };

  return {
    mailboxes: [
      {
        mailboxId: ALEX_MAILBOX,
        memberId: ALEX_ID,
        memberName: "Alex Example",
        label: "Alex · Gmail",
        enabled: true,
        isSelf: true,
        canControl: true,
      },
      {
        mailboxId: SAM_MAILBOX,
        memberId: SAM_ID,
        memberName: "Sam Example",
        label: "Sam · Gmail",
        enabled: samEnabled,
        isSelf: false,
        canControl: samCanControl,
      },
    ],
    discovery: [
      {
        mailboxId: ALEX_MAILBOX,
        lastPolledAt: "2026-12-30T19:30:00Z",
        newMailCatchupPending: false,
        runId: null,
        runStatus: null,
        searchesCompleted: 140,
        searchesTotal: 260,
        searchDays: options?.omitSearchDays
          ? []
          : syntheticSearchDays(today, 2),
        scanned: 1200,
        classified: 1180,
        retained: 240,
        pending: 12,
        unsettled: 5,
        imported: 190,
        sellerUnresolved: 14,
      },
      {
        mailboxId: SAM_MAILBOX,
        lastPolledAt: samEnabled ? "2026-12-30T19:15:00Z" : null,
        newMailCatchupPending: samEnabled ? false : null,
        runId: null,
        runStatus: null,
        searchesCompleted: samEnabled ? 48 : 0,
        searchesTotal: 190,
        searchDays:
          options?.omitSearchDays || !samEnabled
            ? []
            : syntheticSearchDays(today, 5),
        scanned: 0,
        classified: 0,
        retained: 0,
        pending: 0,
        unsettled: 0,
        imported: 0,
        sellerUnresolved: 4,
      },
    ],
    rows,
    orderCoverageLeads,
    senderAttributions: [alexSenderAttr, samSenderAttr],
    senderCoverage: [
      {
        mailboxId: ALEX_MAILBOX,
        sender: alexSenderAttr.sender,
        attribution: alexSenderAttr,
        query: `from:${alexSenderAttr.sender}`,
        state: "complete",
        completedAt: "2026-12-27T12:00:00Z",
        runId: RUN_1,
        scanned: 31,
        classified: 30,
        retained: 14,
        related: 14,
        imported: 0,
        linkedEmails: 0,
        linkedPurchases: 0,
        sellerUnresolved: 14,
      },
      {
        mailboxId: SAM_MAILBOX,
        sender: samSenderAttr.sender,
        attribution: samSenderAttr,
        query: `from:${samSenderAttr.sender}`,
        state: "not_started",
        completedAt: null,
        runId: null,
        scanned: 9,
        classified: 9,
        retained: 4,
        related: 4,
        imported: 0,
        linkedEmails: 0,
        linkedPurchases: 0,
        sellerUnresolved: 4,
      },
    ],
    unmatchedMerchants: emptyCharges
      ? []
      : [
          {
            mailboxId: ALEX_MAILBOX,
            key: "synthetic-bistro",
            merchant: "SYNTHETIC BISTRO CO",
            charges: 2,
            amount: 64.75,
            candidates: [{ id: VENDOR_B, name: "Northwind Market" }],
            state: "not_started",
            completedAt: null,
            runId: null,
          },
          {
            mailboxId: SAM_MAILBOX,
            key: "synthetic-bakery",
            merchant: "SYNTHETIC BAKERY LLC",
            charges: 1,
            amount: 32.0,
            candidates: [],
            state: "complete",
            completedAt: "2026-12-20T10:00:00Z",
            runId: RUN_1,
          },
        ],
    unresolvedEmails: [
      {
        id: EMAIL_1,
        mailboxId: ALEX_MAILBOX,
        sender: alexSenderAttr.sender,
        subject: "Your synthetic receipt #401",
        receivedAt: "2026-12-26T15:00:00Z",
      },
    ],
  };
}

export function buildSyntheticOverview(options?: {
  omitMailByMember?: boolean;
}): SourcesOverview {
  const today = "2026-12-30";
  return {
    meta: {
      computedAt: "2026-12-30T19:57:00Z",
      fromCache: true,
      nightMode: false,
      quietHoursActive: false,
      quietHoursUntil: null,
    },
    sourceStatuses: [],
    data: {
      sources: [],
      globalEmailFunnel: {
        known: 1200,
        related: 240,
        disregarded: 960,
        bodyDropped: 10,
        previewReady: 0,
        previewSkipped: 20,
        accepted: 180,
        linked: 190,
        failed: 2,
        pending: 12,
        unsettled: 5,
        approximateInboxNote: "Synthetic snapshot note.",
      },
      mailImportQueue: {
        readyToImport: 4,
        waitingClassification: 2,
        researching: 1,
        activeRuns: 1,
        maxActiveRuns: 4,
        oldestReadyReceivedAt: null,
        newestReadyReceivedAt: null,
        lastHourCompletedRuns: 1,
        lastHourCompletedEmails: 5,
        lastHourAvgEmailsPerRun: 5,
        lastHourMedianDurationSec: 30,
      },
      ...(options?.omitMailByMember
        ? {}
        : {
            mailByMember: [
              {
                ledgerPartyId: ALEX_ID,
                funnel: {
                  known: 1200,
                  related: 240,
                  linked: 190,
                  failed: 2,
                  pending: 12,
                },
                queue: {
                  readyToImport: 4,
                  waitingClassification: 2,
                  researching: 1,
                  activeRuns: 1,
                },
                days: syntheticDays(today, 1),
              },
              {
                ledgerPartyId: SAM_ID,
                funnel: {
                  known: 0,
                  related: 0,
                  linked: 0,
                  failed: 0,
                  pending: 0,
                },
                queue: {
                  readyToImport: 0,
                  waitingClassification: 0,
                  researching: 0,
                  activeRuns: 0,
                },
                days: [],
              },
            ],
          }),
      coverageCalendar: [],
      shopTimeline: {
        connectedMembers: 2,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        recentWindows: [],
      },
      parcelTimeline: {
        connectedMembers: 0,
        unavailableAccounts: 0,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        capWarningAccounts: [],
        activeQuota: { readUsed: 0, readLimit: 18, addUsed: 0, addLimit: 15 },
        recentReceipts: [],
      },
      googleCalendarTimeline: {
        connectedAccounts: 0,
        enabledCalendars: 0,
        failingCalendars: 0,
        authRequiredCalendars: 0,
        lastSuccessAt: null,
        recentReceipts: [],
      },
      messageIntakeTimeline: {
        last7Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        last30Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        recent: [],
      },
      providerGates: [],
      purchaseConvergence: {
        total: 0,
        threeWayMatched: 0,
        twoWayMatched: 0,
        singleSource: 0,
        shippingNotExpected: 0,
        missingEvidence: 0,
        recent: [],
      },
      orderRecoveryInbox: [],
      bankBalanceSheet: {
        declaredRows: 0,
        retainedMemberships: 0,
        uniqueOccurrences: 0,
        acceptedTransactions: 0,
        allocatedPurchases: 0,
        heldOrReviewCount: 0,
        unmatchedCount: 0,
      },
      attachmentSearch: {
        totalImages: 0,
        photoVectorsReady: 0,
        photoVectorsPending: 0,
        photoVectorsBackingOff: 0,
        photoVectorsParked: 0,
        pdfTotal: 0,
        pdfMarkdownCached: 0,
        textVectorsReady: 0,
        textVectorsStale: 0,
        textVectorsMissing: 0,
      },
    },
  };
}

export function buildSyntheticMailImportStatus(
  mailboxId: string,
  options?: {
    enabled?: boolean;
    historicalEnabled?: boolean;
    householdReceiptLookup?: boolean;
  },
): MailImportStatus {
  const isAlex = mailboxId === ALEX_MAILBOX;
  return {
    historicalEnabled: options?.historicalEnabled ?? true,
    mailboxes: [
      {
        mailboxId,
        label: isAlex ? "Alex · Gmail" : "Sam · Gmail",
        enabled: options?.enabled ?? isAlex,
        householdReceiptLookup: options?.householdReceiptLookup ?? false,
        searches: {
          vendors: { completed: isAlex ? 120 : 0, total: 200 },
          charges: { completed: isAlex ? 15 : 0, total: 40 },
          senders: { completed: isAlex ? 5 : 0, total: 20 },
          inProgress: null,
          nextPending: [],
        },
        searchDays: [],
        lastSearchAt: isAlex ? "2026-12-28T16:00:00Z" : null,
        lastCheckedAt: isAlex ? "2026-12-30T19:30:00Z" : null,
      },
    ],
  };
}
