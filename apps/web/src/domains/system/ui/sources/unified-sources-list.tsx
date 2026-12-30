import { DATA_SOURCES, dataSourceKey } from "@cubby/schemas/data-sources";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { PARCEL_STORED_DELIVERY_CAP } from "@cubby/schemas/parcel";
import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import { RecoveryFailureList } from "~/domains/system/ui/recovery-detail";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import { StackedValue } from "~/ui/data-ink/stacked-value";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { type Fact, Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { StatusText } from "~/ui/primitives/status-text";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { EmailFunnelSummary, TemplateDriftAlerts } from "./email-funnel";
import { GoogleCalendarSyncPanel } from "./google-calendar-sync";
import { AttachmentSearch, BankBalanceSheet } from "./intake-ledgers";
import { MessageIntakePanel } from "./message-intake";
import { ParcelSyncPanel } from "./parcel-sync";
import {
  GATE_STATUS_LABEL,
  gateCountdown,
  hasFutureUnblock,
  isBlockedGate,
} from "./provider-gate-model";
import { ShopSyncTimeline } from "./shop-sync";
import {
  canClearProviderBlock,
  type DataSourceKey,
  type DiagnosticsFailure,
  type DiagnosticsGroup,
  isRetryWindowActive,
  normalizeSourceId,
  parseRetryUntilIso,
  SOURCE_SETUP_META,
  sourceDisplayLabel,
  type SourceId,
  sourceIdForDiagnosticKind,
  sourceIdForFocusKey,
  sourceIdForProviderGate,
  type WorkDiagnosticsData,
} from "./source-recovery-model";
import type { SourcesView } from "./sources-search";

type Data = NonNullable<SourcesOverview["data"]>;
type SourceStatus = SourcesOverview["sourceStatuses"][number];

const CATALOG_ORDER = new Map<SourceId, number>([
  ...dataSourceKey.options.map((key, index) => [key, index] as const),
  ["bank", 100],
  ["attachments", 101],
  ["calendar_feed", 102],
  ["ai", 103],
]);

const MEMBER_ONLY_NOTE = "Only you see this";

const GATE_BADGE = {
  open: { stage: "done", phase: "finished" },
  rate_limited: { stage: "waiting", phase: "active" },
  quiet_hours: { stage: "waiting", phase: "active" },
  funding: { stage: "waiting", phase: "active" },
  disconnected: { stage: "ended", phase: "finished" },
} as const satisfies Record<
  ProviderGateStatus,
  { stage: "done" | "waiting" | "ended"; phase: "finished" | "active" }
>;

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

export interface UnifiedSourceRow {
  id: SourceId;
  label: string;
  description: string;
  arrival: "automatic" | "by_hand";
  arrivalLabel: "Automatic" | "By hand";
  rhythmDays: number | null;
  visibility: "household" | "member";
  sourceStatus: SourceStatus | null;
  overdueDays: number | null;
  connectionSummary: string;
  authSummary: string | null;
  authIssue: boolean;
  processingSummary: string;
  activityMetric: string | null;
  primaryStatus: SourcePrimaryStatus;
  gates: ProviderGateState[];
  diagnosticGroups: DiagnosticsGroup[];
  diagnosticFailures: DiagnosticsFailure[];
  nextRetryAt: string | null;
  autoExpand: boolean;
  trend?: { label: string; days: { day: string; value: number }[] };
}

interface SourceSummaryPatch {
  connectionSummary: string;
  authSummary: string | null;
  authIssue: boolean;
  processingSummary: string;
  activityMetric: string | null;
  primaryStatus: SourcePrimaryStatus;
  sourceSpecificIssue: boolean;
}

const isBankSource = (id: SourceId) =>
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

function overdueLabel(days: number | null): string {
  if (days === null) return "Overdue";
  return days === 1
    ? "Overdue by 1 day"
    : `Overdue by ${formatCount(days)} days`;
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

function sortRank(row: UnifiedSourceRow): number {
  const { kind } = row.primaryStatus;
  if (
    kind === "auth" ||
    kind === "failed" ||
    kind === "rate_limited" ||
    kind === "delayed" ||
    kind === "cap"
  ) {
    return 0;
  }
  if (kind === "overdue") return 1;
  if (kind === "due") return 2;
  if (row.arrival === "by_hand") return 3;
  if (kind === "not_connected") return 5;
  return 4;
}

function trendForSource(
  id: SourceId,
  data: Data | null,
): UnifiedSourceRow["trend"] {
  if (!data) return undefined;
  const activity = data.activityHistory;
  if (id === "gmail" && activity) {
    return {
      label: "Emails added",
      days: activity.map(({ day, emailsAdded }) => ({
        day,
        value: emailsAdded,
      })),
    };
  }
  if ((id === "statement_import" || id === "bank") && activity) {
    return {
      label: "Bank imports",
      days: activity.map(({ day, bankImports }) => ({
        day,
        value: bankImports,
      })),
    };
  }
  if (id === "attachments" && activity) {
    return {
      label: "Photos last embedded",
      days: activity.map(({ day, photosLastEmbedded }) => ({
        day,
        value: photosLastEmbedded,
      })),
    };
  }
  if (id === "calendar_feed" && activity) {
    return {
      label: "CalDAV writes",
      days: activity.map(({ day, calDavWrites }) => ({
        day,
        value: calDavWrites,
      })),
    };
  }
  const receiptKey =
    id === "shop"
      ? "shop"
      : id === "parcel"
        ? "parcel"
        : id === "google_calendar"
          ? "google-calendar"
          : id === "messages"
            ? "messages"
            : null;
  const receipts = receiptKey ? data.receiptHistory?.[receiptKey] : undefined;
  return receipts
    ? {
        label: "Sync receipts",
        days: receipts.map(({ day, receipts: value }) => ({ day, value })),
      }
    : undefined;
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
  const driftCount = data.templateDriftAlerts.length;
  const sourceSpecificIssue = funnel.failed > 0 || driftCount > 0;
  const processingSummary = hasDiagAuth
    ? "Paused for authorization"
    : funnel.failed > 0
      ? `${formatCount(funnel.failed)} failed · ${formatCount(queue.activeRuns)}/${formatCount(queue.maxActiveRuns)} active runs`
      : driftCount > 0
        ? `${formatCount(driftCount)} template drift ${driftCount === 1 ? "alert" : "alerts"}`
        : !isConnected
          ? "Not connected"
          : `${formatCount(queue.readyToImport)} ready · ${formatCount(queue.activeRuns)}/${formatCount(queue.maxActiveRuns)} active runs`;
  const primaryStatus: SourcePrimaryStatus =
    !sourceStatus && !isConnected
      ? { kind: "not_connected" }
      : sourceSpecificIssue
        ? {
            kind: "failed",
            label: funnel.failed > 0 ? "Attention" : "Template drift",
          }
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
    activityMetric: `${formatCount(funnel.linked)} / ${formatCount(funnel.related)} linked · ${formatCount(queue.readyToImport)} ready`,
    processingSummary,
    primaryStatus,
    sourceSpecificIssue,
  };
}

function summarizeShop(
  data: Data,
  sourceStatus: SourceStatus | null,
  hasDiagAuth: boolean,
  base: SourceSummaryPatch,
): SourceSummaryPatch {
  const shop = data.shopTimeline;
  const connected = shop.connectedMembers > 0;
  return {
    ...base,
    connectionSummary: connected
      ? `Connected (${formatCount(shop.connectedMembers)} ${shop.connectedMembers === 1 ? "member" : "members"})`
      : "Not connected",
    authSummary: connected
      ? hasDiagAuth
        ? "Needs authorization"
        : "Authorized"
      : "Not connected",
    activityMetric: `${formatCount(shop.connectedMembers)} connected · ${formatCount(shop.recentWindows.length)} windows`,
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
): SourceSummaryPatch {
  const parcel = data.parcelTimeline;
  const connected = parcel.connectedMembers > 0;
  const capReached = parcel.capWarningAccounts.some(
    (a) => a.capReachedAt !== null,
  );
  const capWarn = parcel.capWarningAccounts.length > 0;
  const hasUnavailable = parcel.unavailableAccounts > 0;
  const receiptError = parcel.recentReceipts.some((r) => r.error !== null);
  const primaryStatus: SourcePrimaryStatus = capReached
    ? { kind: "cap", label: "Cap paused", destructive: true }
    : capWarn
      ? { kind: "cap", label: "Cap warning", destructive: false }
      : hasUnavailable
        ? { kind: "failed", label: "Unavailable" }
        : receiptError
          ? { kind: "failed", label: "Sync error" }
          : !connected && !sourceStatus
            ? { kind: "not_connected" }
            : connected && !sourceStatus
              ? { kind: "healthy" }
              : base.primaryStatus;
  return {
    ...base,
    connectionSummary: connected
      ? `Connected (${formatCount(parcel.connectedMembers)} ${parcel.connectedMembers === 1 ? "account" : "accounts"})`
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
    activityMetric: `${formatCount(parcel.activeQuota.readUsed)}/${formatCount(parcel.activeQuota.readLimit)} reads · ${formatCount(parcel.activeQuota.addUsed)}/${formatCount(parcel.activeQuota.addLimit)} adds`,
    processingSummary: capReached
      ? `Cap reached (${PARCEL_STORED_DELIVERY_CAP}-delivery store full)`
      : capWarn
        ? `${formatCount(parcel.capWarningAccounts.length)} cap warning${hasUnavailable ? ` · ${formatCount(parcel.unavailableAccounts)} unreadable` : ""}`
        : hasUnavailable
          ? `${formatCount(parcel.unavailableAccounts)} unreadable`
          : `${formatCount(parcel.recentReceipts.length)} recent syncs · ${formatCount(parcel.totalUpstream429s)} 429s`,
    primaryStatus,
    sourceSpecificIssue:
      capReached || capWarn || hasUnavailable || receiptError,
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
    activityMetric: `${formatCount(gcal.enabledCalendars)} enabled · ${formatCount(gcal.recentReceipts.length)} recent syncs`,
    processingSummary:
      gcal.authRequiredCalendars > 0
        ? `${formatCount(gcal.authRequiredCalendars)} ${gcal.authRequiredCalendars === 1 ? "calendar needs" : "calendars need"} Google reconnection`
        : hasDiagAuth
          ? "Google authorization required"
          : gcal.failingCalendars > 0
            ? `${formatCount(gcal.failingCalendars)} failing (Google auth intact)`
            : gcal.enabledCalendars > 0
              ? `${formatCount(gcal.connectedAccounts)} accounts · ${formatCount(gcal.recentReceipts.length)} recent syncs`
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
}: {
  id: SourceId;
  data: Data | null;
  sourceStatus: SourceStatus | null;
  gates: readonly ProviderGateState[];
  blockedGates: readonly ProviderGateState[];
  hasDiagAuth: boolean;
  base: SourceSummaryPatch;
}): SourceSummaryPatch {
  if (id === "gmail" && data) {
    return summarizeGmail(data, sourceStatus, gates, hasDiagAuth, base);
  }
  if (id === "shop" && data) {
    return summarizeShop(data, sourceStatus, hasDiagAuth, base);
  }
  if (id === "parcel" && data) {
    return summarizeParcel(data, sourceStatus, hasDiagAuth, base);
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
    };
  }
  if (isBankSource(id) && data) {
    const bank = data.bankBalanceSheet;
    return {
      ...base,
      activityMetric: `${formatCount(bank.allocatedPurchases)} / ${formatCount(bank.acceptedTransactions)} allocated`,
      processingSummary: `${formatCount(bank.heldOrReviewCount)} held · ${formatCount(bank.unmatchedCount)} unmatched`,
      primaryStatus:
        id === "bank"
          ? bank.unmatchedCount > 0
            ? { kind: "failed", label: "Unmatched" }
            : { kind: "healthy" }
          : base.primaryStatus,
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
      activityMetric: `${formatCount(att.photoVectorsReady)} / ${formatCount(photoTotal)} photos · ${formatCount(att.pdfMarkdownCached)} / ${formatCount(att.pdfTotal)} PDFs`,
      processingSummary: `${formatCount(att.textVectorsReady)} text vectors ready · ${formatCount(att.textVectorsStale)} stale`,
      primaryStatus:
        att.photoVectorsParked > 0
          ? { kind: "failed", label: "Parked" }
          : { kind: "healthy" },
      sourceSpecificIssue: att.photoVectorsParked > 0,
    };
  }
  if (id === "calendar_feed") {
    return {
      ...base,
      connectionSummary: "On-demand probe",
      activityMetric: "Durable Object state",
      processingSummary:
        "Inspect feed token, cached ICS, and uncertain writes on demand",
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
      activityMetric: `${formatCount(gates.length)} ${gates.length === 1 ? "gate" : "gates"}`,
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
    return "Photo embeddings, PDF markdown cache, and record search vectors.";
  }
  if (id === "calendar_feed") {
    return "Durable Object calendar feed state, token, and CalDAV publish health.";
  }
  return "Shared household AI provider gates and funding limits.";
}

function buildSourceRow({
  id,
  data,
  sourceStatus,
  gates,
  diagnosticGroups,
  diagnosticFailures,
  nowMs,
}: {
  id: SourceId;
  data: Data | null;
  sourceStatus: SourceStatus | null;
  gates: ProviderGateState[];
  diagnosticGroups: DiagnosticsGroup[];
  diagnosticFailures: DiagnosticsFailure[];
  nowMs: number;
}): UnifiedSourceRow {
  const def = id in DATA_SOURCES ? DATA_SOURCES[id as DataSourceKey] : null;
  const blockedGates = gates.filter(isBlockedGate);
  const arrival = def?.arrival ?? "automatic";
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
  });

  const rateLimitedGate = blockedGates.find((g) => g.status === "rate_limited");
  const otherBlockedGate = blockedGates.find(
    (g) => g.status !== "rate_limited",
  );
  const rateLimitedDiag = diagnosticFailures.find(
    (f) => f.reason === "provider_blocked" && f.failureClass === "rate_limited",
  );

  let { primaryStatus, processingSummary } = summary;
  if (summary.authIssue) {
    primaryStatus = {
      kind: "auth",
      label: id === "google_calendar" ? "Reconnect" : "Needs auth",
    };
  } else if (rateLimitedGate || rateLimitedDiag) {
    primaryStatus = { kind: "rate_limited", label: "Rate limited" };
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
  } else if (hasDiagFailure) {
    primaryStatus = { kind: "failed", label: "Failed" };
    if (!summary.sourceSpecificIssue) processingSummary = "Processing failed";
  }

  const autoExpand =
    summary.authIssue ||
    blockedGates.length > 0 ||
    diagnosticGroups.length > 0 ||
    diagnosticFailures.length > 0 ||
    summary.sourceSpecificIssue ||
    sourceStatus?.state === "overdue" ||
    sourceStatus?.state === "due";

  return {
    id,
    label: sourceDisplayLabel(id),
    description: defaultDescription(id),
    arrival,
    arrivalLabel,
    rhythmDays,
    visibility,
    sourceStatus,
    overdueDays,
    connectionSummary: summary.connectionSummary,
    authSummary: summary.authSummary,
    authIssue: summary.authIssue,
    processingSummary,
    activityMetric: summary.activityMetric,
    primaryStatus,
    gates,
    diagnosticGroups,
    diagnosticFailures,
    nextRetryAt,
    autoExpand,
    trend: trendForSource(id, data),
  };
}

function buildUnifiedSourceRows({
  data,
  sourceStatuses,
  diagnostics,
  nowMs,
}: {
  data: Data | null;
  sourceStatuses: readonly SourceStatus[];
  diagnostics: WorkDiagnosticsData | undefined;
  nowMs: number;
}): UnifiedSourceRow[] {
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

  const rows = [...ids].map((id) =>
    buildSourceRow({
      id,
      data,
      sourceStatus: statusByKey.get(id) ?? null,
      gates: gatesBySource.get(id) ?? [],
      diagnosticGroups: groupsBySource.get(id) ?? [],
      diagnosticFailures: failuresBySource.get(id) ?? [],
      nowMs,
    }),
  );

  return rows.sort((a, b) => {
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
}

function SourceStatusBadge({
  row,
  nowMs,
}: {
  row: UnifiedSourceRow;
  nowMs: number;
}) {
  const status = row.primaryStatus;
  switch (status.kind) {
    case "auth":
      return (
        <Badge variant="destructive" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "rate_limited": {
      const countdown = row.nextRetryAt
        ? formatCountdown(Date.parse(row.nextRetryAt), nowMs)
        : null;
      return (
        <StateBadge
          option={{ label: status.label, stage: "waiting" }}
          phase="active"
          reason={countdown}
        />
      );
    }
    case "delayed":
      return (
        <StateBadge
          option={{ label: status.label, stage: "waiting" }}
          phase="active"
        />
      );
    case "failed":
      return (
        <Badge variant="warning" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "cap":
      return (
        <Badge
          variant={status.destructive ? "destructive" : "warning"}
          size="sm"
        >
          <WarningIcon aria-hidden weight="bold" />
          {status.label}
        </Badge>
      );
    case "overdue":
      return (
        <Badge variant="urgency" size="sm">
          <WarningIcon aria-hidden weight="bold" />
          {overdueLabel(status.days)}
        </Badge>
      );
    case "due":
      return (
        <Badge variant="warning" size="sm">
          <CalendarIcon aria-hidden weight="bold" />
          Due today
        </Badge>
      );
    case "not_connected":
      return (
        <StateBadge
          option={{ label: "Not connected", stage: "ended" }}
          phase="finished"
        />
      );
    case "never":
      return (
        <StateBadge
          option={{ label: "None recorded yet", stage: "waiting" }}
          phase="active"
        />
      );
    case "up_to_date":
      return (
        <StateBadge
          option={{ label: "Up to date", stage: "done" }}
          phase="finished"
        />
      );
    case "healthy":
      return (
        <StateBadge
          option={{ label: "Healthy", stage: "done" }}
          phase="finished"
        />
      );
    case "probe":
      return (
        <Badge variant="slate" size="sm">
          On-demand probe
        </Badge>
      );
    case "ok_quiet":
      return <span className="text-muted-foreground">—</span>;
  }
}

function LastSyncedCell({
  status,
  nowMs,
}: {
  status: SourceStatus | null;
  nowMs: number;
}) {
  if (!status) return <span className="text-muted-foreground">—</span>;
  if (status.lastSuccessfulCheckAt) {
    return <DateDisplay timestamp={status.lastSuccessfulCheckAt} />;
  }
  if (status.lastReportedAt) {
    const reportedAt = new Date(status.lastReportedAt);
    return (
      <time
        dateTime={status.lastReportedAt}
        title={`Last reported ${formatInstant(reportedAt, "timestampExact")}`}
        suppressHydrationWarning
      >
        <StackedValue
          primary={formatCompactRelative(reportedAt, nowMs).replace(
            / ago$/,
            "",
          )}
          secondary="reported"
        />
      </time>
    );
  }
  return <span className="text-muted-foreground">—</span>;
}

function SourceProviderGatesDetail({
  gates,
  nowMs,
  onCleared,
}: {
  gates: readonly ProviderGateState[];
  nowMs: number;
  onCleared: () => void;
}) {
  const clearGate = useMutation(
    maintenance.clearProviderGate.mutationOptions({
      onSuccess: onCleared,
      onError: (error: Error) =>
        showErrorToast(error, "Couldn't clear expired block"),
    }),
  );
  if (gates.length === 0) return null;

  return (
    <Stack gap="xs">
      <h4 className="text-xs font-semibold text-foreground-strong">
        Provider limits &amp; gates
      </h4>
      <ul className="divide-y divide-hairline-soft rounded-sheet border border-border/70 bg-sheet/50">
        {gates.map((gate) => {
          const badge = GATE_BADGE[gate.status];
          const countdown = gateCountdown(gate, nowMs);
          const rateLimitActive =
            gate.status === "rate_limited" && countdown !== null;
          const canClearExpired = canClearProviderBlock({
            status: gate.status,
            blockedUntil: gate.blockedUntil,
            nowMs,
          });
          return (
            <li key={gate.gateKey} className="space-y-1.5 px-3 py-2 text-xs">
              <Row align="center" justify="between" gap="sm" wrap>
                <span className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "font-medium",
                      !gate.connected && "text-muted-foreground",
                    )}
                  >
                    {gate.label}
                  </span>
                  <StateBadge
                    option={{
                      label: GATE_STATUS_LABEL[gate.status],
                      stage: badge.stage,
                    }}
                    phase={badge.phase}
                  />
                  {gate.blockedUntil && countdown ? (
                    <span
                      className="font-mono text-muted-foreground tabular-nums"
                      title={formatInstant(gate.blockedUntil, "timestampExact")}
                    >
                      Next eligible retry{" "}
                      {formatInstant(gate.blockedUntil, "clock")} ({countdown})
                    </span>
                  ) : null}
                </span>
                <span className="font-mono text-muted-foreground tabular-nums">
                  {formatCount(gate.upstream429Count)} 429s ·{" "}
                  {formatCount(gate.localDeferralCount)} deferred ·{" "}
                  {formatCount(gate.waitingRunCount)} waiting runs
                  {gate.streak > 0
                    ? ` · streak ${formatCount(gate.streak)}`
                    : ""}
                </span>
              </Row>
              {rateLimitActive && gate.blockedUntil ? (
                <p className="text-muted-foreground">
                  Rate limit enforced — waiting Runs resume automatically at{" "}
                  <span className="font-mono tabular-nums">
                    {formatInstant(gate.blockedUntil, "clock")}
                  </span>
                  .
                </p>
              ) : null}
              {gate.status === "funding" ? (
                <p className="text-muted-foreground">
                  Paused for AI funding limits — waiting Runs resume when budget
                  reopens.
                </p>
              ) : null}
              {gate.status === "quiet_hours" ? (
                <p className="text-muted-foreground">
                  Paused for quiet hours — routine work resumes automatically
                  after quiet hours end.
                </p>
              ) : null}
              {gate.lastErrorDetail ? (
                <Panel
                  tone="muted"
                  caption="Provider evidence"
                  actions={
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyTextWithToast(
                          gate.lastErrorDetail ?? "",
                          "Details copied",
                        )
                      }
                    >
                      Copy
                    </Button>
                  }
                >
                  <pre className="max-h-40 overflow-auto font-mono text-xs/4 break-words whitespace-pre-wrap text-foreground">
                    {gate.lastErrorDetail}
                  </pre>
                </Panel>
              ) : null}
              {canClearExpired ? (
                <div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={clearGate.isPending}
                    onClick={() => clearGate.mutate({ gateKey: gate.gateKey })}
                  >
                    Clear expired block
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Stack>
  );
}

function SourceExpandedDetail({
  row,
  data,
  nowMs,
  onCollapse,
  onOpenView,
  onRefetchOverview,
  onRefetchDiagnostics,
}: {
  row: UnifiedSourceRow;
  data: Data | null;
  nowMs: number;
  onCollapse: () => void;
  onOpenView?: (view: SourcesView) => void;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const setup = SOURCE_SETUP_META[row.id];
  const { sourceStatus } = row;
  const totalDiagnosticCount = row.diagnosticGroups.reduce(
    (sum, group) => sum + group.count,
    0,
  );
  const countAtLeast = row.diagnosticGroups.some((group) => group.countAtLeast);

  useEffect(() => {
    const node = sectionRef.current;
    if (!node) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCollapse();
    };
    node.addEventListener("keydown", handleKeyDown);
    return () => node.removeEventListener("keydown", handleKeyDown);
  }, [onCollapse]);

  const timestampFacts: Fact[] = (
    [
      ["Last synced", sourceStatus?.lastSuccessfulCheckAt],
      [
        "Last reported",
        sourceStatus?.lastReportedAt !== sourceStatus?.lastSuccessfulCheckAt
          ? sourceStatus?.lastReportedAt
          : null,
      ],
      ["Last brought in", sourceStatus?.lastNewEvidenceAt],
    ] as const
  ).flatMap(([label, timestamp]) =>
    timestamp
      ? [
          {
            label,
            value: <DateDisplay timestamp={timestamp} stacked={false} />,
          },
        ]
      : [],
  );

  const facts: Fact[] = [
    { label: "Connection", value: row.connectionSummary },
    ...(row.authSummary
      ? [
          {
            label: "Authorization",
            value: row.authSummary,
            tone: row.authIssue ? ("destructive" as const) : undefined,
          },
        ]
      : []),
    { label: "Processing", value: row.processingSummary },
    ...(row.nextRetryAt
      ? [
          {
            label: "Next eligible retry",
            value: (
              <span title={formatInstant(row.nextRetryAt, "timestampExact")}>
                {formatInstant(row.nextRetryAt, "clock")} (
                {formatCountdown(Date.parse(row.nextRetryAt), nowMs)})
              </span>
            ),
            className: "font-mono tabular-nums",
            tone: "warning" as const,
          },
        ]
      : []),
    ...timestampFacts,
    {
      label: "Visibility",
      value:
        row.visibility === "member"
          ? MEMBER_ONLY_NOTE
          : "Household health (private credentials stay per member)",
    },
  ];

  const handleClearedGate = () => {
    onRefetchOverview();
    onRefetchDiagnostics();
  };

  return (
    <section
      ref={sectionRef}
      id={`source-detail-${row.id}`}
      aria-label={`${row.label} detail`}
      className="bg-well/25 px-3 py-3"
    >
      <Stack gap="md">
        <Stack gap="xs">
          <p className="text-xs text-muted-foreground">{row.description}</p>
          <Facts layout="inline" facts={facts} />
          <p className="text-xs text-muted-foreground">
            {setup.boundaryNote}
            {setup.sharedAuthNote ? ` ${setup.sharedAuthNote}` : ""}
          </p>
        </Stack>

        <SourceProviderGatesDetail
          gates={row.gates}
          nowMs={nowMs}
          onCleared={handleClearedGate}
        />

        {row.diagnosticFailures.length > 0 || totalDiagnosticCount > 0 ? (
          <Stack gap="xs">
            <h4 className="text-xs font-semibold text-foreground-strong">
              Active failures &amp; affected records
            </h4>
            <RecoveryFailureList
              failures={row.diagnosticFailures}
              totalCount={totalDiagnosticCount}
              countAtLeast={countAtLeast}
              now={nowMs}
              onRetried={onRefetchDiagnostics}
            />
          </Stack>
        ) : null}

        {row.id === "gmail" && data ? (
          <Stack gap="sm">
            <TemplateDriftAlerts alerts={data.templateDriftAlerts} />
            <EmailFunnelSummary data={data} />
          </Stack>
        ) : null}

        {row.id === "shop" && data ? (
          <ShopSyncTimeline timeline={data.shopTimeline} />
        ) : null}

        {row.id === "parcel" && data ? (
          <ParcelSyncPanel timeline={data.parcelTimeline} />
        ) : null}

        {row.id === "google_calendar" && data ? (
          <Stack gap="sm">
            {data.googleCalendarTimeline.authRequiredCalendars > 0 ? (
              <StatusText tone="destructive" as="p">
                Google authorization expired for{" "}
                {formatCount(data.googleCalendarTimeline.authRequiredCalendars)}{" "}
                {data.googleCalendarTimeline.authRequiredCalendars === 1
                  ? "calendar"
                  : "calendars"}
                . Reconnect Google access in personal Settings (affects both
                Gmail and Google Calendar).
              </StatusText>
            ) : data.googleCalendarTimeline.failingCalendars > 0 ? (
              <StatusText tone="warning" as="p">
                Calendar sync hit a calendar-only error. Google authorization
                remains intact; inspect the failing receipts below before
                reconnecting.
              </StatusText>
            ) : null}
            <GoogleCalendarSyncPanel timeline={data.googleCalendarTimeline} />
          </Stack>
        ) : null}

        {row.id === "messages" && data ? (
          <MessageIntakePanel timeline={data.messageIntakeTimeline} />
        ) : null}

        {isBankSource(row.id) && data ? (
          <BankBalanceSheet bank={data.bankBalanceSheet} />
        ) : null}

        {row.id === "attachments" && data ? (
          <AttachmentSearch attachments={data.attachmentSearch} />
        ) : null}

        {row.id === "calendar_feed" ? <CalendarFeedInspectorCard /> : null}

        <Row
          align="center"
          gap="sm"
          wrap
          className="border-t border-hairline-soft pt-2"
        >
          {row.id === "gmail" && onOpenView ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onOpenView("mail")}
            >
              Open full Mail view
            </Button>
          ) : null}
          {isBankSource(row.id) && onOpenView ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onOpenView("reconciliation")}
            >
              Open Reconciliation view
            </Button>
          ) : null}
          {row.id === "google_calendar" && row.authIssue ? (
            <Link
              to="/settings/purchases"
              hash="purchase-email"
              className={buttonVariants({ size: "xs", variant: "default" })}
            >
              Reconnect Google access
            </Link>
          ) : null}
          {setup.links.map((action) => (
            <Link
              key={`${action.to}#${action.hash ?? ""}:${action.label}`}
              to={action.to}
              hash={action.hash}
              search={action.search as never}
              className={buttonVariants({ size: "xs", variant: "outline" })}
            >
              {action.label}
            </Link>
          ))}
        </Row>
      </Stack>
    </section>
  );
}

/**
 * One unified list combining source setup/connection, freshness, processing
 * health, provider gates, and recovery detail. Failures, delays, auth issues,
 * and overdue/due schedules expand automatically in place.
 */
export function UnifiedSourcesList({
  data,
  sourceStatuses,
  diagnostics,
  selectedSource,
  focusKey,
  onSelectSource,
  onOpenView,
  onRefetchOverview,
  onRefetchDiagnostics,
}: {
  data: Data | null;
  sourceStatuses: readonly SourceStatus[];
  diagnostics: WorkDiagnosticsData | undefined;
  selectedSource?: string;
  focusKey?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onOpenView?: (view: SourcesView) => void;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
}) {
  const [mountedAt] = useState(Date.now);
  const displayNow = useDisplayNow() ?? mountedAt;
  const hasTickingRetry = useMemo(() => {
    const gatesTick = hasFutureUnblock(data?.providerGates ?? [], displayNow);
    if (
      gatesTick ||
      isRetryWindowActive(data?.shopTimeline.activeRetryAt, displayNow) ||
      isRetryWindowActive(data?.parcelTimeline.activeRetryAt, displayNow)
    )
      return true;
    return (diagnostics?.failures ?? []).some(
      (failure) =>
        failure.reason === "provider_blocked" &&
        isRetryWindowActive(parseRetryUntilIso(failure.error), displayNow),
    );
  }, [data, diagnostics?.failures, displayNow]);
  const secondNow = useSecondClock(hasTickingRetry);
  const nowMs = hasTickingRetry ? secondNow : displayNow;

  const targetSourceId = useMemo(
    () => normalizeSourceId(selectedSource) ?? sourceIdForFocusKey(focusKey),
    [selectedSource, focusKey],
  );

  const rows = useMemo(
    () =>
      buildUnifiedSourceRows({
        data,
        sourceStatuses,
        diagnostics,
        nowMs,
      }),
    [data, sourceStatuses, diagnostics, nowMs],
  );

  const [manualOpen, setManualOpen] = useState<
    Partial<Record<SourceId, boolean>>
  >({});
  const toggleButtonsRef = useRef(new Map<SourceId, HTMLButtonElement>());
  const focusedTargetRef = useRef<string | null>(null);

  const targetRowExists = targetSourceId
    ? rows.some((row) => row.id === targetSourceId)
    : false;
  const invalidSelectedSource = Boolean(
    selectedSource && (!targetSourceId || !targetRowExists),
  );

  useEffect(() => {
    if (!targetSourceId) {
      focusedTargetRef.current = null;
      return;
    }
    const token = `${selectedSource ?? ""}|${focusKey ?? ""}`;
    if (!targetRowExists || focusedTargetRef.current === token) {
      return;
    }
    focusedTargetRef.current = token;
    setManualOpen((prev) => {
      if (prev[targetSourceId] === undefined) return prev;
      const next = { ...prev };
      delete next[targetSourceId];
      return next;
    });
    queueMicrotask(() => {
      const target = toggleButtonsRef.current.get(targetSourceId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "start" });
    });
  }, [selectedSource, focusKey, targetSourceId, targetRowExists]);

  const isExpanded = (row: UnifiedSourceRow) => {
    const override = manualOpen[row.id];
    if (override !== undefined) return override;
    if (targetSourceId === row.id) return true;
    return row.autoExpand;
  };

  const setExpanded = (id: SourceId, nextOpen: boolean) => {
    setManualOpen((prev) => ({ ...prev, [id]: nextOpen }));
    if (!nextOpen && targetSourceId === id && onSelectSource) {
      onSelectSource(null);
    }
  };

  const toggleRow = (row: UnifiedSourceRow) => {
    setExpanded(row.id, !isExpanded(row));
  };

  const collapseRowAndRestoreFocus = (id: SourceId) => {
    setExpanded(id, false);
    queueMicrotask(() => {
      toggleButtonsRef.current.get(id)?.focus({ preventScroll: true });
    });
  };

  const expandedIssueCount = rows.filter(
    (row) => row.autoExpand && isExpanded(row),
  ).length;

  return (
    <Section
      headingAs="h2"
      title="Sources"
      count={rows.length}
      caption={
        expandedIssueCount > 0
          ? `Setup, freshness, processing health, and provider limits in one list. ${formatCount(expandedIssueCount)} ${expandedIssueCount === 1 ? "source" : "sources"} with active failures, delays, or schedules expanded below.`
          : "Setup, freshness, processing health, and provider limits in one list. Expand any source for detail and personal setup links."
      }
    >
      <Stack gap="sm">
        {invalidSelectedSource ? (
          <p className="text-xs text-muted-foreground">
            Selected source is not present in this snapshot.
          </p>
        ) : null}
        {rows.length === 0 ? (
          <EmptyState size="inline">
            No source status recorded yet. Refresh to check sources.
          </EmptyState>
        ) : (
          <StaticTable
            rows={rows}
            rowKey={(row) => row.id}
            aria-label="Sources"
            columns={[
              {
                id: "source",
                header: "Source",
                rowHeader: true,
                cellClassName: "whitespace-nowrap",
                cell: (row) => {
                  const open = isExpanded(row);
                  return (
                    <span className="inline-flex items-center gap-1.5">
                      <button
                        ref={(node) => {
                          if (node) toggleButtonsRef.current.set(row.id, node);
                          else toggleButtonsRef.current.delete(row.id);
                        }}
                        type="button"
                        aria-expanded={open}
                        aria-controls={
                          open ? `source-detail-${row.id}` : undefined
                        }
                        onClick={() => toggleRow(row)}
                        className="inline-flex items-center gap-1.5 rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {open ? (
                          <ChevronDownIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        ) : (
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        )}
                        <span>{row.label}</span>
                      </button>
                      {row.visibility === "member" ? (
                        <Badge variant="outline" size="xs">
                          <LockIcon aria-hidden />
                          {MEMBER_ONLY_NOTE}
                        </Badge>
                      ) : null}
                    </span>
                  );
                },
              },
              {
                id: "status",
                header: "Status",
                cellClassName: "whitespace-nowrap",
                cell: (row) => <SourceStatusBadge row={row} nowMs={nowMs} />,
              },
              {
                id: "lastSynced",
                header: "Last synced",
                cellClassName: "whitespace-nowrap",
                cell: (row) => (
                  <LastSyncedCell status={row.sourceStatus} nowMs={nowMs} />
                ),
              },
              {
                id: "setup",
                header: "Setup & activity",
                cell: (row) => (
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    {row.arrival === "by_hand" ? (
                      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        <Badge variant="secondary" size="sm">
                          {row.arrivalLabel}
                        </Badge>
                        {row.rhythmDays !== null ? (
                          <span className="text-muted-foreground tabular-nums">
                            every {formatCount(row.rhythmDays)} days
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">
                        {row.connectionSummary}
                      </span>
                    )}
                    {row.activityMetric ? (
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {row.activityMetric}
                      </span>
                    ) : null}
                  </span>
                ),
              },
              {
                id: "lastNewEvidence",
                header: "Last brought in",
                cellClassName: "whitespace-nowrap",
                cell: (row) =>
                  row.sourceStatus?.lastNewEvidenceAt ? (
                    <DateDisplay
                      timestamp={row.sourceStatus.lastNewEvidenceAt}
                    />
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  ),
              },
              {
                id: "trend",
                header: "Last 7 days UTC",
                align: "right",
                cellClassName: "min-w-36",
                cell: (row) => {
                  const trend = row.trend;
                  if (!trend?.days.length) {
                    return <span className="text-muted-foreground">—</span>;
                  }
                  const total = trend.days.reduce(
                    (sum, { value }) => sum + value,
                    0,
                  );
                  return (
                    <span className="block w-full min-w-0" title={trend.label}>
                      <InlineSparkCell
                        values={trend.days.map(({ value }) => value)}
                        periods={trend.days.map(({ day }) => day)}
                        partialLast
                        label={`${row.label} · ${trend.label}`}
                        formatValue={formatCount}
                        value={formatCount(total)}
                      />
                    </span>
                  );
                },
              },
            ]}
            rowDetail={(row) =>
              isExpanded(row) ? (
                <SourceExpandedDetail
                  row={row}
                  data={data}
                  nowMs={nowMs}
                  onCollapse={() => collapseRowAndRestoreFocus(row.id)}
                  onOpenView={onOpenView}
                  onRefetchOverview={onRefetchOverview}
                  onRefetchDiagnostics={onRefetchDiagnostics}
                />
              ) : null
            }
          />
        )}
      </Stack>
    </Section>
  );
}
