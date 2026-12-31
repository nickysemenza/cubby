import {
  countProgress,
  cursorProgress,
  fractionProgress,
  freshnessProgress,
  type BackgroundGoalAccount,
  type BackgroundOverview,
  type VendorAccountOverview,
} from "@cubby/schemas/background-overview";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";

const PINNED_NOW_ISO = "2026-11-15T20:45:00.000Z";
export const PINNED_NOW_MS = Date.parse(PINNED_NOW_ISO);

export const SYNTH_PARTY_A = parseShortcodeFor("ledgerParty", "LPY-4K7M");
export const SYNTH_PARTY_B = parseShortcodeFor("ledgerParty", "LPY-8N3P");
export const SYNTH_VENDOR_A = parseShortcodeFor("vendor", "VEN-4K7M");
export const SYNTH_VENDOR_B = parseShortcodeFor("vendor", "VEN-8N3P");
const SYNTH_VENDOR_C = parseShortcodeFor("vendor", "VEN-5R2T");
const SYNTH_VENDOR_D = parseShortcodeFor("vendor", "VEN-6W9X");
const SYNTH_VENDOR_E = parseShortcodeFor("vendor", "VEN-7Y4Z");
const SYNTH_VENDOR_F = parseShortcodeFor("vendor", "VEN-9B2C");
const SYNTH_VENDOR_G = parseShortcodeFor("vendor", "VEN-2D5F");
const SYNTH_VENDOR_H = parseShortcodeFor("vendor", "VEN-3G8H");
const SYNTH_VENDOR_J = parseShortcodeFor("vendor", "VEN-4J6K");
const SYNTH_VENDOR_M = parseShortcodeFor("vendor", "VEN-5M7N");
const SYNTH_VENDOR_P = parseShortcodeFor("vendor", "VEN-6P9Q");
const SYNTH_VENDOR_R = parseShortcodeFor("vendor", "VEN-7R3S");

export const SYNTH_ACCOUNT_OWNER = parseShortcodeFor(
  "vendorAccount",
  "VACCT-4K7M",
);
export const SYNTH_ACCOUNT_RESTRICTED = parseShortcodeFor(
  "vendorAccount",
  "VACCT-8N3P",
);
const SYNTH_ACCOUNT_C = parseShortcodeFor("vendorAccount", "VACCT-5R2T");
const SYNTH_ACCOUNT_D = parseShortcodeFor("vendorAccount", "VACCT-6W9X");
const SYNTH_ACCOUNT_E = parseShortcodeFor("vendorAccount", "VACCT-7Y4Z");
const SYNTH_ACCOUNT_F = parseShortcodeFor("vendorAccount", "VACCT-9B2C");
const SYNTH_ACCOUNT_G = parseShortcodeFor("vendorAccount", "VACCT-2D5F");
const SYNTH_ACCOUNT_H = parseShortcodeFor("vendorAccount", "VACCT-3G8H");
const SYNTH_ACCOUNT_J = parseShortcodeFor("vendorAccount", "VACCT-4J6K");
const SYNTH_ACCOUNT_M = parseShortcodeFor("vendorAccount", "VACCT-5M7N");
const SYNTH_ACCOUNT_P = parseShortcodeFor("vendorAccount", "VACCT-6P9Q");
const SYNTH_ACCOUNT_R = parseShortcodeFor("vendorAccount", "VACCT-7R3S");

export const SYNTH_RUN_MAIN = parseShortcodeFor("run", "RUN-4K7M");
export const SYNTH_RUN_PREV = parseShortcodeFor("run", "RUN-4K7N");
export const SYNTH_RUN_PARENT = parseShortcodeFor("run", "RUN-4K7P");
const SYNTH_RUN_STUCK = parseShortcodeFor("run", "RUN-4K7Q");
export const SYNTH_RUN_STALLED = parseShortcodeFor("run", "RUN-4K7R");
const SYNTH_RUN_EXTRA = parseShortcodeFor("run", "RUN-4K7S");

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

function makeImportAccount(spec: {
  accountId: typeof SYNTH_ACCOUNT_OWNER;
  vendorId: typeof SYNTH_VENDOR_A;
  label: string;
  memberShortcode: typeof SYNTH_PARTY_A;
  waiting: number;
  triedNoOrder: number;
  failed: number;
  notImportable?: number;
  lastImportAt: string | null;
  state: BackgroundGoalAccount["state"];
  stateLabel: string;
  countsShared?: boolean;
}): BackgroundGoalAccount {
  const open = spec.waiting + spec.triedNoOrder + spec.failed;
  return {
    vendorAccountId: spec.accountId,
    vendorId: spec.vendorId,
    label: spec.label,
    memberShortcode: spec.memberShortcode,
    progress: countProgress(open, "unlinked emails"),
    state: spec.state,
    stateLabel: spec.stateLabel,
    reason:
      spec.waiting > 0
        ? `${spec.waiting} related emails waiting for import.`
        : "Tried emails only.",
    blocker: null,
    countsShared: spec.countsShared ?? false,
    measures: {
      kind: "import_mail",
      waiting: spec.waiting,
      triedNoOrder: spec.triedNoOrder,
      failed: spec.failed,
      notImportable: spec.notImportable ?? 0,
      lastImportAt: spec.lastImportAt,
    },
  };
}

function syntheticImportMailAccounts(): BackgroundGoalAccount[] {
  // Intentionally unsorted so default sort (most waiting, then most tried) is exercised.
  return [
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_C,
      vendorId: SYNTH_VENDOR_C,
      label: "Sample Seeds · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 2,
      triedNoOrder: 48,
      failed: 0,
      lastImportAt: "2026-11-14T19:00:00.000Z",
      state: "waiting",
      stateLabel: "Queued",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_OWNER,
      vendorId: SYNTH_VENDOR_A,
      label: "Example Grocer · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 9,
      triedNoOrder: 114,
      failed: 2,
      notImportable: 2,
      lastImportAt: "2026-11-15T20:41:00.000Z",
      state: "running",
      stateLabel: "Importing",
      countsShared: true,
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_RESTRICTED,
      vendorId: SYNTH_VENDOR_B,
      label: "Sample Hardware · Sam",
      memberShortcode: SYNTH_PARTY_B,
      waiting: 6,
      triedNoOrder: 32,
      failed: 1,
      lastImportAt: "2026-11-13T18:30:00.000Z",
      state: "waiting",
      stateLabel: "Queued",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_D,
      vendorId: SYNTH_VENDOR_D,
      label: "North Roasters · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 4,
      triedNoOrder: 15,
      failed: 0,
      notImportable: 1,
      lastImportAt: "2026-11-15T17:10:00.000Z",
      state: "running",
      stateLabel: "Importing",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_E,
      vendorId: SYNTH_VENDOR_E,
      label: "Harbor Pharmacy · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 4,
      triedNoOrder: 62,
      failed: 0,
      lastImportAt: "2026-11-12T15:00:00.000Z",
      state: "waiting",
      stateLabel: "Queued",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_F,
      vendorId: SYNTH_VENDOR_F,
      label: "Meadow Nursery · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 1,
      triedNoOrder: 24,
      failed: 0,
      lastImportAt: "2026-11-11T12:00:00.000Z",
      state: "waiting",
      stateLabel: "Queued",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_G,
      vendorId: SYNTH_VENDOR_G,
      label: "Pine Outdoor · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 85,
      failed: 0,
      lastImportAt: "2026-11-14T08:00:00.000Z",
      state: "done",
      stateLabel: "Tried",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_H,
      vendorId: SYNTH_VENDOR_H,
      label: "Summit Kitchen · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 51,
      failed: 1,
      lastImportAt: "2026-11-10T10:00:00.000Z",
      state: "failed",
      stateLabel: "Failed",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_J,
      vendorId: SYNTH_VENDOR_J,
      label: "Bay Stationery · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 33,
      failed: 0,
      lastImportAt: "2026-11-09T14:20:00.000Z",
      state: "done",
      stateLabel: "Tried",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_M,
      vendorId: SYNTH_VENDOR_M,
      label: "Valley Pet Supply · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 19,
      failed: 0,
      lastImportAt: "2026-11-08T11:00:00.000Z",
      state: "done",
      stateLabel: "Tried",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_P,
      vendorId: SYNTH_VENDOR_P,
      label: "Cedar Books · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 12,
      failed: 0,
      lastImportAt: null,
      state: "done",
      stateLabel: "Tried",
    }),
    makeImportAccount({
      accountId: SYNTH_ACCOUNT_R,
      vendorId: SYNTH_VENDOR_R,
      label: "River Bikes · Alex",
      memberShortcode: SYNTH_PARTY_A,
      waiting: 0,
      triedNoOrder: 5,
      failed: 0,
      lastImportAt: null,
      state: "done",
      stateLabel: "Tried",
    }),
  ];
}

export function buildSyntheticBackgroundOverview(
  overrides: {
    night?: boolean;
    includeUnknown?: boolean;
  } = {},
): BackgroundOverview {
  const night = overrides.night ?? false;
  const includeUnknown = overrides.includeUnknown ?? false;
  const importAccounts = syntheticImportMailAccounts();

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
          oldestWaitingAt: null,
          trend: null,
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
              measures: null,
              overlap: null,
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
          blocker: night
            ? {
                summary: "Quiet hours",
                actor: "quiet_hours",
                untilAt: "2026-11-16T15:00:00.000Z",
                untilLabel: "Until 7:00 AM",
              }
            : null,
          nextAt: "2026-11-15T22:00:00.000Z",
          overlapNote: null,
          oldestWaitingAt: null,
          trend: null,
          sources: [
            {
              id: "read-new-mail:alex",
              label: "Alex · Gmail inbox",
              memberShortcode: SYNTH_PARTY_A,
              progress: freshnessProgress(
                "2026-11-15T20:30:00.000Z",
                "Checked 12:30 PM",
              ),
              state: "done",
              stateLabel: "Current",
              reason: "Last polled at 12:30 PM.",
              blocker: night ? "Quiet hours" : null,
              nextAt: "2026-11-15T22:00:00.000Z",
              accounts: [],
              accountsTotal: 0,
              accountsTruncated: false,
              measures: null,
              overlap: null,
            },
          ],
        },
        {
          id: "sort_retained_mail",
          label: "Sort saved mail",
          target: "Decide which saved messages are order emails.",
          progress: fractionProgress(270, 327, "emails sorted", {
            detail: "57 waiting for classification",
          }),
          secondaryMeasure: null,
          state: "waiting",
          stateLabel: "57 waiting",
          reason: "57 saved emails waiting to be classified before import.",
          nextItemRule: "Newest saved mail first.",
          schedule: null,
          blocker: night
            ? {
                summary: "Quiet hours",
                actor: "quiet_hours",
                untilAt: "2026-11-16T15:00:00.000Z",
                untilLabel: "Until 7:00 AM",
              }
            : null,
          nextAt: null,
          overlapNote: null,
          oldestWaitingAt: null,
          trend: {
            points: [
              { day: "2026-11-08", done: 206, total: 310 },
              { day: "2026-11-15", done: 270, total: 327 },
            ],
            sinceDay: "2026-11-08",
            doneChange: 64,
            openChange: -47,
            estimatedFinishDay: null,
          },
          sources: [
            {
              id: "sort-mail:alex",
              label: "Alex · Saved mail",
              memberShortcode: SYNTH_PARTY_A,
              progress: fractionProgress(180, 192, "emails sorted"),
              state: "waiting",
              stateLabel: "12 waiting",
              reason: "12 messages queued for relevance sorting.",
              blocker: null,
              nextAt: null,
              accounts: [],
              accountsTotal: 0,
              accountsTruncated: false,
              measures: {
                kind: "sort_mail",
                sorted: 180,
                waiting: 12,
                total: 192,
              },
              overlap: null,
            },
            {
              id: "sort-mail:sam",
              label: "Sam · Saved mail",
              memberShortcode: SYNTH_PARTY_B,
              progress: fractionProgress(90, 135, "emails sorted"),
              state: "waiting",
              stateLabel: "45 waiting",
              reason: "45 messages queued for relevance sorting.",
              blocker: null,
              nextAt: null,
              accounts: [],
              accountsTotal: 0,
              accountsTruncated: false,
              measures: {
                kind: "sort_mail",
                sorted: 90,
                waiting: 45,
                total: 135,
              },
              overlap: null,
            },
          ],
        },
        {
          id: "import_order_email",
          label: "Import order email",
          target: "Link saved order emails already in Cubby to purchases.",
          progress: fractionProgress(420, 500, "emails linked", {
            detail: "4 failed · 26 waiting",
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
          overlapNote: null,
          oldestWaitingAt: "2026-11-10T16:15:00.000Z",
          trend: {
            points: [
              { day: "2026-11-08", done: 278, total: 480 },
              { day: "2026-11-15", done: 420, total: 500 },
            ],
            sinceDay: "2026-11-08",
            doneChange: 142,
            openChange: -38,
            estimatedFinishDay: "2026-11-28",
          },
          sources: [
            {
              id: "import-mail:alex",
              label: "Alex · Saved order mail",
              memberShortcode: SYNTH_PARTY_A,
              progress: fractionProgress(310, 360, "emails linked", {
                detail: "26 waiting · 4 failed",
              }),
              state: "running",
              stateLabel: "Running (2)",
              reason: "2 active runs importing saved order emails.",
              blocker: null,
              nextAt: "2026-11-15T21:00:00.000Z",
              accounts: importAccounts,
              accountsTotal: importAccounts.length,
              accountsTruncated: false,
              measures: {
                kind: "import_mail",
                waiting: 26,
                triedNoOrder: 512,
                failed: 4,
                notImportable: 4,
                lastImportAt: null,
              },
              overlap: {
                inSeveralRows: 5,
                extraRowCount: 6,
                inNoRow: 2,
              },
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
          oldestWaitingAt: null,
          trend: null,
          sources: [],
        },
        {
          id: "itemize_purchases",
          label: "Itemize purchases",
          target: "Fill missing line items on recorded purchases.",
          progress: fractionProgress(82, 95, "purchases itemized", {
            detail: "13 still need items",
          }),
          secondaryMeasure: null,
          state: "waiting",
          stateLabel: "Waiting",
          reason: "13 of 95 checked purchases still need items.",
          nextItemRule:
            "When Chrome is idle, order repair and product research take turns.",
          schedule: null,
          blocker: null,
          nextAt: null,
          overlapNote: null,
          oldestWaitingAt: null,
          trend: null,
          sources: [
            {
              id: "itemize:verified-accounts",
              label: "Verified retailer accounts",
              memberShortcode: null,
              progress: fractionProgress(82, 95, "purchases itemized"),
              state: "waiting",
              stateLabel: "13 left",
              reason: "Eligible for Chrome order repair when Chrome is idle.",
              blocker: null,
              nextAt: null,
              accounts: [
                {
                  vendorAccountId: SYNTH_ACCOUNT_RESTRICTED,
                  vendorId: SYNTH_VENDOR_B,
                  label: "Sample Hardware · Sam",
                  memberShortcode: SYNTH_PARTY_B,
                  progress: fractionProgress(10, 12, "itemized"),
                  state: "waiting",
                  stateLabel: "2 left",
                  reason: "2 checked purchases still need line items.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "itemize",
                    itemized: 10,
                    missing: 2,
                    total: 12,
                  },
                },
                {
                  vendorAccountId: SYNTH_ACCOUNT_OWNER,
                  vendorId: SYNTH_VENDOR_A,
                  label: "Example Grocer · Alex",
                  memberShortcode: SYNTH_PARTY_A,
                  progress: fractionProgress(34, 42, "itemized"),
                  state: "running",
                  stateLabel: "Repairing",
                  reason: "Reading order page in Chrome.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "itemize",
                    itemized: 34,
                    missing: 8,
                    total: 42,
                  },
                },
                {
                  vendorAccountId: SYNTH_ACCOUNT_C,
                  vendorId: SYNTH_VENDOR_C,
                  label: "Sample Seeds · Alex",
                  memberShortcode: SYNTH_PARTY_A,
                  progress: fractionProgress(18, 21, "itemized"),
                  state: "failed",
                  stateLabel: "Failed",
                  reason: "Order page redirected.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "itemize",
                    itemized: 18,
                    missing: 3,
                    total: 21,
                  },
                },
              ],
              accountsTotal: 3,
              accountsTruncated: false,
              measures: null,
              overlap: {
                inSeveralRows: 0,
                extraRowCount: 0,
                inNoRow: 4,
              },
            },
          ],
        },
        {
          id: "match_payments",
          label: "Match payments",
          target: "Link posted bank charges to recorded purchases.",
          progress: fractionProgress(184, 191, "charges matched", {
            detail: "7 unmatched · 3 held",
          }),
          secondaryMeasure: null,
          state: "waiting",
          stateLabel: "Bank synced Nov 15",
          reason:
            "7 of 191 posted purchase charges lack a linked purchase; 3 statement rows held for review.",
          nextItemRule: "Updated on each bank sync.",
          schedule: null,
          blocker: {
            summary: "3 statement rows held for review",
            actor: "member",
            untilAt: null,
            untilLabel: null,
          },
          nextAt: null,
          overlapNote: null,
          oldestWaitingAt: null,
          trend: null,
          sources: [
            {
              id: "payments:bank-imports",
              label: "Unmatched charges by merchant",
              memberShortcode: null,
              progress: freshnessProgress(
                "2026-11-15T18:00:00.000Z",
                "Synced Nov 15",
              ),
              state: "waiting",
              stateLabel: "7 unmatched",
              reason: "Updated on each statement import.",
              blocker: null,
              nextAt: null,
              accounts: [
                {
                  vendorAccountId: null,
                  vendorId: SYNTH_VENDOR_A,
                  label: "Example Grocer",
                  memberShortcode: SYNTH_PARTY_A,
                  progress: countProgress(2, "unmatched charges"),
                  state: "waiting",
                  stateLabel: "Unmatched",
                  reason: "Bank charge without a linked purchase.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "charges",
                    charges: 2,
                    totalCents: 6_450,
                    merchant: "EXAMPLE GROCER #102",
                  },
                },
                {
                  vendorAccountId: null,
                  vendorId: null,
                  label: "MAPLE BAKERY POS #7",
                  memberShortcode: null,
                  progress: countProgress(3, "unmatched charges"),
                  state: "waiting",
                  stateLabel: "Unmatched",
                  reason: "Bank charge without a linked purchase.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "charges",
                    charges: 3,
                    totalCents: 12_800,
                    merchant: "MAPLE BAKERY POS #7",
                  },
                },
                {
                  vendorAccountId: null,
                  vendorId: null,
                  label: "Unnamed merchant",
                  memberShortcode: null,
                  progress: countProgress(1, "unmatched charge"),
                  state: "waiting",
                  stateLabel: "Unmatched",
                  reason: "Bank charge without a linked purchase.",
                  blocker: null,
                  countsShared: false,
                  measures: {
                    kind: "charges",
                    charges: 1,
                    totalCents: 1_950,
                    merchant: null,
                  },
                },
              ],
              accountsTotal: 3,
              accountsTruncated: false,
              measures: null,
              overlap: null,
            },
          ],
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
          oldestWaitingAt: null,
          trend: null,
          sources: includeUnknown
            ? []
            : [
                {
                  id: "research:store-accounts",
                  label: "Retailer store listings (Chrome)",
                  memberShortcode: null,
                  progress: countProgress(80, "incomplete products"),
                  state: "failed",
                  stateLabel: "Failed",
                  reason: "Reads store product pages when Chrome is idle.",
                  blocker: null,
                  nextAt: "2026-11-16T03:00:00.000Z",
                  accounts: [
                    {
                      vendorAccountId: SYNTH_ACCOUNT_RESTRICTED,
                      vendorId: SYNTH_VENDOR_B,
                      label: "Sample Hardware · Sam",
                      memberShortcode: SYNTH_PARTY_B,
                      progress: fractionProgress(14, 18, "products complete"),
                      state: "waiting",
                      stateLabel: "4 open",
                      reason: "4 products incomplete.",
                      blocker: null,
                      countsShared: false,
                      measures: {
                        kind: "research",
                        researched: 14,
                        left: 4,
                        failed: null,
                        total: 18,
                      },
                    },
                    {
                      vendorAccountId: SYNTH_ACCOUNT_OWNER,
                      vendorId: SYNTH_VENDOR_A,
                      label: "Example Grocer · Alex",
                      memberShortcode: SYNTH_PARTY_A,
                      progress: fractionProgress(22, 34, "products complete"),
                      state: "waiting",
                      stateLabel: "12 open",
                      reason: "12 products incomplete.",
                      blocker: null,
                      countsShared: true,
                      measures: {
                        kind: "research",
                        researched: 22,
                        left: 12,
                        failed: null,
                        total: 34,
                      },
                    },
                  ],
                  accountsTotal: 2,
                  accountsTruncated: false,
                  measures: null,
                  overlap: {
                    inSeveralRows: 3,
                    extraRowCount: 3,
                    inNoRow: 0,
                  },
                },
              ],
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
          oldestWaitingAt: null,
          trend: null,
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
          oldestWaitingAt: null,
          trend: null,
          sources: [],
        },
      ],
      activeNow: {
        total: night ? null : 3,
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
              {
                runId: SYNTH_RUN_STALLED,
                purpose: "mail_import",
                goalId: "import_order_email",
                goalLabel: "Import order email",
                subject: "North Roasters · 2 order emails",
                reason: "Waiting on worker heartbeat",
                startedAt: "2026-11-15T20:10:00.000Z",
                memberShortcode: SYNTH_PARTY_A,
                vendorAccountId: SYNTH_ACCOUNT_D,
                vendorId: SYNTH_VENDOR_D,
                holdsCoordinatorSlot: true,
                stalled: true,
              },
              {
                runId: SYNTH_RUN_EXTRA,
                purpose: "mail_import",
                goalId: "import_order_email",
                goalLabel: "Import order email",
                subject: "Sample Seeds · 1 order email",
                reason: "Backlog pass",
                startedAt: "2026-11-15T20:39:00.000Z",
                memberShortcode: SYNTH_PARTY_A,
                vendorAccountId: SYNTH_ACCOUNT_C,
                vendorId: SYNTH_VENDOR_C,
                holdsCoordinatorSlot: false,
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
            needsMemberAction: false,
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
            needsMemberAction: false,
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
