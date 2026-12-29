import type {
  CalendarEventCalendarRef,
  CalendarEventItem,
  CalendarRangeInput,
  GoogleCalendarKind,
} from "@cubby/schemas/calendar";
import {
  calendarSourceMatches,
  matchesCalendarMembers,
} from "@cubby/schemas/calendar";
import { GOOGLE_CALENDAR_SOURCE } from "@cubby/schemas/external-id";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  googleCalendarEvent,
  googleCalendarOccurrence,
  googleCalendarSource,
  googleCalendarSync,
} from "~/server/db/google-calendar-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, ledgerParty, outing } from "~/server/db/schema";

import { UID_DOMAIN } from "./contracts";
import {
  type ExpandedOccurrence,
  type ExpansionWindow,
  expandCalendarEvents,
} from "./google-calendar-recurrence";
import { readEventRecords } from "./google-calendar-sync";

/**
 * Google Calendar events for the unified calendar range. Only
 * `getCalendarRange` reads these: the entity item read behind the ICS and
 * CalDAV feeds never sees them, so imported events never publish back out.
 */

const DEFAULT_COLOR = "#4285f4";
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** The calendar an occurrence came from, as consolidation needs it. */
export type EventSourceRef = {
  id: string;
  accountId: string | null;
  remoteCalendarId: string;
  kind: GoogleCalendarKind;
  name: string;
  color: string;
  /** Member LPY- shortcode, or null for shared. */
  memberId: string | null;
};

export type EventContribution = {
  source: EventSourceRef;
  occurrence: ExpandedOccurrence;
};

const KIND_ORDER: Record<GoogleCalendarKind, number> = {
  google: 0,
  birthdays: 1,
  us_holidays: 2,
};

const compareSources = (a: EventSourceRef, b: EventSourceRef) =>
  KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
  a.name.localeCompare(b.name) ||
  a.id.localeCompare(b.id);

const normalizeTitle = (title: string) =>
  title.toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * Two members syncing one physical calendar read the same events. Google's
 * Birthdays calendar shares one id across accounts but holds each account's
 * own contacts, so it stays scoped to its account.
 */
const physicalCalendarKey = (source: EventSourceRef) =>
  source.kind === "birthdays"
    ? `${source.accountId ?? ""}\u0000${source.remoteCalendarId}`
    : source.remoteCalendarId;

const isBirthdaySource = (contribution: EventContribution) =>
  contribution.source.kind === "birthdays";

class UnionFind {
  private readonly parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

const exactTimeKey = (o: ExpandedOccurrence) =>
  [
    normalizeTitle(o.summary),
    o.startDate,
    o.endDateExclusive,
    o.allDay ? "1" : "0",
    o.startAt?.toISOString() ?? "",
    o.endAt?.toISOString() ?? "",
  ].join("\u0000");

/**
 * One item per real-world occurrence:
 * 1. the same physical calendar synced by two members coalesces;
 * 2. invites shared across calendars merge by iCalUID and original start, or
 *    failing that by identical title and times;
 * 3. the item lists every contributing calendar, their members, and whether
 *    any of them is shared.
 */
export function consolidateCalendarEvents(
  contributions: readonly EventContribution[],
): CalendarEventItem[] {
  const sorted = [...contributions].sort(
    (a, b) =>
      compareSources(a.source, b.source) ||
      a.occurrence.occurrenceId.localeCompare(b.occurrence.occurrenceId),
  );
  const sets = new UnionFind(sorted.length);
  const firstBy = new Map<string, number>();
  const link = (key: string, index: number) => {
    const first = firstBy.get(key);
    if (first === undefined) firstBy.set(key, index);
    else sets.union(first, index);
  };
  sorted.forEach(({ source, occurrence }, index) => {
    link(
      `p\u0000${physicalCalendarKey(source)}\u0000${occurrence.occurrenceId}`,
      index,
    );
    if (occurrence.iCalUid)
      link(
        `u\u0000${occurrence.iCalUid}\u0000${occurrence.originalStartKey}`,
        index,
      );
  });
  // Title-and-time fallback only joins groups from distinct calendars, so two
  // same-named events on one calendar stay two items.
  const calendarsByRoot = new Map<number, Set<string>>();
  sorted.forEach(({ source }, index) => {
    const root = sets.find(index);
    const keys = calendarsByRoot.get(root) ?? new Set<string>();
    keys.add(physicalCalendarKey(source));
    calendarsByRoot.set(root, keys);
  });
  const byTime = new Map<string, number[]>();
  for (const root of calendarsByRoot.keys()) {
    // Keep Birthdays-calendar entries out of the generic title/time fallback so
    // an unrelated all-day event sharing a person's name never merges with it.
    if (isBirthdaySource(sorted[root]!)) continue;
    const key = exactTimeKey(sorted[root]!.occurrence);
    byTime.set(key, [...(byTime.get(key) ?? []), root]);
  }
  for (const roots of byTime.values()) {
    const groups: number[] = [];
    for (const root of roots) {
      const calendars = calendarsByRoot.get(root)!;
      const match = groups.find((group) =>
        [...calendars].every((key) => !calendarsByRoot.get(group)!.has(key)),
      );
      if (match === undefined) {
        groups.push(root);
      } else {
        sets.union(match, root);
        calendarsByRoot.set(
          match,
          new Set([...calendarsByRoot.get(match)!, ...calendars]),
        );
      }
    }
  }
  const grouped = new Map<number, EventContribution[]>();
  sorted.forEach((contribution, index) => {
    const root = sets.find(index);
    grouped.set(root, [...(grouped.get(root) ?? []), contribution]);
  });
  const items: CalendarEventItem[] = [];
  for (const group of grouped.values()) {
    const primary = group[0]!.occurrence;
    const seen = new Set<string>();
    const calendars: CalendarEventCalendarRef[] = [];
    for (const { source } of group) {
      if (seen.has(source.id)) continue;
      seen.add(source.id);
      calendars.push({
        id: source.id,
        name: source.name,
        color: HEX_COLOR.test(source.color) ? source.color : DEFAULT_COLOR,
        // SAFETY: member ids are LedgerParty shortcodes.
        memberId: source.memberId as CalendarEventCalendarRef["memberId"],
      });
    }
    const memberIds = [
      ...new Set(
        calendars.flatMap((calendar) =>
          calendar.memberId ? [calendar.memberId] : [],
        ),
      ),
    ].sort();
    items.push({
      kind: "event",
      // Source-qualified and independent of the window: the group's first
      // contribution in source order is the same whichever range reads it.
      id: `${group[0]!.source.id}:${primary.occurrenceId}`,
      title: primary.summary,
      startDate: primary.startDate,
      endDateExclusive: primary.endDateExclusive,
      interaction: "read-only",
      allDay: primary.allDay,
      recurring: group.some(({ occurrence }) => occurrence.recurring),
      startAt: primary.startAt?.toISOString() ?? null,
      endAt: primary.endAt?.toISOString() ?? null,
      timeZone: primary.timeZone,
      location:
        group.find(({ occurrence }) => occurrence.location)?.occurrence
          .location ?? null,
      htmlLink:
        group.find(({ occurrence }) => occurrence.htmlLink)?.occurrence
          .htmlLink ?? null,
      calendars,
      // SAFETY: member ids are LedgerParty shortcodes.
      memberIds: memberIds,
      shared:
        calendars.some((calendar) => calendar.memberId === null) ||
        memberIds.length > 1,
    });
  }
  return items;
}

/**
 * The member filter for an event: a shared event (an unassigned calendar or
 * several members) shows when Shared or any of its members is selected.
 */
export function eventMatchesMembers(
  item: Pick<CalendarEventItem, "memberIds" | "shared">,
  householdMemberIds: readonly string[],
  include?: readonly string[],
  exclude?: readonly string[],
): boolean {
  return (
    matchesCalendarMembers(
      item.memberIds,
      householdMemberIds,
      include,
      exclude,
    ) ||
    (item.shared &&
      matchesCalendarMembers([], householdMemberIds, include, exclude))
  );
}

const calendarSelected = (input: CalendarRangeInput, sourceId: string) =>
  (!input.calendars?.length || input.calendars.includes(sourceId)) &&
  !input.calendarsExclude?.includes(sourceId);

/** The parts of `window` outside the materialized window (all of it when none). */
const outsideHorizon = (
  window: ExpansionWindow,
  horizon: ExpansionWindow | null,
): ExpansionWindow[] => {
  if (!horizon) return [window];
  const parts: ExpansionWindow[] = [];
  if (window.startDate < horizon.startDate)
    parts.push({
      startDate: window.startDate,
      endDateExclusive:
        window.endDateExclusive < horizon.startDate
          ? window.endDateExclusive
          : horizon.startDate,
    });
  if (window.endDateExclusive > horizon.endDateExclusive)
    parts.push({
      startDate:
        window.startDate > horizon.endDateExclusive
          ? window.startDate
          : horizon.endDateExclusive,
      endDateExclusive: window.endDateExclusive,
    });
  return parts;
};

/** Bounded on-demand expansion of one source outside the prewarmed horizon. */
async function expandOnDemand(
  db: Database,
  source: { id: string; timeZone: string | null; generation: number },
  window: ExpansionWindow,
  signal?: AbortSignal,
): Promise<ExpandedOccurrence[]> {
  // Every master starting before the window ends (RDATEs and multi-day
  // slots can outrun an RRULE UNTIL, so masters are never pruned by it),
  // every exception (a moved one must still suppress its slot), and single
  // events near the window.
  const records = await readEventRecords(
    db,
    source.id,
    source.generation,
    or(
      and(
        isNotNull(googleCalendarEvent.recurrence),
        or(
          sql`${googleCalendarEvent.startDate} < ${window.endDateExclusive}`,
          sql`${googleCalendarEvent.startAt} < (${window.endDateExclusive}::date + interval '2 days')`,
        ),
      ),
      isNotNull(googleCalendarEvent.recurringEventId),
      and(
        isNull(googleCalendarEvent.recurrence),
        or(
          and(
            sql`${googleCalendarEvent.startDate} < ${window.endDateExclusive}`,
            sql`${googleCalendarEvent.endDateExclusive} > ${window.startDate}`,
          ),
          and(
            sql`${googleCalendarEvent.startAt} < (${window.endDateExclusive}::date + interval '2 days')`,
            sql`${googleCalendarEvent.endAt} > (${window.startDate}::date - interval '2 days')`,
          ),
        ),
      ),
    ),
  );
  signal?.throwIfAborted();
  return expandCalendarEvents(records, {
    window,
    calendarTimeZone: source.timeZone,
  });
}

const loadHouseholdMembers = async (db: Database) =>
  (
    await getDb(db)
      .select({ shortcode: ledgerParty.shortcode })
      .from(ledgerParty)
      .where(and(notDeleted(ledgerParty), eq(ledgerParty.kind, "member")))
  ).map((row) => row.shortcode);

const loadLinkedOutingOccurrenceIds = async (
  db: Database,
): Promise<ReadonlySet<string>> => {
  const rows = await getDb(db)
    .select({ externalId: entityExternalId.externalId })
    .from(entityExternalId)
    .innerJoin(
      outing,
      and(eq(outing.id, entityExternalId.entityId), notDeleted(outing)),
    )
    .where(
      and(
        notDeleted(entityExternalId),
        eq(entityExternalId.entityKind, "outing"),
        eq(entityExternalId.source, GOOGLE_CALENDAR_SOURCE),
        eq(entityExternalId.kind, "calendar_occurrence_id"),
      ),
    );
  return new Set(rows.map((row) => row.externalId));
};

const isCubbyEchoOccurrence = (iCalUid: string | null): boolean =>
  iCalUid?.toLowerCase().endsWith(`@${UID_DOMAIN}`) === true;

/**
 * The window's Google Calendar items: enabled, available sources after
 * calendar, timed, recurring and member filters, consolidated across calendars.
 */
export async function loadCalendarEventItems(
  db: Database,
  input: CalendarRangeInput,
  signal?: AbortSignal,
): Promise<CalendarEventItem[]> {
  if (!calendarSourceMatches("event", input)) return [];
  // A full sync can publish and delete the previous generation between
  // reading the horizon and expanding the raw events beyond it.
  return withTransactionDatabase(
    db,
    (snapshot) => loadCalendarEventSnapshot(snapshot, input, signal),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function loadCalendarEventSnapshot(
  db: Database,
  input: CalendarRangeInput,
  signal?: AbortSignal,
): Promise<CalendarEventItem[]> {
  const q = getDb(db);
  const sourceRows = await q
    .select({
      id: googleCalendarSource.id,
      accountId: googleCalendarSource.accountId,
      remoteCalendarId: googleCalendarSource.remoteCalendarId,
      kind: googleCalendarSource.kind,
      name: googleCalendarSource.name,
      color: googleCalendarSource.backgroundColor,
      timeZone: googleCalendarSource.timeZone,
      memberId: ledgerParty.shortcode,
      generation: googleCalendarSync.activeGeneration,
      synced: googleCalendarSync.lastSuccessAt,
      materializedStartDate: googleCalendarSync.materializedStartDate,
      materializedEndDateExclusive:
        googleCalendarSync.materializedEndDateExclusive,
    })
    .from(googleCalendarSource)
    .leftJoin(
      googleCalendarSync,
      eq(googleCalendarSync.sourceId, googleCalendarSource.id),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, googleCalendarSource.memberId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        eq(googleCalendarSource.enabled, true),
        eq(googleCalendarSource.isCubbySubscription, false),
        isNotNull(googleCalendarSource.accountId),
        isNull(googleCalendarSource.unavailableAt),
      ),
    );
  signal?.throwIfAborted();
  const sources = sourceRows.filter((source) =>
    calendarSelected(input, source.id),
  );
  if (!sources.length) return [];
  const window: ExpansionWindow = {
    startDate: input.startDate,
    endDateExclusive: input.endDateExclusive,
  };
  const refOf = (source: (typeof sources)[number]): EventSourceRef => ({
    id: source.id,
    accountId: source.accountId,
    remoteCalendarId: source.remoteCalendarId,
    kind: source.kind,
    name: source.name,
    color: source.color,
    memberId: source.memberId,
  });
  const contributions: EventContribution[] = [];
  const synced = sources.flatMap((source) =>
    source.synced !== null && source.generation !== null
      ? [{ ...source, generation: source.generation }]
      : [],
  );
  const bySourceId = new Map(synced.map((source) => [source.id, source]));
  if (synced.length) {
    // Timing and recurrence filter in SQL here: a materialized occurrence is
    // final, so dropping it before consolidation matches dropping it after.
    // On-demand expansion below still filters only what it expanded, never
    // the masters and exceptions it expands from.
    const rows = await q
      .select({
        sourceId: googleCalendarOccurrence.sourceId,
        occurrence: {
          occurrenceId: googleCalendarOccurrence.occurrenceId,
          masterRemoteEventId: googleCalendarOccurrence.masterRemoteEventId,
          remoteEventId: googleCalendarOccurrence.remoteEventId,
          iCalUid: googleCalendarOccurrence.iCalUid,
          originalStartKey: googleCalendarOccurrence.originalStartKey,
          summary: googleCalendarOccurrence.summary,
          location: googleCalendarOccurrence.location,
          htmlLink: googleCalendarOccurrence.htmlLink,
          eventType: googleCalendarOccurrence.eventType,
          allDay: googleCalendarOccurrence.allDay,
          recurring: googleCalendarOccurrence.recurring,
          startDate: googleCalendarOccurrence.startDate,
          endDateExclusive: googleCalendarOccurrence.endDateExclusive,
          startAt: googleCalendarOccurrence.startAt,
          endAt: googleCalendarOccurrence.endAt,
          timeZone: googleCalendarOccurrence.timeZone,
        },
      })
      .from(googleCalendarOccurrence)
      .innerJoin(
        googleCalendarSync,
        and(
          eq(googleCalendarSync.sourceId, googleCalendarOccurrence.sourceId),
          eq(
            googleCalendarSync.activeGeneration,
            googleCalendarOccurrence.generation,
          ),
        ),
      )
      .where(
        and(
          inArray(
            googleCalendarOccurrence.sourceId,
            synced.map((source) => source.id),
          ),
          lt(googleCalendarOccurrence.startDate, window.endDateExclusive),
          gt(googleCalendarOccurrence.endDateExclusive, window.startDate),
          input.includeTimed === false
            ? eq(googleCalendarOccurrence.allDay, true)
            : undefined,
          input.includeRecurring === false
            ? eq(googleCalendarOccurrence.recurring, false)
            : undefined,
        ),
      );
    for (const { sourceId, occurrence } of rows) {
      const source = bySourceId.get(sourceId);
      if (source) contributions.push({ source: refOf(source), occurrence });
    }
    // Only the window this generation's cache recorded as complete counts as
    // materialized; everything else (all of it when unrecorded) expands on
    // demand. Overlapping copies merge by occurrence id. Sources expand side
    // by side; their results join in source order, as one at a time did.
    signal?.throwIfAborted();
    const expanded = await Promise.all(
      synced.flatMap((source) => {
        const horizon =
          source.materializedStartDate && source.materializedEndDateExclusive
            ? {
                startDate: source.materializedStartDate,
                endDateExclusive: source.materializedEndDateExclusive,
              }
            : null;
        return outsideHorizon(window, horizon).map(async (part) => ({
          source,
          occurrences: await expandOnDemand(db, source, part, signal),
        }));
      }),
    );
    for (const { source, occurrences } of expanded)
      for (const occurrence of occurrences)
        contributions.push({ source: refOf(source), occurrence });
  }
  signal?.throwIfAborted();
  const linkedOutingOccurrences = await loadLinkedOutingOccurrenceIds(db);
  signal?.throwIfAborted();
  const filtered = contributions.filter(({ source, occurrence }) => {
    if (isCubbyEchoOccurrence(occurrence.iCalUid)) return false;
    if (
      linkedOutingOccurrences.has(occurrence.occurrenceId) ||
      linkedOutingOccurrences.has(`${source.id}:${occurrence.occurrenceId}`)
    ) {
      return false;
    }
    return (
      (input.includeTimed !== false || occurrence.allDay) &&
      (input.includeRecurring !== false || !occurrence.recurring)
    );
  });
  const items = consolidateCalendarEvents(filtered);
  if (!input.members?.length && !input.membersExclude?.length) return items;
  const household = await loadHouseholdMembers(db);
  return items.filter((item) =>
    eventMatchesMembers(item, household, input.members, input.membersExclude),
  );
}
