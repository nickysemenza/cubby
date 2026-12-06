import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_START,
  QUIET_HOURS_END,
} from "@cubby/shared/client-constants";
import { TZDate } from "@date-fns/tz";
import { addMonths } from "date-fns";

export { HOUSEHOLD_TIMEZONE };

/** Known calendar days sort newest first; an unknown day has no dated position. */
export function comparePlainDatesDescending(
  left: string | null,
  right: string | null,
): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return right.localeCompare(left);
}

/*
 * The one home for calendar days. Two kinds of value meet here:
 *
 * - A plain date is a timezone-free "YYYY-MM-DD" (a due date, an expense
 *   date). Shift and compare it with `shiftPlainDate` and
 *   `plainDateDaysBetween`; never convert it through an instant.
 * - An instant is a `Date` (createdAt, a mail's receivedAt). The day it
 *   happened on is `householdLocalDate(instant)`; the instant a household
 *   day starts is `householdDateTime(day)`.
 *
 * Workers run in UTC, so `toISOString().slice(0, 10)` and server-side local
 * getters both yield UTC days — wrong from about 5pm Pacific. The
 * `cubby/no-ad-hoc-calendar-day` lint rule flags the ISO-slice shape. Timestamp
 * columns are `timestamp without time zone` holding UTC wall time, so SQL
 * `::date` and `date_trunc('day', …)` on them are UTC days too.
 */

/**
 * The instant at which `minutes` past midnight on `plainDate` occurs in the
 * household's timezone — e.g. `householdDateTime("2026-08-15", 19 * 60)` is
 * 7pm PDT that day.
 *
 * Goes through `TZDate` rather than `Date.UTC` plus a fixed offset: the offset
 * is -7 for half the year and -8 for the other half, and the two switch inside
 * the range the calendar feed publishes. A hardcoded offset is wrong for months
 * at a time.
 */
export function householdDateTime(plainDate: string, minutes = 0): Date {
  const [year, month, day] = plainDate.split("-").map(Number);
  if (year == null || month == null || day == null) {
    throw new Error(`Not a plain date: "${plainDate}"`);
  }
  const zoned = new TZDate(
    year,
    month - 1,
    day,
    Math.floor(minutes / 60),
    minutes % 60,
    HOUSEHOLD_TIMEZONE,
  );
  // Re-wrapped as a plain Date on purpose: a TZDate serializes to its own
  // offset form ("…T19:00:00.000-07:00"), and callers that want UTC — the ICS
  // feed's `Z` timestamps — would silently get the local rendering instead.
  // Same instant either way.
  return new Date(zoned.getTime());
}

let householdDayFormat: Intl.DateTimeFormat | undefined;

/**
 * Household-local calendar date, e.g. "2026-07-22". Never derive this via
 * `date.toISOString().slice(0, 10)` (a UTC day — misreads a same-day
 * deadline as overdue after ~5pm PT) or bare `new Date()` field access on a
 * server that doesn't run in the household's timezone (Cloudflare Workers
 * run in UTC). The `en-CA` locale is the standard trick for getting
 * `Intl.DateTimeFormat` to emit ISO (`yyyy-MM-dd`) order directly.
 */
export function householdLocalDate(date: Date = new Date()): string {
  // Constructing an `Intl.DateTimeFormat` costs ~100x a `format` call, and
  // every rendered `DateDisplay` reads today. Built on first use so Worker
  // startup does not pay for it.
  householdDayFormat ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: HOUSEHOLD_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return householdDayFormat.format(date);
}

/** Shift calendar months, clamping month ends in the household's timezone. */
export function shiftPlainDateMonths(value: string, months: number): string {
  const day = new TZDate(
    householdDateTime(value).getTime(),
    HOUSEHOLD_TIMEZONE,
  );
  return householdLocalDate(addMonths(day, months));
}

/** Household-local calendar date `days` ago, for activity-cutoff checks. */
export function householdDaysAgo(
  days: number,
  from: Date = new Date(),
): string {
  return shiftPlainDate(householdLocalDate(from), -days);
}

/** Household-local calendar date `days` from now, for "due within" checks. */
export function householdDaysFromNow(
  days: number,
  from: Date = new Date(),
): string {
  return shiftPlainDate(householdLocalDate(from), days);
}

/**
 * Add whole calendar days to a plain date. Shift the household's calendar
 * date, never an instant by 24-hour multiples: spring-forward days are 23
 * hours and fall-back days 25, so elapsed-time arithmetic can skip or repeat a
 * local date near midnight. `Date.UTC` here is only a day-number function on
 * a value with no time component. Throws `RangeError` on a malformed date
 * rather than returning a garbled string.
 */
export function shiftPlainDate(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    throw new RangeError(`Invalid plain date: ${value}`);
  }
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

/**
 * Whole calendar days from `from` to `to`, both household-local plain dates
 * (`"2026-07-22"`). Positive when `to` is later.
 *
 * Safe to do in UTC despite the warnings above: both operands are already
 * calendar dates with no time component, so `Date.UTC` is being used purely as
 * a day-number function — there is no instant to misplace across a timezone.
 */
export function plainDateDaysBetween(from: string, to: string): number {
  const toUtcDay = (date: string): number => {
    const [year, month, day] = date.split("-").map(Number);
    if (year == null || month == null || day == null) {
      throw new Error(`Not a plain date: "${date}"`);
    }
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtcDay(to) - toUtcDay(from)) / (24 * 60 * 60 * 1000));
}

/** First local 07:00 after a closed night, including both DST changes. */
export function admissionClockOffset(): number {
  const key = Symbol.for("cubby.test.admission-clock-offset");
  // SAFETY: the test harness alone installs this offset to exercise real SQL across midnight.
  return (globalThis as { [key]?: number })[key] ?? 0;
}
export function quietHoursEnd(instant?: Date): Date | null {
  const offset = instant ? 0 : admissionClockOffset();
  const at = instant ?? new Date(Date.now() + offset);
  const day = householdLocalDate(at);
  const morning = householdDateTime(day, QUIET_HOURS_END * 60);
  if (at < morning) return new Date(morning.getTime() - offset);
  if (at >= householdDateTime(day, QUIET_HOURS_START * 60))
    return new Date(
      householdDateTime(
        shiftPlainDate(day, 1),
        QUIET_HOURS_END * 60,
      ).getTime() - offset,
    );
  return null;
}

/** Daytime mail checks also inspect obligations without a releasing writer. */
export function nextMailCheck(now = new Date()): Date {
  const morning = quietHoursEnd(now);
  if (morning) return morning;
  const day = householdLocalDate(now);
  const evening = householdDateTime(day, 19 * 60);
  return now < evening
    ? evening
    : householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60);
}

/** Current daytime household-local hour slot (e.g. `2026-12-05/08`), or null in quiet hours. */
export function currentDaytimeHourSlot(
  now = new Date(),
): { day: string; hour: number; slot: string } | null {
  if (quietHoursEnd(now) !== null) return null;
  const day = householdLocalDate(now);
  const hour = new TZDate(now.getTime(), HOUSEHOLD_TIMEZONE).getHours();
  return { day, hour, slot: `${day}/${String(hour).padStart(2, "0")}` };
}

/** Next daytime hourly boundary (07:00–22:00 PT); jumps to 07:00 PT during quiet hours. */
export function nextDaytimeHourCheck(now = new Date()): Date {
  const morning = quietHoursEnd(now);
  if (morning) return morning;
  const nextHour = new Date(
    (Math.floor(now.getTime() / 3_600_000) + 1) * 3_600_000,
  );
  return quietHoursEnd(nextHour) ?? nextHour;
}
