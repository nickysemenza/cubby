import { DATA_SOURCES, dataSourceKey } from "@cubby/schemas/data-sources";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { PARCEL_STORED_DELIVERY_CAP } from "@cubby/schemas/parcel";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";

import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";

import { GATE_STATUS_LABEL, isBlockedGate } from "./provider-gate-model";
import {
  gateOwner,
  isMemberSource,
  type MemberDay,
  type MemberDays,
  memberDaysFor,
  memberLastSync,
  scopeSource,
  sourceOwners,
  type SourceRowScope,
} from "./source-member-scope";
import {
  type DataSourceKey,
  type DiagnosticsFailure,
  type DiagnosticsGroup,
  parseRetryUntilIso,
  SOURCE_SETUP_META,
  sourceDisplayLabel,
  type SourceId,
  sourceIdForDiagnosticKind,
  sourceIdForProviderGate,
  type WorkDiagnosticsData,
} from "./source-recovery-model";

type Data = NonNullable<SourcesOverview["data"]>;
type SourceStatus = SourcesOverview["sourceStatuses"][number];

const CATALOG_ORDER = new Map<SourceId, number>([
  ...dataSourceKey.options.map((key, index) => [key, index] as const),
  ["bank", 100],
  ["attachments", 101],
  ["calendar_feed", 102],
  ["ai", 103],
]);

export const MEMBER_ONLY_NOTE = "Only you see this";

type SourcePrimaryStatus =
  | { kind: "auth"; label: string }
  | { kind: "rate_limited"; label: string }
  | { kind: "delayed"; label: string }
  | { kind: "failed"; label: string }
  | { kind: "cap"; label: string; destructive: boolean }
  | { kind: "overdue"; days: number | null }
  | { kind: "due" }
  | { kind: "not_connected" }
  | { kind: "never" }
  | { kind: "up_to_date" }
  | { kind: "healthy" }
  | { kind: "probe" }
  | { kind: "ok_quiet" };

/** A run of daily counts, drawn as one bar per day. */
export interface ActivitySeries {
  days: readonly MemberDay[];
  one: string;
  many: string;
  /** Days are UTC dates rather than household days. */
  utc: boolean;
}

/** One owner's part of a source: what to say beside their daily bars. */
export interface ActivityLine {
  key: string;
  /** Named when more than one member's data is on screen. */
  owner: LedgerPartyShortcode | null;
  /** No owner is recorded, in a source whose other facts have one. */
  household: boolean;
  facts: readonly string[];
  series: ActivitySeries | null;
}

export interface UnifiedSourceRow {
  id: SourceId;
  label: string;
  description: string;
  visibility: "household" | "member";
  /** The whole household shares this source, so no part of it has an owner. */
  shared: boolean;
  /** Only other members use it, and it was opened anyway: it shows their data. */
  revealed: boolean;
  sourceStatus: SourceStatus | null;
  overdueDays: number | null;
  connectionSummary: string;
  authSummary: string | null;
  authIssue: boolean;
  processingSummary: string;
  primaryStatus: SourcePrimaryStatus;
  /** Why the source needs attention, when its badge does not already say. */
  reason: string | null;
  /** Members the problem belongs to. */
  problemOwners: readonly LedgerPartyShortcode[];
  /** Facts shown for the whole household in a source members own parts of. */
  household: { problem: boolean; counts: boolean; sync: boolean };
  needsAttention: boolean;
  activity: readonly ActivityLine[];
  gates: ProviderGateState[];
  diagnosticGroups: DiagnosticsGroup[];
  diagnosticFailures: DiagnosticsFailure[];
  nextRetryAt: string | null;
}

/** A source left out because only other members use it. */
interface HiddenSource {
  id: SourceId;
  label: string;
  owners: readonly LedgerPartyShortcode[];
}

interface SourceSummaryPatch {
  connectionSummary: string;
  authSummary: string | null;
  authIssue: boolean;
  processingSummary: string;
  activityMetric: string | null;
  primaryStatus: SourcePrimaryStatus;
  sourceSpecificIssue: boolean;
  reason?: string;
}

export const isBankSource = (id: SourceId) =>
  id === "bank" || id === "statement_import" || id === "monarch";

function computeOverdueDays(
  status: SourceStatus | null,
  rhythmDays: number | null,
  nowMs: number,
): number | null {
  if (
    !status ||
    status.state !== "overdue" ||
    rhythmDays === null ||
    !status.lastSuccessfulCheckAt
  ) {
    return null;
  }
  const dueDay = shiftPlainDate(
    householdLocalDate(new Date(status.lastSuccessfulCheckAt)),
    rhythmDays,
  );
  const days = plainDateDaysBetween(
    dueDay,
    householdLocalDate(new Date(nowMs)),
  );
  return days > 0 ? days : null;
}

function earliestIso(
  candidates: readonly (string | null | undefined)[],
  nowMs: number,
): string | null {
  let bestIso: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > nowMs && ms < bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

const isProblem = ({ kind }: SourcePrimaryStatus) =>
  kind === "auth" ||
  kind === "failed" ||
  kind === "rate_limited" ||
  kind === "delayed" ||
  kind === "cap";

function sortRank({ id, primaryStatus }: UnifiedSourceRow): number {
  if (isProblem(primaryStatus)) return 0;
  if (primaryStatus.kind === "overdue") return 1;
  if (primaryStatus.kind === "due") return 2;
  if (arrivalOf(id) === "by_hand") return 3;
  if (primaryStatus.kind === "not_connected") return 5;
  return 4;
}

const arrivalOf = (id: SourceId) =>
  id in DATA_SOURCES ? DATA_SOURCES[id as DataSourceKey].arrival : "automatic";

/** The household's own daily counts, for a source with no per-member split. */
function householdSeries(id: SourceId, data: Data): ActivitySeries | null {
  const activity = (
    key: Exclude<keyof NonNullable<Data["activityHistory"]>[number], "day">,
    one: string,
    many = one,
  ): ActivitySeries | null =>
    data.activityHistory
      ? {
          days: data.activityHistory.map((row) => ({
            day: row.day,
            count: row[key],
          })),
          one,
          many,
          utc: true,
        }
      : null;
  if (id === "gmail") return activity("emailsAdded", "email", "emails");
  if (id === "statement_import" || id === "bank")
    return activity("bankImports", "import", "imports");
  if (id === "attachments")
    return activity("photosLastEmbedded", "photo", "photos");
  if (id === "calendar_feed")
    return activity("calDavWrites", "write", "writes");
  if (!isMemberSource(id)) return null;
  const receipts =
    data.receiptHistory?.[id === "google_calendar" ? "google-calendar" : id];
  return receipts
    ? {
        days: receipts.map(({ day, receipts: count }) => ({ day, count })),
        ...DAY_UNIT[id],
        utc: true,
      }
    : null;
}

const DAY_UNIT = {
  gmail: { one: "received", many: "received" },
  shop: { one: "sync", many: "syncs" },
  parcel: { one: "sync", many: "syncs" },
  google_calendar: { one: "sync", many: "syncs" },
  messages: { one: "text", many: "texts" },
} as const;

/** Every owner's days as one series, for when nobody can be named. */
function mergeDays(entries: readonly MemberDays[]): MemberDay[] {
  const byDay = new Map<string, MemberDay>();
  for (const { days } of entries) {
    for (const day of days) {
      const seen = byDay.get(day.day);
      byDay.set(day.day, {
        day: day.day,
        count: (seen?.count ?? 0) + day.count,
        ...(day.linked === undefined
          ? {}
          : { linked: (seen?.linked ?? 0) + day.linked }),
      });
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function memberFacts(
  id: SourceId,
  data: Data,
  member: LedgerPartyShortcode,
  nowMs: number,
  /** This member is the only one on screen, so the row's own columns are theirs. */
  alone: boolean,
): string[] {
  if (id === "gmail") {
    const entry = data.mailByMember?.find(
      ({ ledgerPartyId }) => ledgerPartyId === member,
    );
    if (!entry) return [];
    // One member's failures are already the reason beside the status.
    const several =
      (data.mailByMember ?? []).filter(({ funnel }) => funnel.failed > 0)
        .length > 1;
    const { failed } = entry.funnel;
    const ready = entry.queue.readyToImport;
    return [
      ...(several && !alone && failed > 0
        ? [`${formatCount(failed)} failed`]
        : []),
      ...(ready > 0 ? [`${formatCount(ready)} ready to import`] : []),
    ];
  }
  const gate = data.providerGates.find(
    (candidate) => candidate.provider === id && gateOwner(candidate) === member,
  );
  const lastSync = alone ? null : memberLastSync(id, data, member);
  return [
    ...(gate ? [gate.connected ? "Connected" : "Not connected"] : []),
    ...(lastSync
      ? [
          `${id === "messages" ? "Last text" : "Synced"} ${formatCompactRelative(lastSync, nowMs)}`,
        ]
      : []),
  ];
}

function memberActivity({
  id,
  data,
  scope,
  householdCounts,
  householdFacts,
  nowMs,
}: {
  id: keyof typeof DAY_UNIT;
  data: Data;
  scope: SourceRowScope;
  householdCounts: boolean;
  householdFacts: readonly string[];
  nowMs: number;
}): ActivityLine[] {
  const entries = memberDaysFor(id, data);
  const seriesOf = (days: readonly MemberDay[]): ActivitySeries => ({
    days,
    ...DAY_UNIT[id],
    utc: false,
  });
  if (entries === null) {
    const own =
      scope.only && !householdCounts
        ? memberFacts(id, data, scope.only, nowMs, true)
        : null;
    return [
      ...(own
        ? [
            {
              key: "own",
              owner: null,
              household: false,
              facts: own,
              series: null,
            },
          ]
        : []),
      {
        key: "household",
        owner: null,
        household: true,
        facts: own ? [] : householdFacts,
        series: householdSeries(id, data),
      },
    ];
  }
  const owners = sourceOwners(id, data);
  const members = scope.only
    ? [scope.only]
    : scope.named.length > 0
      ? [
          ...scope.named.filter((member) => owners.includes(member)),
          // Someone who has left the roster still owns their history.
          ...owners.filter(
            (owner) => owner !== null && !scope.named.includes(owner),
          ),
        ].filter((member) => member !== null)
      : [];
  if (scope.only === null && scope.named.length === 0) {
    return [
      {
        key: "all",
        owner: null,
        household: entries.length > 1,
        facts: householdFacts,
        series: seriesOf(mergeDays(entries)),
      },
    ];
  }
  const lines = members.map((member): ActivityLine => {
    const entry = entries.find(({ ledgerPartyId }) => ledgerPartyId === member);
    return {
      key: member,
      owner: scope.only ? null : member,
      household: false,
      facts: memberFacts(id, data, member, nowMs, scope.only !== null),
      series: seriesOf(entry?.days ?? []),
    };
  });
  const unowned = entries.find(({ ledgerPartyId }) => ledgerPartyId === null);
  if (unowned) {
    lines.push({
      key: "household",
      owner: null,
      household: true,
      facts: [],
      series: seriesOf(unowned.days),
    });
  }
  return lines.length > 0
    ? lines
    : [
        {
          key: "household",
          owner: null,
          household: true,
          facts: householdFacts,
          series: null,
        },
      ];
}

function defaultPrimaryStatus(
  sourceStatus: SourceStatus | null,
  overdueDays: number | null,
  rhythmDays: number | null,
): SourcePrimaryStatus {
  if (sourceStatus?.state === "overdue") {
    return { kind: "overdue", days: overdueDays };
  }
  if (sourceStatus?.state === "due") return { kind: "due" };
  if (sourceStatus?.state === "not_connected") return { kind: "not_connected" };
  if (sourceStatus?.state === "never") return { kind: "never" };
  if (rhythmDays !== null) return { kind: "up_to_date" };
  return { kind: "ok_quiet" };
}

function summarizeGmail(
  data: Data,
  sourceStatus: SourceStatus | null,
  gates: readonly ProviderGateState[],
  hasDiagAuth: boolean,
  base: SourceSummaryPatch,
): SourceSummaryPatch {
  const funnel = data.globalEmailFunnel;
  const queue = data.mailImportQueue;
  const isConnected =
    sourceStatus?.connected ??
    (gates.some((g) => g.connected) ||
      funnel.known > 0 ||
      queue.readyToImport > 0);
  const sourceSpecificIssue = funnel.failed > 0;
  const processingSummary = hasDiagAuth
    ? "Paused for authorization"
    : funnel.failed > 0
      ? `${formatCount(funnel.failed)} failed · ${formatCount(queue.activeRuns)} importing`
      : !isConnected
        ? "Not connected"
        : `${formatCount(queue.readyToImport)} ready · ${formatCount(queue.activeRuns)} importing`;
  const primaryStatus: SourcePrimaryStatus =
    !sourceStatus && !isConnected
      ? { kind: "not_connected" }
      : sourceSpecificIssue
        ? { kind: "failed", label: "Attention" }
        : !sourceStatus
          ? { kind: "healthy" }
          : base.primaryStatus;
  return {
    ...base,
    connectionSummary: isConnected ? "Connected" : "Not connected",
    authSummary: !isConnected
      ? "Not connected"
      : hasDiagAuth
        ? "Agent authorization needed"
        : "Authorized",
    activityMetric: `${formatCount(funnel.linked)} of ${formatCount(funnel.related)} order emails linked`,
    processingSummary,
    primaryStatus,
    sourceSpecificIssue,
    reason: sourceSpecificIssue
      ? `${formatCount(funnel.failed)} ${funnel.failed === 1 ? "email" : "emails"} failed`
      : undefined,
  };
}

function summarizeShop(
  data: Data,
  sourceStatus: SourceStatus | null,
  hasDiagAuth: boolean,
  base: SourceSummaryPatch,
  alone: boolean,
): SourceSummaryPatch {
  const shop = data.shopTimeline;
  const connected = shop.connectedMembers > 0;
  return {
    ...base,
    connectionSummary: !connected
      ? "Not connected"
      : alone
        ? "Connected"
        : `Connected (${formatCount(shop.connectedMembers)} ${shop.connectedMembers === 1 ? "member" : "members"})`,
    authSummary: connected
      ? hasDiagAuth
        ? "Needs authorization"
        : "Authorized"
      : "Not connected",
    processingSummary: `${formatCount(shop.totalUpstream429s)} 429s · ${formatCount(shop.totalLocalDeferrals)} deferrals`,
    primaryStatus:
      !connected && !sourceStatus
        ? { kind: "not_connected" }
        : connected && !sourceStatus
          ? { kind: "healthy" }
          : base.primaryStatus,
  };
}

function summarizeParcel(
  data: Data,
  sourceStatus: SourceStatus | null,
  hasDiagAuth: boolean,
  base: SourceSummaryPatch,
  alone: boolean,
): SourceSummaryPatch {
  const parcel = data.parcelTimeline;
  const connected = parcel.connectedMembers > 0;
  const capReached = parcel.capWarningAccounts.some(
    (a) => a.capReachedAt !== null,
  );
  const capWarn = parcel.capWarningAccounts.length > 0;
  const hasUnavailable = parcel.unavailableAccounts > 0;
  const receiptError =
    parcel.recentReceipts.find((r) => r.error !== null)?.error ?? null;
  const fullest = Math.max(
    0,
    ...parcel.capWarningAccounts.map((a) => a.recentDeliveryCount ?? 0),
  );
  const primaryStatus: SourcePrimaryStatus = capReached
    ? { kind: "cap", label: "Cap paused", destructive: true }
    : capWarn
      ? { kind: "cap", label: "Cap warning", destructive: false }
      : hasUnavailable
        ? { kind: "failed", label: "Unavailable" }
        : receiptError !== null
          ? { kind: "failed", label: "Sync error" }
          : !connected && !sourceStatus
            ? { kind: "not_connected" }
            : connected && !sourceStatus
              ? { kind: "healthy" }
              : base.primaryStatus;
  return {
    ...base,
    connectionSummary: connected
      ? alone
        ? "Connected"
        : `Connected (${formatCount(parcel.connectedMembers)} ${parcel.connectedMembers === 1 ? "account" : "accounts"})`
      : hasUnavailable
        ? `${formatCount(parcel.unavailableAccounts)} unreadable`
        : "Not connected",
    authSummary: connected
      ? hasDiagAuth
        ? "Needs authorization"
        : "Authorized"
      : hasUnavailable
        ? "Unavailable"
        : "Not connected",
    processingSummary: capReached
      ? `Cap reached (${PARCEL_STORED_DELIVERY_CAP}-delivery store full)`
      : capWarn
        ? `${formatCount(parcel.capWarningAccounts.length)} cap warning${hasUnavailable ? ` · ${formatCount(parcel.unavailableAccounts)} unreadable` : ""}`
        : hasUnavailable
          ? `${formatCount(parcel.unavailableAccounts)} unreadable`
          : `${formatCount(parcel.recentReceipts.length)} recent syncs · ${formatCount(parcel.totalUpstream429s)} 429s`,
    primaryStatus,
    sourceSpecificIssue:
      capReached || capWarn || hasUnavailable || receiptError !== null,
    reason: capReached
      ? "Parcel is full; new deliveries are not added"
      : capWarn
        ? `${formatCount(fullest)} of ${formatCount(PARCEL_STORED_DELIVERY_CAP)} deliveries stored`
        : hasUnavailable
          ? `${formatCount(parcel.unavailableAccounts)} ${parcel.unavailableAccounts === 1 ? "account" : "accounts"} could not be read`
          : (receiptError ?? undefined),
  };
}

function summarizeGoogleCalendar(
  data: Data,
  sourceStatus: SourceStatus | null,
  hasDiagAuth: boolean,
  base: SourceSummaryPatch,
): SourceSummaryPatch {
  const gcal = data.googleCalendarTimeline;
  const authIssue = gcal.authRequiredCalendars > 0 || hasDiagAuth;
  const primaryStatus: SourcePrimaryStatus =
    gcal.failingCalendars > 0
      ? { kind: "failed", label: "Attention" }
      : gcal.enabledCalendars > 0
        ? sourceStatus
          ? base.primaryStatus
          : { kind: "healthy" }
        : gcal.connectedAccounts > 0
          ? { kind: "never" }
          : sourceStatus
            ? base.primaryStatus
            : { kind: "not_connected" };
  return {
    ...base,
    authIssue,
    connectionSummary:
      gcal.enabledCalendars > 0
        ? `Connected (${formatCount(gcal.enabledCalendars)} enabled)`
        : gcal.connectedAccounts > 0
          ? "Connected (no calendars enabled)"
          : "Not connected",
    authSummary: authIssue
      ? "Reconnect Google"
      : gcal.connectedAccounts > 0
        ? "Authorized"
        : "Not connected",
    processingSummary:
      gcal.authRequiredCalendars > 0
        ? `${formatCount(gcal.authRequiredCalendars)} ${gcal.authRequiredCalendars === 1 ? "calendar needs" : "calendars need"} Google reconnection`
        : hasDiagAuth
          ? "Google authorization required"
          : gcal.failingCalendars > 0
            ? `${formatCount(gcal.failingCalendars)} failing; Google access still works`
            : gcal.enabledCalendars > 0
              ? `${formatCount(gcal.connectedAccounts)} ${gcal.connectedAccounts === 1 ? "account" : "accounts"}`
              : gcal.connectedAccounts > 0
                ? "No calendars enabled"
                : "Not connected",
    primaryStatus,
    sourceSpecificIssue: authIssue || gcal.failingCalendars > 0,
  };
}

function summarizeSourceSpecific({
  id,
  data,
  sourceStatus,
  gates,
  blockedGates,
  hasDiagAuth,
  base,
  alone,
}: {
  id: SourceId;
  data: Data | null;
  sourceStatus: SourceStatus | null;
  gates: readonly ProviderGateState[];
  blockedGates: readonly ProviderGateState[];
  hasDiagAuth: boolean;
  base: SourceSummaryPatch;
  /** The counts are one member's own, so numbering members says nothing. */
  alone: boolean;
}): SourceSummaryPatch {
  if (id === "gmail" && data) {
    return summarizeGmail(data, sourceStatus, gates, hasDiagAuth, base);
  }
  if (id === "shop" && data) {
    return summarizeShop(data, sourceStatus, hasDiagAuth, base, alone);
  }
  if (id === "parcel" && data) {
    return summarizeParcel(data, sourceStatus, hasDiagAuth, base, alone);
  }
  if (id === "google_calendar" && data) {
    return summarizeGoogleCalendar(data, sourceStatus, hasDiagAuth, base);
  }
  if (id === "messages" && data) {
    const m7 = data.messageIntakeTimeline.last7Days;
    return {
      ...base,
      activityMetric: `${formatCount(m7.recorded)} / ${formatCount(m7.total)} recorded (7d)`,
      processingSummary: `${formatCount(m7.unmatched)} unmatched · ${formatCount(m7.failed)} failed (7d)`,
      primaryStatus:
        m7.failed > 0
          ? { kind: "failed", label: "Attention" }
          : sourceStatus
            ? base.primaryStatus
            : { kind: "healthy" },
      sourceSpecificIssue: m7.failed > 0,
      reason:
        m7.failed > 0
          ? `${formatCount(m7.failed)} ${m7.failed === 1 ? "text" : "texts"} failed (7d)`
          : undefined,
    };
  }
  if (isBankSource(id) && data) {
    const bank = data.bankBalanceSheet;
    return {
      ...base,
      activityMetric:
        id === "bank"
          ? `${formatCount(bank.allocatedPurchases)} of ${formatCount(bank.acceptedTransactions)} allocated`
          : null,
      processingSummary: `${formatCount(bank.heldOrReviewCount)} held · ${formatCount(bank.unmatchedCount)} unmatched`,
      primaryStatus:
        id === "bank"
          ? bank.unmatchedCount > 0
            ? { kind: "failed", label: "Unmatched" }
            : { kind: "healthy" }
          : base.primaryStatus,
      reason:
        id === "bank" && bank.unmatchedCount > 0
          ? `${formatCount(bank.unmatchedCount)} transactions without a match`
          : undefined,
    };
  }
  if (id === "attachments" && data) {
    const att = data.attachmentSearch;
    const photoTotal =
      att.photoVectorsReady +
      att.photoVectorsPending +
      att.photoVectorsBackingOff +
      att.photoVectorsParked;
    return {
      ...base,
      activityMetric: `${formatCount(att.photoVectorsReady)} of ${formatCount(photoTotal)} photos · ${formatCount(att.pdfMarkdownCached)} of ${formatCount(att.pdfTotal)} PDFs`,
      processingSummary: `${formatCount(att.textVectorsReady)} records searchable · ${formatCount(att.textVectorsStale)} out of date`,
      primaryStatus:
        att.photoVectorsParked > 0
          ? { kind: "failed", label: "Parked" }
          : { kind: "healthy" },
      sourceSpecificIssue: att.photoVectorsParked > 0,
      reason:
        att.photoVectorsParked > 0
          ? `${formatCount(att.photoVectorsParked)} ${att.photoVectorsParked === 1 ? "photo" : "photos"} set aside after repeated failures`
          : undefined,
    };
  }
  if (id === "calendar_feed") {
    return {
      ...base,
      connectionSummary: "Automatic",
      processingSummary: "Read the feed below to check it",
      primaryStatus: { kind: "probe" },
    };
  }
  if (id === "ai") {
    const openGates = gates.filter((g) => g.status === "open").length;
    const disconnectedGates = gates.filter(
      (g) => g.status === "disconnected",
    ).length;
    return {
      ...base,
      connectionSummary: "Household AI providers",
      processingSummary:
        blockedGates.length > 0
          ? `${formatCount(blockedGates.length)} blocked`
          : openGates > 0
            ? disconnectedGates > 0
              ? `${formatCount(openGates)} open · ${formatCount(disconnectedGates)} disconnected`
              : "Open"
            : disconnectedGates > 0
              ? "Disconnected"
              : "No gates reported",
      primaryStatus:
        openGates > 0
          ? { kind: "healthy" }
          : disconnectedGates > 0
            ? { kind: "not_connected" }
            : { kind: "never" },
    };
  }
  if (id === "health") {
    return {
      ...base,
      connectionSummary:
        sourceStatus?.connected === true ? "Connected" : "Not connected",
      authSummary:
        sourceStatus?.connected === true ? "Device shared" : "Not connected",
      processingSummary: MEMBER_ONLY_NOTE,
    };
  }
  return base;
}

function defaultDescription(id: SourceId): string {
  if (id in DATA_SOURCES) return DATA_SOURCES[id as DataSourceKey].description;
  if (id === "bank") {
    return "Statement files and bank imports reconciled against purchases.";
  }
  if (id === "attachments") {
    return "Makes photos, PDFs and records searchable.";
  }
  if (id === "calendar_feed") {
    return "Calendar apps read Cubby's dates from this feed.";
  }
  return "The AI plans background work runs on.";
}

function sharedFacts(
  id: SourceId,
  { activityMetric, connectionSummary, processingSummary }: SourceSummaryPatch,
  rhythmDays: number | null,
): string[] {
  if (arrivalOf(id) === "by_hand") {
    return [
      "By hand",
      ...(rhythmDays === null ? [] : [`every ${formatCount(rhythmDays)} days`]),
    ];
  }
  if (id === "ai") return [processingSummary];
  return [activityMetric ?? connectionSummary];
}

/** What the badge says once provider gates and failed Runs are counted in. */
function resolveStatus({
  id,
  summary,
  blockedGates,
  diagnosticFailures,
  hasDiagBlocked,
  hasDiagFailure,
  rateLimitRetryAt,
  nextRetryAt,
  nowMs,
}: {
  id: SourceId;
  summary: SourceSummaryPatch;
  blockedGates: readonly ProviderGateState[];
  diagnosticFailures: readonly DiagnosticsFailure[];
  hasDiagBlocked: boolean;
  hasDiagFailure: boolean;
  rateLimitRetryAt: string | null;
  nextRetryAt: string | null;
  nowMs: number;
}): Pick<UnifiedSourceRow, "primaryStatus" | "processingSummary" | "reason"> {
  const rateLimitedGate = blockedGates.find((g) => g.status === "rate_limited");
  const otherBlockedGate = blockedGates.find(
    (g) => g.status !== "rate_limited",
  );
  const rateLimitedDiag = diagnosticFailures.find(
    (f) => f.reason === "provider_blocked" && f.failureClass === "rate_limited",
  );

  let { primaryStatus, processingSummary } = summary;
  let reason: string | null = null;
  if (summary.authIssue) {
    primaryStatus = {
      kind: "auth",
      label: id === "google_calendar" ? "Reconnect" : "Needs auth",
    };
    // Only Google's summaries describe the sign-in; the rest are sync counts.
    reason =
      id === "gmail" || id === "google_calendar"
        ? processingSummary
        : (diagnosticFailures.find(
            (failure) =>
              failure.reason === "auth_required" && failure.error !== "",
          )?.error ?? null);
  } else if (rateLimitedGate || rateLimitedDiag) {
    primaryStatus = { kind: "rate_limited", label: "Rate limited" };
    reason = nextRetryAt
      ? `Retries at ${formatInstant(rateLimitRetryAt ?? nextRetryAt, "clock")}`
      : null;
    processingSummary = rateLimitRetryAt
      ? `Rate limited until ${formatInstant(rateLimitRetryAt, "clock")}`
      : nextRetryAt
        ? `Rate limited · earliest retry ${formatInstant(nextRetryAt, "clock")}`
        : "Rate limited";
  } else if (otherBlockedGate || hasDiagBlocked) {
    const label = otherBlockedGate
      ? GATE_STATUS_LABEL[otherBlockedGate.status]
      : "Blocked";
    const statusRetryAt = otherBlockedGate
      ? earliestIso(
          blockedGates
            .filter((gate) => gate.status === otherBlockedGate.status)
            .map((gate) => gate.blockedUntil),
          nowMs,
        )
      : nextRetryAt;
    primaryStatus = { kind: "delayed", label };
    processingSummary = statusRetryAt
      ? `${label} until ${formatInstant(statusRetryAt, "clock")}`
      : nextRetryAt
        ? `${label} · earliest retry ${formatInstant(nextRetryAt, "clock")}`
        : label;
    reason = statusRetryAt || nextRetryAt ? processingSummary : null;
  } else if (hasDiagFailure) {
    primaryStatus = { kind: "failed", label: "Failed" };
    if (!summary.sourceSpecificIssue) processingSummary = "Processing failed";
    reason =
      diagnosticFailures.find(({ error }) => error !== "")?.error ??
      summary.reason ??
      null;
  } else if (isProblem(primaryStatus)) {
    reason = summary.reason ?? processingSummary;
  }
  return { primaryStatus, processingSummary, reason };
}

function retryTimes({
  id,
  data,
  blockedGates,
  diagnosticFailures,
  nowMs,
}: {
  id: SourceId;
  data: Data | null;
  blockedGates: readonly ProviderGateState[];
  diagnosticFailures: readonly DiagnosticsFailure[];
  nowMs: number;
}) {
  const rateLimitRetryAt = earliestIso(
    [
      ...blockedGates
        .filter((gate) => gate.status === "rate_limited")
        .map((gate) => gate.blockedUntil),
      ...diagnosticFailures
        .filter(
          (f) =>
            f.reason === "provider_blocked" &&
            f.failureClass === "rate_limited",
        )
        .map((f) => parseRetryUntilIso(f.error)),
      id === "shop" ? data?.shopTimeline.activeRetryAt : null,
      id === "parcel" ? data?.parcelTimeline.activeRetryAt : null,
    ],
    nowMs,
  );
  const nextRetryAt = earliestIso(
    [
      rateLimitRetryAt,
      ...blockedGates.map((gate) => gate.blockedUntil),
      ...diagnosticFailures
        .filter((f) => f.reason === "provider_blocked")
        .map((f) => parseRetryUntilIso(f.error)),
    ],
    nowMs,
  );
  return { rateLimitRetryAt, nextRetryAt };
}

function buildSourceRow({
  id,
  data: householdData,
  sourceStatus: householdStatus,
  gates: allGates,
  diagnosticGroups,
  diagnosticFailures,
  scope,
  revealed,
  nowMs,
}: {
  id: SourceId;
  data: Data | null;
  sourceStatus: SourceStatus | null;
  gates: ProviderGateState[];
  diagnosticGroups: DiagnosticsGroup[];
  diagnosticFailures: DiagnosticsFailure[];
  scope: SourceRowScope;
  revealed: boolean;
  nowMs: number;
}): UnifiedSourceRow {
  const scoped = householdData
    ? scopeSource(id, householdData, householdStatus, scope.only)
    : null;
  const data = scoped?.data ?? null;
  const sourceStatus = scoped?.status ?? householdStatus;
  const gates = allGates.filter((gate) => {
    const owner = gateOwner(gate);
    return scope.only === null || owner === null || owner === scope.only;
  });
  const def = id in DATA_SOURCES ? DATA_SOURCES[id as DataSourceKey] : null;
  const blockedGates = gates.filter(isBlockedGate);
  const arrival = arrivalOf(id);
  const arrivalLabel = arrival === "by_hand" ? "By hand" : "Automatic";
  const rhythmDays = def?.rhythmDays ?? null;
  const visibility = def?.visibility ?? "household";
  const overdueDays = computeOverdueDays(sourceStatus, rhythmDays, nowMs);

  const diagnostics = [...diagnosticGroups, ...diagnosticFailures];
  const hasDiagAuth = diagnostics.some(
    ({ reason }) => reason === "auth_required",
  );
  const hasDiagBlocked = diagnostics.some(
    ({ reason }) => reason === "provider_blocked",
  );
  const hasDiagFailure = diagnostics.some(
    ({ reason }) => reason !== "provider_blocked" && reason !== "auth_required",
  );

  const { rateLimitRetryAt, nextRetryAt } = retryTimes({
    id,
    data,
    blockedGates,
    diagnosticFailures,
    nowMs,
  });

  const base: SourceSummaryPatch = {
    connectionSummary:
      sourceStatus?.connected === true
        ? "Connected"
        : sourceStatus?.connected === false
          ? "Not connected"
          : rhythmDays !== null
            ? `${arrivalLabel} · every ${formatCount(rhythmDays)} days`
            : arrivalLabel,
    authSummary: SOURCE_SETUP_META[id].privateConnection
      ? sourceStatus?.connected === false
        ? "Not connected"
        : hasDiagAuth
          ? "Needs authorization"
          : "Authorized"
      : null,
    authIssue: hasDiagAuth,
    processingSummary: "Healthy",
    activityMetric: null,
    primaryStatus: defaultPrimaryStatus(sourceStatus, overdueDays, rhythmDays),
    sourceSpecificIssue: false,
  };

  const summary = summarizeSourceSpecific({
    id,
    data,
    sourceStatus,
    gates,
    blockedGates,
    hasDiagAuth,
    base,
    alone: scope.only !== null && !scoped?.householdCounts,
  });

  const { primaryStatus, processingSummary, reason } = resolveStatus({
    id,
    summary,
    blockedGates,
    diagnosticFailures,
    hasDiagBlocked,
    hasDiagFailure,
    rateLimitRetryAt,
    nextRetryAt,
    nowMs,
  });

  const problem = isProblem(primaryStatus);
  // An older snapshot can hold nothing of a member's own for a source.
  const unsplit = Boolean(
    householdData &&
    scoped?.householdCounts &&
    scoped.householdSync &&
    memberDaysFor(id, householdData) === null,
  );
  const shared = unsplit || (visibility === "household" && !isMemberSource(id));
  const problemOwners =
    problem && data
      ? ownersOfProblem(id, data, primaryStatus, blockedGates)
      : [];

  return {
    id,
    label: sourceDisplayLabel(id),
    description: defaultDescription(id),
    visibility,
    shared,
    revealed,
    sourceStatus,
    overdueDays,
    connectionSummary: summary.connectionSummary,
    authSummary: summary.authSummary,
    authIssue: summary.authIssue,
    processingSummary,
    primaryStatus,
    reason,
    problemOwners,
    household: {
      problem:
        problem &&
        !shared &&
        problemOwners.length === 0 &&
        !diagnosticFailures.some((failure) => failure.controlledByViewer),
      counts: !shared && (scoped?.householdCounts ?? false),
      sync: !shared && (scoped?.householdSync ?? false),
    },
    needsAttention:
      problem ||
      primaryStatus.kind === "overdue" ||
      primaryStatus.kind === "due",
    activity:
      householdData && isMemberSource(id) && !unsplit
        ? memberActivity({
            id,
            data: householdData,
            scope,
            householdCounts: scoped?.householdCounts ?? false,
            householdFacts: [
              summary.connectionSummary,
              ...(summary.activityMetric ? [summary.activityMetric] : []),
            ],
            nowMs,
          })
        : [
            {
              key: "household",
              owner: null,
              household: false,
              facts: sharedFacts(id, summary, rhythmDays),
              series: householdData ? householdSeries(id, householdData) : null,
            },
          ],
    gates,
    diagnosticGroups,
    diagnosticFailures,
    nextRetryAt,
  };
}

/** Whose part of the source has the problem, as far as the snapshot records. */
function ownersOfProblem(
  id: SourceId,
  data: Data,
  { kind }: SourcePrimaryStatus,
  blockedGates: readonly ProviderGateState[],
): LedgerPartyShortcode[] {
  const owners: readonly (LedgerPartyShortcode | null)[] =
    kind === "rate_limited" || kind === "delayed"
      ? blockedGates.map(gateOwner)
      : kind === "cap"
        ? data.parcelTimeline.capWarningAccounts.map((a) => a.ledgerPartyId)
        : id === "parcel" && kind === "failed"
          ? data.parcelTimeline.recentReceipts
              .filter((receipt) => receipt.error !== null)
              .map((receipt) => receipt.ledgerPartyId)
          : id === "gmail" && kind === "failed"
            ? (data.mailByMember ?? [])
                .filter((entry) => entry.funnel.failed > 0)
                .map((entry) => entry.ledgerPartyId)
            : [];
  return [...new Set(owners)].filter((owner) => owner !== null);
}

export function buildUnifiedSourceRows({
  data,
  sourceStatuses,
  diagnostics,
  scope,
  members,
  revealed,
  nowMs,
}: {
  data: Data | null;
  sourceStatuses: readonly SourceStatus[];
  diagnostics: WorkDiagnosticsData | undefined;
  scope: SourceRowScope;
  /** The whole roster, to name owners in a revealed source. */
  members: readonly LedgerPartyShortcode[];
  /** Sources to show even when only another member uses them. */
  revealed: ReadonlySet<SourceId>;
  nowMs: number;
}): { rows: UnifiedSourceRow[]; hidden: HiddenSource[] } {
  const statusByKey = new Map<SourceId, SourceStatus>(
    sourceStatuses.map((status) => [status.key, status]),
  );

  const ids = new Set<SourceId>(statusByKey.keys());
  function groupBySource<T>(
    items: readonly T[],
    sourceOf: (item: T) => SourceId | null,
  ) {
    const groups = new Map<SourceId, T[]>();
    for (const item of items) {
      const id = sourceOf(item);
      if (!id) continue;
      ids.add(id);
      const group = groups.get(id);
      if (group) group.push(item);
      else groups.set(id, [item]);
    }
    return groups;
  }
  const gatesBySource = groupBySource(data?.providerGates ?? [], (gate) =>
    sourceIdForProviderGate(gate.provider),
  );
  const groupsBySource = groupBySource(diagnostics?.groups ?? [], (group) =>
    group.type === "integrity" ? null : sourceIdForDiagnosticKind(group.kind),
  );
  const failuresBySource = groupBySource(
    diagnostics?.failures ?? [],
    (failure) => sourceIdForDiagnosticKind(failure.kind),
  );

  if (data) {
    ids.add("gmail");
    ids.add("shop");
    ids.add("parcel");
    ids.add("google_calendar");
    ids.add("messages");
    ids.add("attachments");
    ids.add("calendar_feed");
    if (!statusByKey.has("monarch") && !statusByKey.has("statement_import")) {
      ids.add("bank");
    }
  }

  const othersOnly = (id: SourceId): LedgerPartyShortcode[] => {
    const { only } = scope;
    if (
      only === null ||
      !data ||
      groupsBySource.has(id) ||
      failuresBySource.has(id) ||
      // An older snapshot cannot say that nothing here is this member's.
      (isMemberSource(id) && memberDaysFor(id, data) === null)
    )
      return [];
    const owners = sourceOwners(id, data);
    return owners.includes(only) || owners.includes(null)
      ? []
      : owners.filter((owner) => owner !== null);
  };
  const hidden: HiddenSource[] = [];
  const rows = [...ids].flatMap((id) => {
    const owners = othersOnly(id);
    if (owners.length > 0 && !revealed.has(id)) {
      hidden.push({ id, label: sourceDisplayLabel(id), owners });
      return [];
    }
    return buildSourceRow({
      id,
      data,
      sourceStatus: statusByKey.get(id) ?? null,
      gates: gatesBySource.get(id) ?? [],
      diagnosticGroups: groupsBySource.get(id) ?? [],
      diagnosticFailures: failuresBySource.get(id) ?? [],
      scope: owners.length > 0 ? { only: null, named: members } : scope,
      revealed: owners.length > 0,
      nowMs,
    });
  });

  rows.sort((a, b) => {
    const rankDiff = sortRank(a) - sortRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (
      a.primaryStatus.kind === "overdue" &&
      b.primaryStatus.kind === "overdue"
    ) {
      const overdueDiff = (b.overdueDays ?? 0) - (a.overdueDays ?? 0);
      if (overdueDiff !== 0) return overdueDiff;
    }
    return (
      (CATALOG_ORDER.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (CATALOG_ORDER.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    );
  });
  return { rows, hidden };
}
