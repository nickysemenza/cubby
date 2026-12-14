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
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";

import { companyHolidayOccurrences } from "./company-holidays";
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
  company_holidays: 3,
};

const compareSources = (a: EventSourceRef, b: EventSourceRef) =>
  KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
  a.name.localeCompare(b.name) ||
  a.id.localeCompare(b.id);

const normalizeTitle = (title: string) =>
  title.toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();

/** A birthday title without its "birthday" wording, for cross-calendar matching. */
const birthdayName = (title: string) =>
  normalizeTitle(title)
    .replace(/['’]s\b/g, "")
    .replace(/\b(birthday|bday|b-day)\b/g, "")
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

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

const BIRTHDAY_WORDING = /\b(birthday|bday|b-day)\b/i;

/**
 * Affirmative evidence that a non-Birthdays occurrence is a birthday: Google
 * typed it one, or it is an all-day event worded as one. A timed appointment
 * that merely shares a contact's name never qualifies.
 */
const looksLikeBirthday = (occurrence: ExpandedOccurrence) =>
  occurrence.eventType === "birthday" ||
  (occurrence.allDay && BIRTHDAY_WORDING.test(occurrence.summary));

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
 * 3. a birthday the Birthdays calendar already shows hides its copies on
 *    other calendars, when the copy is affirmatively a birthday;
 * 4. the item lists every contributing calendar, their members, and whether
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
    // an unrelated all-day event sharing a person's name never merges without
    // affirmative birthday evidence; birthday dedupe below handles real copies.
    if (isBirthdaySource(sorted[root]!)) continue;
    const key = exactTimeKey(sorted[root]!.occurrence);
    byTime.set(key, [...(byTime.get(key) ?? []), root]);
  }
  for (const roots of byTime.values()) {
    for (const other of roots.slice(1)) {
      const a = sets.find(roots[0]!);
      const b = sets.find(other);
      const left = calendarsByRoot.get(a)!;
      const right = calendarsByRoot.get(b)!;
      if ([...right].some((key) => left.has(key))) continue;
      sets.union(a, b);
      calendarsByRoot.set(sets.find(a), new Set([...left, ...right]));
    }
  }
  const grouped = new Map<number, EventContribution[]>();
  sorted.forEach((contribution, index) => {
    const root = sets.find(index);
    grouped.set(root, [...(grouped.get(root) ?? []), contribution]);
  });
  const groups = [...grouped.values()];
  const birthdays = new Set(
    groups.flatMap((group) =>
      group.some(isBirthdaySource)
        ? group.map(
            ({ occurrence }) =>
              `${birthdayName(occurrence.summary)}\u0000${occurrence.startDate}`,
          )
        : [],
    ),
  );
  const items: CalendarEventItem[] = [];
  for (const group of groups) {
    if (
      !group.some(isBirthdaySource) &&
      group.some(
        ({ occurrence }) =>
          looksLikeBirthday(occurrence) &&
          birthdays.has(
            `${birthdayName(occurrence.summary)}\u0000${occurrence.startDate}`,
          ),
      )
    )
      continue;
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
      memberIds: memberIds as CalendarEventItem["memberIds"],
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

/**
 * The window's Google Calendar items: enabled, available sources (plus the
 * virtual Company Holidays) after calendar, timed, recurring and member
 * filters, consolidated across calendars.
 */
export async function loadCalendarEventItems(
  db: Database,
  input: CalendarRangeInput,
): Promise<CalendarEventItem[]> {
  if (!calendarSourceMatches("event", input)) return [];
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
        isNull(googleCalendarSource.unavailableAt),
      ),
    );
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
    source.kind !== "company_holidays" &&
    source.synced !== null &&
    source.generation !== null
      ? [{ ...source, generation: source.generation }]
      : [],
  );
  const bySourceId = new Map(synced.map((source) => [source.id, source]));
  if (synced.length) {
    const rows = await q
      .select({
        sourceId: googleCalendarOccurrence.sourceId,
        occurrence: googleCalendarOccurrence,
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
        ),
      );
    for (const { sourceId, occurrence } of rows) {
      const source = bySourceId.get(sourceId);
      if (source) contributions.push({ source: refOf(source), occurrence });
    }
    for (const source of synced) {
      // Only the window this generation's cache recorded as complete counts as
      // materialized; everything else (all of it when unrecorded) expands on
      // demand. Overlapping copies merge by occurrence id.
      const horizon =
        source.materializedStartDate && source.materializedEndDateExclusive
          ? {
              startDate: source.materializedStartDate,
              endDateExclusive: source.materializedEndDateExclusive,
            }
          : null;
      for (const part of outsideHorizon(window, horizon)) {
        for (const occurrence of await expandOnDemand(db, source, part))
          contributions.push({ source: refOf(source), occurrence });
      }
    }
  }
  for (const source of sources) {
    if (source.kind !== "company_holidays") continue;
    for (const occurrence of companyHolidayOccurrences(window))
      contributions.push({ source: refOf(source), occurrence });
  }
  const filtered = contributions.filter(
    ({ occurrence }) =>
      (input.includeTimed !== false || occurrence.allDay) &&
      (input.includeRecurring !== false || !occurrence.recurring),
  );
  const items = consolidateCalendarEvents(filtered);
  if (!input.members?.length && !input.membersExclude?.length) return items;
  const household = await loadHouseholdMembers(db);
  return items.filter((item) =>
    eventMatchesMembers(item, household, input.members, input.membersExclude),
  );
}
