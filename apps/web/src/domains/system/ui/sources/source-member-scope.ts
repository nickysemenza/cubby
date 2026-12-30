import {
  ledgerPartyShortcode,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";

import { isBlockedGate } from "./provider-gate-model";
import type { SourceId } from "./source-recovery-model";

type Data = NonNullable<SourcesOverview["data"]>;
type SourceStatus = SourcesOverview["sourceStatuses"][number];

/** Whose data the rows are built from. */
export interface SourceRowScope {
  /** The one member on screen, or null when nobody's data is filtered out. */
  only: LedgerPartyShortcode | null;
  /** Members whose lines are named, in display order; empty names nobody. */
  named: readonly LedgerPartyShortcode[];
}

/** Sources whose records each belong to one member. */
const MEMBER_SOURCE_DAYS = {
  shop: "shop",
  parcel: "parcel",
  google_calendar: "google-calendar",
  messages: "messages",
} as const satisfies Partial<
  Record<SourceId, NonNullable<Data["sourceDaysByMember"]>[number]["source"]>
>;

export const isMemberSource = (
  id: SourceId,
): id is keyof typeof MEMBER_SOURCE_DAYS | "gmail" =>
  id === "gmail" || Object.hasOwn(MEMBER_SOURCE_DAYS, id);

/** The member a gate's key names, or null for a gate the household shares. */
export function gateOwner(
  gate: Pick<ProviderGateState, "gateKey">,
): LedgerPartyShortcode | null {
  const parsed = ledgerPartyShortcode.safeParse(
    gate.gateKey.slice(gate.gateKey.indexOf(":") + 1),
  );
  return parsed.success ? parsed.data : null;
}

export interface MemberDay {
  day: string;
  count: number;
  /** Mail only: how many of that day's emails are linked to a Purchase now. */
  linked?: number;
}

export interface MemberDays {
  ledgerPartyId: LedgerPartyShortcode | null;
  days: readonly MemberDay[];
}

/** Daily history by owner, or null when the snapshot predates the split. */
export function memberDaysFor(id: SourceId, data: Data): MemberDays[] | null {
  if (id === "gmail") {
    return (
      data.mailByMember?.map(({ ledgerPartyId, days }) => ({
        ledgerPartyId,
        days: days.map(({ day, received, linked }) => ({
          day,
          count: received,
          linked,
        })),
      })) ?? null
    );
  }
  if (!isMemberSource(id)) return null;
  const source = MEMBER_SOURCE_DAYS[id];
  return (
    data.sourceDaysByMember
      ?.filter((entry) => entry.source === source)
      .map(({ ledgerPartyId, days }) => ({ ledgerPartyId, days })) ?? null
  );
}

/** When each member's own part of a source last succeeded, or last reported. */
export function memberLastSync(
  id: SourceId,
  data: Data,
  member: LedgerPartyShortcode,
): string | null {
  const own = (
    rows: readonly { ledgerPartyId: string | null; at: string }[],
  ): string | null =>
    rows.reduce<string | null>(
      (latest, { ledgerPartyId, at }) =>
        ledgerPartyId === member &&
        (latest === null || Date.parse(at) > Date.parse(latest))
          ? at
          : latest,
      null,
    );
  if (id === "shop") {
    return own(
      data.shopTimeline.recentWindows.map((row) => ({
        ledgerPartyId: row.ledgerPartyId,
        at: row.completedAt,
      })),
    );
  }
  if (id === "parcel") {
    return own(
      data.parcelTimeline.recentReceipts
        .filter((row) => row.error === null)
        .map((row) => ({
          ledgerPartyId: row.ledgerPartyId,
          at: row.completedAt,
        })),
    );
  }
  if (id === "google_calendar") {
    return own(
      data.googleCalendarTimeline.recentReceipts
        .filter((row) => row.status === "ok")
        .map((row) => ({
          ledgerPartyId: row.ledgerPartyId,
          at: row.createdAt,
        })),
    );
  }
  if (id === "messages") {
    return own(
      data.messageIntakeTimeline.recent.map((row) => ({
        ledgerPartyId: row.ledgerPartyId,
        at: row.receivedAt,
      })),
    );
  }
  return null;
}

/** Everyone the snapshot shows using a source: connected, or with activity. */
export function sourceOwners(
  id: SourceId,
  data: Data,
): (LedgerPartyShortcode | null)[] {
  if (!isMemberSource(id)) return [null];
  const owners = new Set<LedgerPartyShortcode | null>();
  for (const gate of data.providerGates) {
    if (gate.provider === id && gate.connected) owners.add(gateOwner(gate));
  }
  // The snapshot lists every member, so an entry alone proves nothing.
  for (const { ledgerPartyId, days } of memberDaysFor(id, data) ?? []) {
    if (days.some(({ count }) => count > 0)) owners.add(ledgerPartyId);
  }
  if (id === "gmail") {
    for (const { ledgerPartyId, funnel, queue } of data.mailByMember ?? []) {
      if (funnel.known > 0 || queue.readyToImport > 0 || queue.activeRuns > 0)
        owners.add(ledgerPartyId);
    }
  }
  const receipts =
    id === "shop"
      ? data.shopTimeline.recentWindows
      : id === "parcel"
        ? data.parcelTimeline.recentReceipts
        : id === "google_calendar"
          ? data.googleCalendarTimeline.recentReceipts
          : id === "messages"
            ? data.messageIntakeTimeline.recent
            : [];
  for (const { ledgerPartyId } of receipts) owners.add(ledgerPartyId);
  return [...owners];
}

interface ScopedSource {
  data: Data;
  status: SourceStatus | null;
  /** The connection and counts still cover the whole household. */
  householdCounts: boolean;
  /** The last sync is the household's latest, not this member's own. */
  householdSync: boolean;
}

/**
 * One source's facts with other members' parts removed. Facts the snapshot
 * records only for the household stay, and are flagged so the row can say so.
 */
export function scopeSource(
  id: SourceId,
  data: Data,
  status: SourceStatus | null,
  only: LedgerPartyShortcode | null,
): ScopedSource {
  if (only === null || !isMemberSource(id)) {
    return { data, status, householdCounts: false, householdSync: false };
  }
  const gate = data.providerGates.find(
    (candidate) => candidate.provider === id && gateOwner(candidate) === only,
  );
  const ownSync = memberLastSync(id, data, only);
  const mail =
    id === "gmail"
      ? data.mailByMember?.find((entry) => entry.ledgerPartyId === only)
      : undefined;
  const connected =
    gate?.connected ?? (mail && mail.funnel.known === 0 ? false : null);
  const scopedStatus: SourceStatus | null = status && {
    ...status,
    ...(connected === null ? {} : { connected }),
    ...(connected === false
      ? { state: "not_connected" as const }
      : connected && status.state === "not_connected"
        ? { state: "ok" as const }
        : {}),
    ...(ownSync === null
      ? {}
      : id === "messages"
        ? { lastReportedAt: ownSync, lastSuccessfulCheckAt: null }
        : { lastSuccessfulCheckAt: ownSync }),
  };
  const base = {
    status: scopedStatus,
    householdSync: ownSync === null,
  };
  const mine = (row: { ledgerPartyId: LedgerPartyShortcode | null }) =>
    row.ledgerPartyId === only;
  const gateCounts = gate && {
    connectedMembers: Number(gate.connected),
    activeRetryAt: isBlockedGate(gate) ? gate.blockedUntil : null,
    totalUpstream429s: gate.upstream429Count,
    totalLocalDeferrals: gate.localDeferralCount,
  };

  if (id === "gmail") {
    return {
      ...base,
      householdCounts: !mail,
      data: mail
        ? {
            ...data,
            globalEmailFunnel: { ...data.globalEmailFunnel, ...mail.funnel },
            mailImportQueue: { ...data.mailImportQueue, ...mail.queue },
          }
        : data,
    };
  }
  if (id === "shop") {
    return {
      ...base,
      householdCounts: !gate,
      data: {
        ...data,
        shopTimeline: {
          ...data.shopTimeline,
          ...gateCounts,
          recentWindows: data.shopTimeline.recentWindows.filter(mine),
        },
      },
    };
  }
  if (id === "parcel") {
    return {
      ...base,
      householdCounts: !gate,
      data: {
        ...data,
        parcelTimeline: {
          ...data.parcelTimeline,
          ...gateCounts,
          // An account that answered its gate is not the unreadable one.
          ...(gate ? { unavailableAccounts: 0 } : {}),
          capWarningAccounts:
            data.parcelTimeline.capWarningAccounts.filter(mine),
          recentReceipts: data.parcelTimeline.recentReceipts.filter(mine),
        },
      },
    };
  }
  // Calendar and text counts carry no owner; only their receipts do.
  return { ...base, householdCounts: true, data };
}
