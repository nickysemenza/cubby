import {
  countProgress,
  cursorProgress,
  fractionProgress,
  freshnessProgress,
  type BackgroundOverview,
  type VendorAccountOverview,
} from "@cubby/schemas/background-overview";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";

const PINNED_NOW_ISO = "2026-11-15T20:45:00.000Z";
export const PINNED_NOW_MS = Date.parse(PINNED_NOW_ISO);

const SYNTH_PARTY_A = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SYNTH_PARTY_B = parseShortcodeFor("ledgerParty", "LPY-8N3P");
const SYNTH_VENDOR_A = parseShortcodeFor("vendor", "VEN-4K7M");
const SYNTH_VENDOR_B = parseShortcodeFor("vendor", "VEN-8N3P");
export const SYNTH_ACCOUNT_OWNER = parseShortcodeFor(
  "vendorAccount",
  "VACCT-4K7M",
);
export const SYNTH_ACCOUNT_RESTRICTED = parseShortcodeFor(
  "vendorAccount",
  "VACCT-8N3P",
);
export const SYNTH_RUN_MAIN = parseShortcodeFor("run", "RUN-4K7M");
export const SYNTH_RUN_PREV = parseShortcodeFor("run", "RUN-4K7N");
export const SYNTH_RUN_PARENT = parseShortcodeFor("run", "RUN-4K7P");
const SYNTH_RUN_STUCK = parseShortcodeFor("run", "RUN-4K7Q");

const HOUR_MS = 3_600_000;

function syntheticRunsByHour() {
  const counts = [
    1, 0, 0, 0, 0, 0, 0, 0, 6, 4, 3, 5, 8, 4, 7, 5, 3, 6, 4, 9, 12, 28, 34, 19,
  ];
  return counts.map((count, index) => {
    const hourMs = PINNED_NOW_MS - (23 - index) * HOUR_MS;
    return {
      hourStart: new Date(hourMs).toISOString(),
      count,
      quiet: index < 8,
      partial: index === 23,
    };
  });
}

export function buildSyntheticBackgroundOverview(
  overrides: {
    night?: boolean;
    includeUnknown?: boolean;
  } = {},
): BackgroundOverview {
  const night = overrides.night ?? false;
  const includeUnknown = overrides.includeUnknown ?? false;

  return {
    meta: {
      computedAt: "2026-11-15T20:40:00.000Z",
      fromCache: night,
      nightMode: night,
      quietHoursActive: night,
      quietHoursUntil: night ? "2026-11-16T15:00:00.000Z" : null,
    },
    data: {
      inputComputedAt: {
        sources: "2026-11-15T20:30:00.000Z",
        quality: includeUnknown ? null : "2026-11-15T20:15:00.000Z",
        pulse: "2026-11-15T20:35:00.000Z",
        mailSearches: "2026-11-15T20:20:00.000Z",
      },
      goals: [
        {
          id: "find_old_order_email",
          label: "Find old order email",
          target: "Search mailbox history for older receipts.",
          progress: fractionProgress(120, 300, "searches", {
            detail: "Alex: 120 / 200 · Sam: 0 / 100",
          }),
          secondaryMeasure: null,
          state: "off",
          stateLabel: "Off",
          reason:
            "Search of older mail is turned off. Mail Cubby already holds still imports.",
          nextItemRule: "Searches verified senders when turned on.",
          schedule: null,
          blocker: {
            summary: "Turned off by member",
            actor: "member",
            untilAt: null,
            untilLabel: "Until turned on by a member",
          },
          nextAt: null,
          overlapNote: null,
          sources: [
            {
              id: "find-old:alex",
              label: "Alex · Gmail historical search",
              memberShortcode: SYNTH_PARTY_A,
              progress: fractionProgress(120, 200, "searches"),
              state: "off",
              stateLabel: "Off",
              reason: "Historical search switch is off.",
              blocker: "Historical search switch is off",
              nextAt: null,
              accounts: [],
              accountsTotal: 0,
              accountsTruncated: false,
            },
          ],
        },
        {
          id: "read_new_mail",
          label: "Read new mail",
          target: "Poll connected mailboxes for newly arrived messages.",
          progress: freshnessProgress(
            "2026-11-15T20:30:00.000Z",
            "Checked 12:30 PM",
            "Next check 2:00 PM",
          ),
          secondaryMeasure: null,
          state: "waiting",
          stateLabel: "Waiting",
          reason: "Last mailbox check succeeded at 12:30 PM.",
          nextItemRule: "Polls enabled mailboxes every two hours.",
          schedule: "Every 2 h, 7 AM–9 PM PT",
          blocker: null,
          nextAt: "2026-11-15T22:00:00.000Z",
          overlapNote: null,
          sources: [],
        },
        {
          id: "import_order_email",
          label: "Import order email",
          target: "Link saved order emails already in Cubby to purchases.",
          progress: fractionProgress(420, 500, "emails linked", {
            detail: "3 failed · 45 ready",
          }),
          secondaryMeasure: null,
          state: "running",
          stateLabel: "Running",
          reason: "12 runs, 38 emails in the last hour.",
          nextItemRule:
            "Newest pending mail, then recently confirmed senders, then backlog.",
          schedule: "Daily, 7 AM PT",
          blocker: null,
          nextAt: "2026-11-15T21:00:00.000Z",
          overlapNote:
            "Some brands share a sender, so an email can appear under more than one account. The total above counts each email once.",
          sources: [
            {
              id: "import-mail:alex",
              label: "Alex · Retained order mail",
              memberShortcode: SYNTH_PARTY_A,
              progress: fractionProgress(310, 360, "emails linked", {
                detail: "32 ready · 2 failed",
              }),
              state: "running",
              stateLabel: "Running (2)",
              reason: "2 active runs importing saved order emails.",
              blocker: null,
              nextAt: "2026-11-15T21:00:00.000Z",
              accounts: [
                {
                  vendorAccountId: SYNTH_ACCOUNT_OWNER,
                  vendorId: SYNTH_VENDOR_A,
                  label: "Example Grocer · Alex",
                  memberShortcode: SYNTH_PARTY_A,
                  progress: countProgress(24, "unlinked emails", {
                    shared: true,
                    detail: "Shared across sibling brands",
                  }),
                  state: "running",
                  stateLabel: "Importing",
                  reason:
                    "Other brands use the same sender, so these emails also count there.",
                  blocker: null,
                  countsShared: true,
                },
                {
                  vendorAccountId: SYNTH_ACCOUNT_RESTRICTED,
                  vendorId: SYNTH_VENDOR_B,
                  label: "Sample Hardware · Sam",
                  memberShortcode: SYNTH_PARTY_B,
                  progress: countProgress(9, "unlinked emails"),
                  state: "waiting",
                  stateLabel: "Queued",
                  reason: "9 related emails awaiting import.",
                  blocker: null,
                  countsShared: false,
                },
              ],
              accountsTotal: 5,
              accountsTruncated: true,
            },
          ],
        },
        {
          id: "shop_order_history",
          label: "Shop order history",
          target: "Walk backwards through Shop orders and shipments.",
          progress: cursorProgress(
            "2025-03-14T18:00:00.000Z",
            "2025-03-14",
            "Back to Mar 14, 2025",
            "Total order count is unknown",
          ),
          secondaryMeasure: null,
          state: "paused",
          stateLabel: "Rate limited",
          reason: "Shop rate limited; retry at 2:15 PM.",
          nextItemRule: "New orders before history.",
          schedule: "Twice daily, 7 AM & 7 PM PT",
          blocker: {
            summary: "Shop provider rate limit",
            actor: "provider",
            untilAt: "2026-11-15T22:15:00.000Z",
            untilLabel: "Retry 2:15 PM",
          },
          nextAt: "2026-11-15T22:15:00.000Z",
          overlapNote: null,
          sources: [],
        },
        {
          id: "research_products",
          label: "Research products",
          target:
            "Fill catalog identity, specs, and covers for household products.",
          progress: includeUnknown
            ? freshnessProgress(null, "Unavailable")
            : fractionProgress(320, 400, "products complete", {
                detail: "28 research gaps · 12 waiting for evidence",
              }),
          secondaryMeasure: null,
          state: includeUnknown ? "unknown" : "failed",
          stateLabel: includeUnknown ? "Unknown" : "Failed 12:32 PM",
          reason: includeUnknown
            ? "Quality snapshot is unavailable."
            : "Example Grocer · Sparkling Water 12-pack: store redirected Chrome.",
          nextItemRule:
            "When Chrome is idle, order repair and product research take turns.",
          schedule: "Twice daily, 7 AM & 7 PM PT",
          blocker: includeUnknown
            ? null
            : {
                summary: "Store redirected Chrome",
                actor: "chrome",
                untilAt: null,
                untilLabel: null,
              },
          nextAt: "2026-11-16T03:00:00.000Z",
          overlapNote: null,
          sources: [],
        },
        {
          id: "photos_and_search",
          label: "Photos and search",
          target: "Embed household images and index records for search.",
          progress: fractionProgress(950, 950, "indexed", {
            detail: "550/550 images · 400/400 search docs",
          }),
          secondaryMeasure: null,
          state: "done",
          stateLabel: "Caught up",
          reason:
            "550 of 550 images embedded and 400 of 400 search docs indexed.",
          nextItemRule:
            "Work owned by a run first, every fourth turn the oldest.",
          schedule: "Daily, 7:15 AM PT",
          blocker: null,
          nextAt: "2026-11-16T15:15:00.000Z",
          overlapNote: null,
          sources: [],
        },
        {
          id: "questions_for_you",
          label: "Questions for you",
          target: "Decisions and missing facts automation cannot settle alone.",
          progress: countProgress(12, "open questions", {
            detail: "1 urgent · 5 groups",
          }),
          secondaryMeasure: null,
          state: "waiting",
          stateLabel: "Waiting on you",
          reason: "12 open questions in 5 groups.",
          nextItemRule: "Alerts first, then oldest group.",
          schedule: null,
          blocker: {
            summary: "Waiting on a household member",
            actor: "member",
            untilAt: null,
            untilLabel: null,
          },
          nextAt: null,
          overlapNote: null,
          sources: [],
        },
      ],
      activeNow: {
        total: night ? null : 2,
        items: night
          ? []
          : [
              {
                runId: SYNTH_RUN_MAIN,
                purpose: "mail_import",
                goalId: "import_order_email",
                goalLabel: "Import order email",
                subject: "Example Grocer · 4 order emails",
                reason: "From saved mail waiting to be read",
                startedAt: "2026-11-15T20:41:00.000Z",
                memberShortcode: SYNTH_PARTY_A,
                vendorAccountId: SYNTH_ACCOUNT_OWNER,
                vendorId: SYNTH_VENDOR_A,
                holdsCoordinatorSlot: true,
                stalled: false,
              },
            ],
      },
      recentEvents: [
        {
          id: "evt-browser-redirect",
          kind: "browser_read_failed",
          at: "2026-11-15T20:32:00.000Z",
          goalId: "research_products",
          goalLabel: "Research products",
          subject: "Example Grocer · Sparkling Water 12-pack",
          reason: "Retry of an earlier product lookup that timed out",
          outcome: "The store redirected Chrome to another site.",
          status: "failed",
          error: "The store redirected Chrome to another site.",
          durationMs: 5_200,
          runId: SYNTH_RUN_MAIN,
          predecessorRunId: SYNTH_RUN_PREV,
          parentRunId: SYNTH_RUN_PARENT,
          vendorAccountId: SYNTH_ACCOUNT_OWNER,
          vendorId: SYNTH_VENDOR_A,
          memberShortcode: SYNTH_PARTY_A,
          redirectOrigin: "https://login.other-site.example",
        },
        {
          id: "evt-mail-import",
          kind: "run",
          at: "2026-11-15T20:24:00.000Z",
          goalId: "import_order_email",
          goalLabel: "Import order email",
          subject: "Sample Seeds · 2023 order",
          reason: "From a re-check of saved mail",
          outcome: "Added 1 purchase and linked 2 emails.",
          status: "completed",
          error: null,
          durationMs: 14_300,
          runId: SYNTH_RUN_PREV,
          predecessorRunId: null,
          parentRunId: null,
          vendorAccountId: SYNTH_ACCOUNT_RESTRICTED,
          vendorId: SYNTH_VENDOR_B,
          memberShortcode: SYNTH_PARTY_B,
          redirectOrigin: null,
        },
      ],
      stuck: {
        totalCount: 2,
        otherMemberStuckWork: true,
        items: [
          {
            kind: "provider:shop",
            goalId: "shop_order_history",
            goalLabel: "Shop order history",
            runId: null,
            subject: "Shop",
            reason: "Waiting for provider rate limit",
            error: "Blocked until Nov 15, 2:15 PM",
            at: "2026-11-15T20:10:00.000Z",
            controlledByViewer: true,
          },
          {
            kind: "photo_inventory",
            goalId: "photos_and_search",
            goalLabel: "Photos and search",
            runId: SYNTH_RUN_STUCK,
            subject: "Shelf photo batch",
            reason: "Run failed",
            error: "Synthetic extraction error",
            at: "2026-11-13T18:00:00.000Z",
            controlledByViewer: true,
          },
        ],
      },
      sharedLimits: {
        coordinatorSlots: {
          max: 4,
          mailImportAutoMax: 3,
          used: night ? null : 2,
          holders: [],
        },
        quietHours: {
          active: night,
          startHour: 23,
          endHour: 7,
          timeZone: "America/Los_Angeles",
          untilAt: night ? "2026-11-16T15:00:00.000Z" : null,
          summary: night
            ? "Quiet hours active (11 PM–7 AM PT); routine work resumes at 7 AM PT."
            : "Automatic work pauses during quiet hours (11 PM–7 AM PT).",
        },
        providerGates: [
          {
            gateKey: "shop",
            provider: "shop",
            label: "Shop",
            connected: true,
            status: "rate_limited",
            blockedUntil: "2026-11-15T22:15:00.000Z",
            streak: 1,
            upstream429Count: 2,
            localDeferralCount: 1,
            lastErrorDetail: null,
            waitingRunCount: 1,
            updatedAt: "2026-11-15T20:10:00.000Z",
          },
          {
            gateKey: "gmail:LPY-4K7M",
            provider: "gmail",
            label: "Gmail (Alex)",
            connected: true,
            status: "open",
            blockedUntil: null,
            streak: 0,
            upstream429Count: 0,
            localDeferralCount: 0,
            lastErrorDetail: null,
            waitingRunCount: 0,
            updatedAt: "2026-11-15T20:30:00.000Z",
          },
        ],
        chrome: {
          connectedBrowsers: 1,
          activeGrants: 1,
          lastSeenAt: "2026-11-15T20:44:00.000Z",
          unattendedEnabledMembers: 1,
          summary: "1 member allows unattended reads",
        },
        openQuestions: {
          totalCount: night ? null : 12,
          alertCount: night ? null : 1,
          clusterCount: night ? null : 5,
          summary: night ? "Open question count unavailable" : "In 5 groups",
        },
      },
      runsByHour: syntheticRunsByHour(),
    },
  };
}

export function buildSyntheticOwnerAccountOverview(): VendorAccountOverview {
  return {
    observedAt: PINNED_NOW_ISO,
    accessScope: "owner",
    account: {
      id: SYNTH_ACCOUNT_OWNER,
      label: "Example Grocer · Alex",
      vendorId: SYNTH_VENDOR_A,
      vendorName: "Example Grocer",
      website: "https://grocer.example",
      browserDomains: ["grocer.example"],
      memberShortcode: SYNTH_PARTY_A,
      memberName: "Alex Example",
    },
    sharedBrandNote:
      "2 brands share order email senders with Example Grocer. Mail counts below include emails from those brands too.",
    mail: {
      searches: fractionProgress(4, 6, "searches", {
        detail: "Historical search is off",
      }),
      undecidedCount: 3,
      unlinkedRelatedCount: 24,
      linkedOrderCount: 112,
      shared: true,
      sharedBrandCount: 2,
      historicalSearchEnabled: false,
    },
    purchases: {
      totalCount: 48,
      checkedItemizationCount: 40,
      needsItemizationCount: 6,
      unassessedCount: 8,
      missingAccountForVendorCount: 4,
      progress: fractionProgress(34, 40, "purchases itemized", {
        detail:
          "8 unassessed · 4 Example Grocer purchases still have no confirmed account",
      }),
    },
    payments: {
      unmatchedChargeCount: 2,
      unmatchedTotalCents: 6_450,
      progress: countProgress(2, "unmatched charges", {
        detail: "Bank charges without a linked order",
      }),
    },
    products: {
      totalCount: 30,
      completeCount: 22,
      researchGapCount: 5,
      waitingEvidenceCount: 3,
      unassessedCount: 0,
      countsShared: true,
      progress: fractionProgress(22, 30, "products complete", {
        detail:
          "5 research gaps · 3 waiting for evidence · shared across accounts",
      }),
    },
    chromeStatus: {
      redirectBackoffActive: true,
      redirectBackoffUntil: "2026-11-16T02:32:00.000Z",
      redirectOrigin: "https://login.other-site.example",
      redirectRunId: SYNTH_RUN_MAIN,
      storeStopActive: false,
      storeStopKind: null,
      storeStopAt: null,
      storeStopRunId: null,
    },
    runs: [
      {
        runId: SYNTH_RUN_MAIN,
        purpose: "product_enrichment",
        goalId: "research_products",
        goalLabel: "Research products",
        subject: "Example Grocer · Sparkling Water 12-pack",
        reason: "Retry of an earlier product lookup that timed out",
        outcome: "Store redirected Chrome.",
        status: "failed",
        startedAt: "2026-11-15T20:31:55.000Z",
        endedAt: "2026-11-15T20:32:00.000Z",
        predecessorRunId: SYNTH_RUN_PREV,
        matchedWithoutVendorAccountId: false,
      },
      {
        runId: SYNTH_RUN_PREV,
        purpose: "mail_import",
        goalId: "import_order_email",
        goalLabel: "Import order email",
        subject: "Example Grocer · 4 order emails",
        reason: "From saved mail waiting to be read",
        outcome: "Linked 4 emails.",
        status: "completed",
        startedAt: "2026-11-15T19:10:00.000Z",
        endedAt: "2026-11-15T19:11:12.000Z",
        predecessorRunId: null,
        matchedWithoutVendorAccountId: true,
      },
    ],
    goals: [
      {
        goalId: "import_order_email",
        goalLabel: "Import order email",
        progress: countProgress(24, "unlinked order emails", {
          shared: true,
          detail: "112 linked orders · shared across sibling brands",
        }),
        state: "waiting",
        stateLabel: "Queued",
        reason: "24 related emails not yet linked to a purchase.",
        nextItemRule:
          "Newest pending mail, then recently confirmed senders, then backlog.",
        blocker: null,
        countsShared: true,
      },
      {
        goalId: "research_products",
        goalLabel: "Research products",
        progress: fractionProgress(22, 30, "products complete"),
        state: "paused",
        stateLabel: "Backed off",
        reason: "5 research gaps, 3 waiting for evidence.",
        nextItemRule:
          "When Chrome is idle, order repair and product research take turns.",
        blocker:
          "Unattended Chrome back-off after redirect to https://login.other-site.example",
        countsShared: true,
      },
    ],
  };
}

export function buildSyntheticRestrictedAccountOverview(): VendorAccountOverview {
  return {
    observedAt: PINNED_NOW_ISO,
    accessScope: "restricted",
    account: {
      id: SYNTH_ACCOUNT_RESTRICTED,
      label: "Sample Hardware · Sam",
      vendorId: SYNTH_VENDOR_B,
      vendorName: "Sample Hardware",
      website: "https://hardware.example",
      browserDomains: ["hardware.example"],
      memberShortcode: SYNTH_PARTY_B,
      memberName: "Sam Example",
    },
    sharedBrandNote: null,
    mail: null,
    purchases: {
      totalCount: 14,
      checkedItemizationCount: 12,
      needsItemizationCount: 2,
      unassessedCount: 0,
      missingAccountForVendorCount: 0,
      progress: fractionProgress(10, 12, "purchases itemized"),
    },
    payments: {
      unmatchedChargeCount: 0,
      unmatchedTotalCents: 0,
      progress: countProgress(0, "unmatched charges", {
        detail: "No unmatched charges",
      }),
    },
    products: {
      totalCount: 8,
      completeCount: 8,
      researchGapCount: 0,
      waitingEvidenceCount: 0,
      unassessedCount: 0,
      countsShared: false,
      progress: fractionProgress(8, 8, "products complete"),
    },
    chromeStatus: null,
    runs: [],
    goals: [
      {
        goalId: "itemize_purchases",
        goalLabel: "Itemize purchases",
        progress: fractionProgress(10, 12, "purchases itemized"),
        state: "waiting",
        stateLabel: "Needs items",
        reason: "2 of 12 checked purchases still need line items.",
        nextItemRule:
          "When Chrome is idle, order repair and product research take turns.",
        blocker: null,
        countsShared: false,
      },
    ],
  };
}
