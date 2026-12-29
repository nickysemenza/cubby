import { TZDate } from "@date-fns/tz";
import ICAL from "ical.js";

import { HOUSEHOLD_TIMEZONE, shiftPlainDate } from "~/lib/household-date";

import { UID_DOMAIN } from "./contracts";

/**
 * Google Calendar recurrence expansion. `ical.js` ships no IANA time zone
 * data, so it only ever expands floating wall-clock times (timed events) or
 * plain dates (all-day events); `@date-fns/tz` maps wall-clock to instants.
 *
 * - All-day events never touch a time zone: plain dates in, plain dates out.
 * - Timed events expand in the event's own zone (`startTimeZone`, else the
 *   calendar's, else the household's). A UTC `UNTIL` bounds slot instants
 *   exactly, including within a repeated hour.
 *   `EXDATE` and `RDATE` values with an explicit instant (`Z`, or another
 *   zone's `TZID`) stay exact instants: an `EXDATE` matches the slot that
 *   starts at that instant and an `RDATE` starts at it, even inside a
 *   fall-back hour. Each rule slot's wall-clock start becomes a UTC instant.
 * - Every occurrence keeps the master's exact duration (RFC 5545), so a slot
 *   in a spring-forward gap still lasts as long as the master.
 * - Layout days are household-local: an event ending at exactly 00:00 does not
 *   claim the next day, and a zero-length event occupies its one day.
 */

/** The columns of a stored `GoogleCalendarEvent` that expansion reads. */
export type CalendarEventRecord = {
  remoteEventId: string;
  iCalUid: string | null;
  status: string;
  eventType: string;
  selfResponseStatus: string | null;
  summary: string | null;
  location: string | null;
  htmlLink: string | null;
  allDay: boolean | null;
  startDate: string | null;
  endDateExclusive: string | null;
  startAt: Date | null;
  endAt: Date | null;
  startTimeZone: string | null;
  endTimeZone: string | null;
  recurrence: string[] | null;
  recurringEventId: string | null;
  originalStartDate: string | null;
  originalStartAt: Date | null;
};

/** One occurrence, as `GoogleCalendarOccurrence` stores it (less source/generation). */
export type ExpandedOccurrence = {
  occurrenceId: string;
  masterRemoteEventId: string;
  remoteEventId: string;
  iCalUid: string | null;
  originalStartKey: string;
  summary: string;
  location: string | null;
  htmlLink: string | null;
  eventType: string;
  allDay: boolean;
  recurring: boolean;
  startDate: string;
  endDateExclusive: string;
  startAt: Date | null;
  endAt: Date | null;
  timeZone: string | null;
};

export type ExpansionWindow = {
  /** Household-local plain date, inclusive. */
  startDate: string;
  /** Household-local plain date, exclusive. */
  endDateExclusive: string;
};

export type ExpansionOptions = {
  window: ExpansionWindow;
  /** The calendar's own zone, the fallback for events with none. */
  calendarTimeZone?: string | null;
  householdTimeZone?: string;
};

/** Occurrences per series expansion; a guard against pathological rules. */
const MAX_ITERATIONS = 50_000;
const MS_PER_DAY = 86_400_000;
const UNTITLED = "(No title)";

// --- Skip rules ---------------------------------------------------------------

/** Cubby's own feed events, subscribed back into Google: never re-import them. */
const isCubbyEchoEvent = (event: { iCalUid: string | null }) =>
  event.iCalUid?.toLowerCase().endsWith(`@${UID_DOMAIN}`) === true;

/** Whether an event (or one exception) contributes nothing to the calendar. */
const isHiddenCalendarEvent = (event: CalendarEventRecord) =>
  event.status === "cancelled" ||
  event.selfResponseStatus === "declined" ||
  event.eventType === "workingLocation" ||
  isCubbyEchoEvent(event);

// --- Wall-clock helpers -------------------------------------------------------

type Wall = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

const wallKey = (w: Wall) =>
  `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
const wallDate = (w: Wall) => `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;

/** Wall-clock as if it were UTC, for zone-free arithmetic. */
const wallMs = (w: Wall) =>
  Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
const wallFromMs = (ms: number): Wall => {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
};

const validZones = new Map<string, boolean>();
const isValidZone = (zone: string) => {
  let valid = validZones.get(zone);
  if (valid === undefined) {
    try {
      // oxlint-disable-next-line cubby/no-inline-display-format -- validates an IANA zone name
      const format = new Intl.DateTimeFormat("en-US", { timeZone: zone });
      valid = format.resolvedOptions().timeZone.length > 0;
    } catch {
      // SILENT: an unknown zone falls through to the next candidate.
      valid = false;
    }
    validZones.set(zone, valid);
  }
  return valid;
};

/** The first valid IANA zone of the candidates, else the household zone. */
export const resolveTimeZone = (
  ...candidates: (string | null | undefined)[]
): string =>
  candidates.find((zone): zone is string => !!zone && isValidZone(zone)) ??
  HOUSEHOLD_TIMEZONE;

const instantToWall = (ms: number, zone: string): Wall => {
  const d = new TZDate(ms, zone);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
  };
};

/** The instant of a wall-clock time; a skipped spring-forward time moves later. */
const wallToInstant = (w: Wall, zone: string): number =>
  new TZDate(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second,
    zone,
  ).getTime();

/** Google's instance-id suffix: `YYYYMMDDTHHMMSSZ`. */
const utcKey = (ms: number) => {
  const w = wallFromMs(ms);
  return `${pad(w.year, 4)}${pad(w.month)}${pad(w.day)}T${pad(w.hour)}${pad(w.minute)}${pad(w.second)}Z`;
};
const dateKey = (date: string) => date.replaceAll("-", "");

/**
 * Household-local layout days of a timed span: the start's day through the
 * last day it covers; an end at exactly 00:00 ends the day before.
 */
export function householdDaysOfInstants(
  startAt: Date,
  endAt: Date,
  householdTimeZone: string = HOUSEHOLD_TIMEZONE,
): { startDate: string; endDateExclusive: string } {
  const start = instantToWall(startAt.getTime(), householdTimeZone);
  const startDate = wallDate(start);
  if (endAt.getTime() <= startAt.getTime())
    return { startDate, endDateExclusive: shiftPlainDate(startDate, 1) };
  const lastDay = wallDate(
    instantToWall(endAt.getTime() - 1, householdTimeZone),
  );
  return {
    startDate,
    endDateExclusive: shiftPlainDate(
      lastDay < startDate ? startDate : lastDay,
      1,
    ),
  };
}

// --- Recurrence lines ---------------------------------------------------------

type ParsedValue =
  | { kind: "date"; date: string }
  | { kind: "utc"; ms: number }
  | { kind: "local"; wall: Wall; zone: string | null };

const parseIcalValue = (
  raw: string,
  tzid: string | null,
): ParsedValue | null => {
  const value = raw.trim().split("/")[0] ?? "";
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date) return { kind: "date", date: `${date[1]}-${date[2]}-${date[3]}` };
  const time = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!time) return null;
  const wall: Wall = {
    year: Number(time[1]),
    month: Number(time[2]),
    day: Number(time[3]),
    hour: Number(time[4]),
    minute: Number(time[5]),
    second: Number(time[6]),
  };
  if (time[7] === "Z") return { kind: "utc", ms: wallMs(wall) };
  return { kind: "local", wall, zone: tzid };
};

type RecurrenceLines = {
  rrules: string[];
  rdates: ParsedValue[];
  exdates: ParsedValue[];
};

const parseRecurrenceLines = (lines: readonly string[]): RecurrenceLines => {
  const out: RecurrenceLines = { rrules: [], rdates: [], exdates: [] };
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [name = "", ...params] = line.slice(0, colon).split(";");
    const value = line.slice(colon + 1);
    const tzid =
      params
        .find((param) => param.toUpperCase().startsWith("TZID="))
        ?.slice(5) ?? null;
    switch (name.toUpperCase()) {
      case "RRULE":
        out.rrules.push(value);
        break;
      case "RDATE":
      case "EXDATE": {
        const parsed = value
          .split(",")
          .map((part) => parseIcalValue(part, tzid))
          .filter((part): part is ParsedValue => part !== null);
        (name.toUpperCase() === "RDATE" ? out.rdates : out.exdates).push(
          ...parsed,
        );
        break;
      }
    }
  }
  return out;
};

/** A parsed value as a wall-clock in `zone` (timed series). */
const valueToWall = (value: ParsedValue, zone: string): Wall | string => {
  switch (value.kind) {
    case "date":
      return value.date;
    case "utc":
      return instantToWall(value.ms, zone);
    case "local":
      if (!value.zone || value.zone === zone || !isValidZone(value.zone))
        return value.wall;
      return instantToWall(wallToInstant(value.wall, value.zone), zone);
  }
};

/** A parsed value as a plain date (all-day series). */
const valueToDate = (value: ParsedValue, zone: string): string => {
  switch (value.kind) {
    case "date":
      return value.date;
    case "utc":
      return wallDate(instantToWall(value.ms, zone));
    case "local":
      return wallDate(value.wall);
  }
};

/**
 * One RRULE with `UNTIL` stripped (callers bound by `until` in the series'
 * own comparison domain) and a Feb 29 yearly rule pinned to Feb 29, which
 * `ical.js` would otherwise roll into March 1 in common years.
 */
const prepareRule = (
  rule: string,
  start: { month: number; day: number },
): {
  recur: ReturnType<typeof ICAL.Recur.fromString>;
  until: ParsedValue | null;
} => {
  let until: ParsedValue | null = null;
  const parts = rule
    .split(";")
    .filter(Boolean)
    .filter((part) => {
      const [key = "", value = ""] = part.split("=");
      if (key.toUpperCase() !== "UNTIL") return true;
      const raw = value.trim();
      const parsed = parseIcalValue(raw, null);
      // UNTIL cannot be a period, a normalized invalid calendar date or a
      // second limit on the same rule.
      const iso =
        parsed?.kind === "utc"
          ? new Date(parsed.ms).toISOString().slice(0, 19)
          : parsed?.kind === "local"
            ? wallKey(parsed.wall)
            : parsed?.date;
      const normalized =
        iso && new Date(`${iso}${iso.includes("T") ? "Z" : "T00:00:00Z"}`);
      if (
        until ||
        !iso ||
        !normalized ||
        !Number.isFinite(normalized.getTime()) ||
        normalized.toISOString().slice(0, iso.length) !== iso ||
        iso.replaceAll("-", "").replaceAll(":", "") !== raw.replace(/Z$/, "")
      ) {
        throw new Error("Invalid Google Calendar recurrence UNTIL");
      }
      until = parsed;
      return false;
    });
  const keys = new Set(parts.map((part) => part.split("=")[0]?.toUpperCase()));
  if (
    keys.has("FREQ") &&
    parts.some((part) => part.toUpperCase() === "FREQ=YEARLY") &&
    start.month === 2 &&
    start.day === 29 &&
    !["BYMONTH", "BYMONTHDAY", "BYDAY", "BYYEARDAY", "BYWEEKNO"].some((key) =>
      keys.has(key),
    )
  )
    parts.push("BYMONTH=2", "BYMONTHDAY=29");
  return { recur: ICAL.Recur.fromString(parts.join(";")), until };
};

// --- Expansion ----------------------------------------------------------------

const overlaps = (
  occurrence: { startDate: string; endDateExclusive: string },
  window: ExpansionWindow,
) =>
  occurrence.startDate < window.endDateExclusive &&
  occurrence.endDateExclusive > window.startDate;

/** A conservative date cutoff in the same comparison domain as UNTIL. */
const ruleExpiryCutoff = (windowStart: string, lookbackDays: number) => {
  const cutoff = new Date(
    Date.parse(`${windowStart}T00:00:00Z`) - lookbackDays * MS_PER_DAY,
  );
  const year = cutoff.getUTCFullYear();
  return year >= 100 && year <= 9999 ? cutoff.toISOString().slice(0, 10) : null;
};

// Keep the iterator's validation and limit the shortcut to simple steps.
// Rules with BY parts can also report malformed combinations during next().
const canSkipExpiredRule = (recur: ICAL.Recur) =>
  (recur.freq === "DAILY" || recur.freq === "WEEKLY") &&
  recur.interval === 1 &&
  Object.keys(recur.parts).length === 0;

/** The exception index key: `(recurringEventId, originalStartKey)`. */
const exceptionKey = (masterId: string, originalStartKey: string) =>
  `${masterId}\u0000${originalStartKey}`;

/** The original-slot key of an exception, as its master's expansion keys it. */
const originalStartKeyOf = (event: {
  originalStartDate: string | null;
  originalStartAt: Date | null;
}): string | null =>
  event.originalStartDate
    ? dateKey(event.originalStartDate)
    : event.originalStartAt
      ? utcKey(event.originalStartAt.getTime())
      : null;

/** Deterministic occurrence identity: survives title, colour and time edits. */
const occurrenceIdFor = (
  masterRemoteEventId: string,
  originalStartKey: string | null,
) =>
  originalStartKey === null
    ? masterRemoteEventId
    : `${masterRemoteEventId}_${originalStartKey}`;

const isMaster = (event: CalendarEventRecord) =>
  !event.recurringEventId && (event.recurrence?.length ?? 0) > 0;

type Placement = {
  allDay: boolean;
  startDate: string;
  endDateExclusive: string;
  startAt: Date | null;
  endAt: Date | null;
  timeZone: string | null;
};

/** One non-recurring event's (or exception's) own placement. */
const placeSingle = (
  event: CalendarEventRecord,
  options: ExpansionOptions,
): Placement | null => {
  const household = options.householdTimeZone ?? HOUSEHOLD_TIMEZONE;
  if (event.allDay || (event.startDate && !event.startAt)) {
    if (!event.startDate) return null;
    const end =
      event.endDateExclusive && event.endDateExclusive > event.startDate
        ? event.endDateExclusive
        : shiftPlainDate(event.startDate, 1);
    return {
      allDay: true,
      startDate: event.startDate,
      endDateExclusive: end,
      startAt: null,
      endAt: null,
      timeZone: null,
    };
  }
  if (!event.startAt) return null;
  const endAt =
    event.endAt && event.endAt.getTime() >= event.startAt.getTime()
      ? event.endAt
      : event.startAt;
  return {
    allDay: false,
    ...householdDaysOfInstants(event.startAt, endAt, household),
    startAt: event.startAt,
    endAt,
    timeZone: resolveTimeZone(event.startTimeZone, options.calendarTimeZone),
  };
};

const toOccurrence = (
  event: CalendarEventRecord,
  placement: Placement,
  identity: {
    masterRemoteEventId: string;
    originalStartKey: string | null;
    recurring: boolean;
  },
): ExpandedOccurrence => ({
  occurrenceId: occurrenceIdFor(
    identity.masterRemoteEventId,
    identity.originalStartKey,
  ),
  masterRemoteEventId: identity.masterRemoteEventId,
  remoteEventId: event.remoteEventId,
  iCalUid: event.iCalUid,
  originalStartKey: identity.originalStartKey ?? "single",
  summary: event.summary?.trim() || UNTITLED,
  location: event.location,
  htmlLink: event.htmlLink,
  eventType: event.eventType,
  recurring: identity.recurring,
  ...placement,
});

/** Every slot start of an all-day master, as plain dates, up to `stopBefore`. */
function* allDaySlots(
  startDate: string,
  lines: RecurrenceLines,
  zone: string,
  stopBefore: string,
  expiresBefore: string | null,
): Generator<string> {
  const month = Number(startDate.slice(5, 7));
  const day = Number(startDate.slice(8, 10));
  const excluded = new Set(lines.exdates.map((v) => valueToDate(v, zone)));
  const seen = new Set<string>();
  const emit = function* (date: string) {
    if (date < startDate || excluded.has(date) || seen.has(date)) return;
    seen.add(date);
    yield date;
  };
  const extra = lines.rdates
    .map((v) => valueToDate(v, zone))
    .filter((date) => date < stopBefore);
  const rules = lines.rrules.length ? lines.rrules : [];
  if (!rules.length) yield* emit(startDate);
  for (const rule of rules) {
    const { recur, until } = prepareRule(rule, { month, day });
    const untilDate = until ? valueToDate(until, zone) : null;
    const iterator = recur.iterator(ICAL.Time.fromDateString(startDate));
    if (
      expiresBefore &&
      untilDate &&
      untilDate < expiresBefore &&
      startDate >= "0100-01-01" &&
      canSkipExpiredRule(recur)
    )
      continue;
    for (let i = 0; ; i += 1) {
      const next = iterator.next();
      if (!next) break;
      const date = `${pad(next.year, 4)}-${pad(next.month)}-${pad(next.day)}`;
      if (date >= stopBefore || (untilDate !== null && date > untilDate)) break;
      if (i >= MAX_ITERATIONS)
        throw new Error(
          "Google Calendar recurrence expansion exceeded its occurrence limit",
        );
      yield* emit(date);
    }
  }
  for (const date of extra) yield* emit(date);
}

/** One timed slot: its wall-clock in the series zone and its exact instant. */
type TimedSlot = { wall: Wall; ms: number };

/**
 * The exact instant of an `EXDATE`/`RDATE` value that names one (UTC, or a
 * valid zone other than the series'); null for series-zone wall-clock values.
 */
const exactInstant = (value: ParsedValue, zone: string): number | null => {
  if (value.kind === "utc") return value.ms;
  if (
    value.kind === "local" &&
    value.zone &&
    value.zone !== zone &&
    isValidZone(value.zone)
  )
    return wallToInstant(value.wall, value.zone);
  return null;
};

/** Every slot of a timed master, up to `stopAfterKey` (series wall-clock). */
function* timedSlots(
  startWall: Wall,
  startMs: number,
  lines: RecurrenceLines,
  zone: string,
  stopAfterKey: string,
  expiresBeforeKey: string | null,
): Generator<TimedSlot> {
  const startKey = wallKey(startWall);
  const excludedInstants = new Set<number>();
  const excludedTimes = new Set<string>();
  const excludedDates = new Set<string>();
  for (const value of lines.exdates) {
    const instant = exactInstant(value, zone);
    if (instant !== null) {
      excludedInstants.add(instant);
      continue;
    }
    const wall = valueToWall(value, zone);
    if (typeof wall === "string") excludedDates.add(wall);
    else excludedTimes.add(wallKey(wall));
  }
  const seen = new Set<number>();
  const emit = function* (slot: TimedSlot) {
    const key = wallKey(slot.wall);
    if (
      slot.ms < startMs ||
      seen.has(slot.ms) ||
      excludedInstants.has(slot.ms) ||
      excludedTimes.has(key) ||
      excludedDates.has(wallDate(slot.wall))
    )
      return;
    seen.add(slot.ms);
    yield slot;
  };
  const atWall = (wall: Wall): TimedSlot => ({
    wall,
    // Preserve the master's exact start instant across ambiguous fall-back
    // wall-clock hours so explicit UTC EXDATEs match the true first slot.
    ms: wallKey(wall) === startKey ? startMs : wallToInstant(wall, zone),
  });
  if (!lines.rrules.length) yield* emit({ wall: startWall, ms: startMs });
  for (const rule of lines.rrules) {
    const { recur, until } = prepareRule(rule, startWall);
    const untilMs = until?.kind === "utc" ? until.ms : null;
    // Wall times are monotone, but mapped instants can go backwards at a
    // forward clock change. Only stop when no later wall time can qualify.
    const instantStopKey =
      untilMs === null ? null : wallKey(wallFromMs(untilMs + 2 * MS_PER_DAY));
    const untilKey = (() => {
      if (!until || until.kind === "utc") return null;
      const wall = valueToWall(until, zone);
      return typeof wall === "string" ? `${wall}T23:59:59` : wallKey(wall);
    })();
    const iterator = recur.iterator(
      ICAL.Time.fromData({ ...startWall, isDate: false }),
    );
    if (
      expiresBeforeKey &&
      (untilKey ?? instantStopKey) !== null &&
      (untilKey ?? instantStopKey)! < expiresBeforeKey &&
      startWall.year >= 100 &&
      canSkipExpiredRule(recur)
    )
      continue;
    for (let i = 0; ; i += 1) {
      const next = iterator.next();
      if (!next) break;
      const wall: Wall = {
        year: next.year,
        month: next.month,
        day: next.day,
        hour: next.hour,
        minute: next.minute,
        second: next.second,
      };
      const key = wallKey(wall);
      if (
        key > stopAfterKey ||
        (untilKey !== null && key > untilKey) ||
        (instantStopKey !== null && key > instantStopKey)
      )
        break;
      const slot = atWall(wall);
      if (i >= MAX_ITERATIONS)
        throw new Error(
          "Google Calendar recurrence expansion exceeded its occurrence limit",
        );
      if (untilMs === null || slot.ms <= untilMs) yield* emit(slot);
    }
  }
  for (const value of lines.rdates) {
    const instant = exactInstant(value, zone);
    if (instant !== null) {
      const wall = instantToWall(instant, zone);
      if (wallKey(wall) <= stopAfterKey) yield* emit({ wall, ms: instant });
      continue;
    }
    const wall = valueToWall(value, zone);
    // A date-only RDATE on a timed series keeps the series' start time.
    const resolved =
      typeof wall === "string"
        ? {
            ...startWall,
            year: Number(wall.slice(0, 4)),
            month: Number(wall.slice(5, 7)),
            day: Number(wall.slice(8, 10)),
          }
        : wall;
    if (wallKey(resolved) <= stopAfterKey) yield* emit(atWall(resolved));
  }
}

/** The master's occurrences in the window, minus slots an exception owns. */
function expandMaster(
  master: CalendarEventRecord,
  exceptions: ReadonlySet<string>,
  options: ExpansionOptions,
): ExpandedOccurrence[] {
  const window = options.window;
  const household = options.householdTimeZone ?? HOUSEHOLD_TIMEZONE;
  const lines = parseRecurrenceLines(master.recurrence ?? []);
  const out: ExpandedOccurrence[] = [];
  const identity = (key: string) => ({
    masterRemoteEventId: master.remoteEventId,
    originalStartKey: key,
    recurring: true,
  });
  const allDay = master.allDay || (!!master.startDate && !master.startAt);
  if (allDay) {
    if (!master.startDate) return out;
    const zone = resolveTimeZone(options.calendarTimeZone);
    const span = Math.max(
      1,
      master.endDateExclusive
        ? Math.round(
            (Date.parse(`${master.endDateExclusive}T00:00:00Z`) -
              Date.parse(`${master.startDate}T00:00:00Z`)) /
              MS_PER_DAY,
          )
        : 1,
    );
    for (const date of allDaySlots(
      master.startDate,
      lines,
      zone,
      window.endDateExclusive,
      ruleExpiryCutoff(window.startDate, span),
    )) {
      const key = dateKey(date);
      if (exceptions.has(exceptionKey(master.remoteEventId, key))) continue;
      const placement: Placement = {
        allDay: true,
        startDate: date,
        endDateExclusive: shiftPlainDate(date, span),
        startAt: null,
        endAt: null,
        timeZone: null,
      };
      if (overlaps(placement, window))
        out.push(toOccurrence(master, placement, identity(key)));
    }
    return out;
  }
  if (!master.startAt) return out;
  const zone = resolveTimeZone(master.startTimeZone, options.calendarTimeZone);
  const startWall = instantToWall(master.startAt.getTime(), zone);
  // The master's exact duration applies to every slot (RFC 5545 §3.8.5.3):
  // 09:00–10:00 stays an hour across DST, and so does a slot that a
  // spring-forward gap moves later.
  const durationMs = Math.max(
    0,
    (master.endAt ?? master.startAt).getTime() - master.startAt.getTime(),
  );
  // Household days trail zone offsets by at most a day; stop two days past.
  const stopAfterKey = `${shiftPlainDate(window.endDateExclusive, 2)}T00:00:00`;
  // Round the duration up to whole days. Allow five more days for the series
  // and household offsets, skipped wall times (including date-line changes),
  // and host-zone normalization while constructing TZDate.
  const expiryDate = isValidZone(household)
    ? ruleExpiryCutoff(window.startDate, Math.ceil(durationMs / MS_PER_DAY) + 5)
    : null;
  for (const { ms: startMs } of timedSlots(
    startWall,
    master.startAt.getTime(),
    lines,
    zone,
    stopAfterKey,
    expiryDate && `${expiryDate}T00:00:00`,
  )) {
    const endMs = startMs + durationMs;
    const key = utcKey(startMs);
    if (exceptions.has(exceptionKey(master.remoteEventId, key))) continue;
    const startAt = new Date(startMs);
    const endAt = new Date(endMs);
    const placement: Placement = {
      allDay: false,
      ...householdDaysOfInstants(startAt, endAt, household),
      startAt,
      endAt,
      timeZone: zone,
    };
    if (overlaps(placement, window))
      out.push(toOccurrence(master, placement, identity(key)));
  }
  return out;
}

/**
 * Expand one calendar's stored events into occurrences overlapping the
 * window. Pass every master and exception of the calendar (not only those in
 * the window): an exception moved out of the window must still suppress its
 * master's original slot inside it.
 */
export function expandCalendarEvents(
  events: readonly CalendarEventRecord[],
  options: ExpansionOptions,
): ExpandedOccurrence[] {
  const exceptionSlots = new Set<string>();
  const masters: CalendarEventRecord[] = [];
  const exceptions: CalendarEventRecord[] = [];
  const singles: CalendarEventRecord[] = [];
  for (const event of events) {
    if (event.recurringEventId) {
      const key = originalStartKeyOf(event);
      if (key) exceptionSlots.add(exceptionKey(event.recurringEventId, key));
      exceptions.push(event);
    } else if (isMaster(event)) masters.push(event);
    else singles.push(event);
  }
  const out: ExpandedOccurrence[] = [];
  for (const master of masters) {
    if (isHiddenCalendarEvent(master)) continue;
    out.push(...expandMaster(master, exceptionSlots, options));
  }
  for (const exception of exceptions) {
    // A cancelled or declined exception suppresses its slot and shows nothing.
    if (isHiddenCalendarEvent(exception)) continue;
    const placement = placeSingle(exception, options);
    if (!placement || !overlaps(placement, options.window)) continue;
    out.push(
      toOccurrence(exception, placement, {
        masterRemoteEventId: exception.recurringEventId!,
        originalStartKey: originalStartKeyOf(exception),
        recurring: true,
      }),
    );
  }
  for (const single of singles) {
    if (isHiddenCalendarEvent(single)) continue;
    const placement = placeSingle(single, options);
    if (!placement || !overlaps(placement, options.window)) continue;
    out.push(
      toOccurrence(single, placement, {
        masterRemoteEventId: single.remoteEventId,
        originalStartKey: null,
        recurring: false,
      }),
    );
  }
  return out.sort(
    (a, b) =>
      a.startDate.localeCompare(b.startDate) ||
      (a.startAt?.getTime() ?? 0) - (b.startAt?.getTime() ?? 0) ||
      a.occurrenceId.localeCompare(b.occurrenceId),
  );
}

/**
 * The prewarmed occurrence horizon for a sync at `now`: whole household years
 * `[currentYear - 2, currentYear + 2]`.
 */
export function materializedHorizon(now: Date = new Date()): ExpansionWindow {
  const year = Number(
    wallDate(instantToWall(now.getTime(), HOUSEHOLD_TIMEZONE)).slice(0, 4),
  );
  return {
    startDate: `${year - 2}-01-01`,
    endDateExclusive: `${year + 3}-01-01`,
  };
}
