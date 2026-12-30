import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";

import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import { parsePlainDate } from "~/lib/plain-date";

/**
 * The app's display date/time shapes, as date-fns patterns. Every date shown
 * to the household goes through one of these via `formatInstant` or
 * `formatCalendarDay` — no inline `toLocale*String`, `Intl.DateTimeFormat`, or
 * `format(date, "...")` — so a value renders the same wherever it appears and
 * always in the household zone. Fixed en-US-shaped output (plain space before
 * AM/PM), independent of the runtime locale.
 */
const DATE_PRESETS = {
  /** Jan 5, 2026 */
  dateShort: "MMM d, yyyy",
  /** Jan 05, 2026 — zero-padded day for fixed-width mono eyebrows. */
  dateShortPadded: "MMM dd, yyyy",
  /** Jan 5, 2026, 1:04 PM */
  dateShortTime: "MMM d, yyyy, h:mm a",
  /** 1/5/2026 */
  dateNumeric: "M/d/yyyy",
  /** 1/5/2026, 1:04:09 PM */
  dateTime: "M/d/yyyy, h:mm:ss a",
  /** 1:04:09 PM */
  time: "h:mm:ss a",
  /** 1:04 PM */
  clock: "h:mm a",
  /** 2026-01-05 13:04 */
  isoDateTime: "yyyy-MM-dd HH:mm",
  /** 2026-01-05 13:04:09 */
  isoDateTimeSeconds: "yyyy-MM-dd HH:mm:ss",
  /** Exact household timestamp, including its zone offset. */
  timestampExact: "yyyy-MM-dd HH:mm:ss zzz",
  /** Jan 5 */
  monthDay: "MMM d",
  /** Jan 5, 1:04 PM */
  monthDayTime: "MMM d, h:mm a",
  /** Jan */
  monthShort: "MMM",
  /** 2026 */
  year: "yyyy",
  /** 5, 2026 — an interval's end when both days share a month. */
  dayYear: "d, yyyy",
  /** Jan 2026 */
  monthYear: "MMM yyyy",
  /** Jan 26 */
  monthYearCompact: "MMM yy",
  /** January 2026 */
  monthYearLong: "MMMM yyyy",
  /** Mon */
  weekdayShort: "EEE",
  /** Mon, Jan 5 */
  weekdayMonthDay: "EEE, MMM d",
  /** Mon 1/5 */
  weekdayNumeric: "EEE M/d",
  /** Monday, January 5 */
  weekdayLongMonthDay: "EEEE, MMMM d",
  /** Mon, Jan 05, 2026 */
  weekdayDatePadded: "EEE, MMM dd, yyyy",
} as const;

export type DatePreset = keyof typeof DATE_PRESETS;

/**
 * Format a point in time (a Date, ISO string, or epoch ms — createdAt,
 * startedAt, receivedAt) in the household zone unless `timeZone` pins another
 * one (the build date is pinned to "UTC" so server and client agree).
 * String timestamps need a `Z` or explicit UTC offset. JavaScript interprets
 * an offsetless date-time in the runtime zone before applying the display zone.
 *
 * Unparseable input yields "Invalid Date", as `Date#toLocaleString` did;
 * date-fns `format` would throw mid-render. Null handling and fallbacks
 * ("Never", "—") stay at the call site, which knows the right word.
 */
export function formatInstant(
  value: Date | string | number,
  preset: DatePreset,
  timeZone: string = HOUSEHOLD_TIMEZONE,
): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return "Invalid Date";
  if (preset === "timestampExact" && timeZone === HOUSEHOLD_TIMEZONE) {
    return `${format(new TZDate(instant, timeZone), DATE_PRESETS.isoDateTimeSeconds)} PT`;
  }
  return format(new TZDate(instant, timeZone), DATE_PRESETS[preset]);
}

export const DAYS_PER_MONTH = 30.4375;
export const DAYS_PER_YEAR = 365.2425;

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_WALL_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function parseLocalWallTime(value: string) {
  const match = LOCAL_WALL_TIME.exec(value.trim());
  if (!match) return null;
  const [, day, hour, minute, second] = match;
  if (
    !day ||
    formatPlainDate(day) === day ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  )
    return null;
  return { day, hour, minute };
}

/** Extract the literal calendar day (`YYYY-MM-DD`) of a local wall-clock string without zone math. */
export function localWallTimeDay(value: string): string | null {
  return parseLocalWallTime(value)?.day ?? null;
}

/**
 * Format a printed local wall-clock string (`YYYY-MM-DDTHH:mm[:ss]`) purely by
 * its lexical components — never converting to an instant or inventing a zone.
 * Unparseable freeform strings return unchanged.
 */
export function formatLocalWallTime(
  value: string,
  options?: { omitDate?: boolean; currentYear?: string },
): string {
  const parsed = parseLocalWallTime(value);
  if (!parsed) return value;
  const { day, hour: hourRaw, minute: minuteRaw } = parsed;
  const clock = (() => {
    if (hourRaw === undefined || minuteRaw === undefined) return null;
    const hour = Number(hourRaw);
    const minute = Number(minuteRaw);
    const period = hour >= 12 ? "PM" : "AM";
    const hour12 = hour % 12 === 0 ? 12 : hour % 12;
    return `${hour12}:${String(minute).padStart(2, "0")} ${period}`;
  })();
  if (options?.omitDate) {
    return clock ?? formatCalendarDay(day, "monthDay");
  }
  const sameYear =
    options?.currentYear !== undefined && day.startsWith(options.currentYear);
  const datePart = formatCalendarDay(day, sameYear ? "monthDay" : "dateShort");
  return clock ? `${datePart}, ${clock}` : datePart;
}

/**
 * A real Gregorian `YYYY-MM-DD` day as `MMM d, yyyy` (the year unpadded);
 * anything else is returned unchanged. Mirrors recipebridge
 * `format_plain_date` (shared with native) without loading the WASM; pinned
 * against it by `date-format.unit.test.ts`.
 */
export function formatPlainDate(value: string): string {
  if (!PLAIN_DATE.test(value)) return value;
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  const name = MONTH_NAMES[month - 1];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days =
    month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (name === undefined || year === 0 || day === 0 || day > days) return value;
  return `${name} ${day}, ${year}`;
}

/**
 * Format a calendar day with no zone conversion: a plain "YYYY-MM-DD" string
 * (task due dates, expense dates), or a `Date`/`TZDate` that is already a
 * calendar cell (a calendar grid day, an anchor). A string is read by its
 * components via `parsePlainDate` — never `new Date("2026-01-05")`, which is
 * UTC midnight and shows the previous day in the household zone. A `Date` is
 * read by its own components, so a `TZDate` keeps its zone.
 *
 * Anything that is not a real calendar day is returned unchanged rather than
 * thrown on.
 */
export function formatCalendarDay(
  value: string | Date,
  preset: DatePreset,
): string {
  if (preset === "dateShort")
    return formatPlainDate(
      value instanceof Date ? format(value, "yyyy-MM-dd") : value,
    );
  if (value instanceof Date) return format(value, DATE_PRESETS[preset]);
  if (!PLAIN_DATE.test(value)) return value;
  const day = parsePlainDate(value);
  // parsePlainDate rolls "2026-13-45" over into a later real date; a round
  // trip through the components catches that.
  const [year, month, date] = value.split("-").map(Number);
  if (
    day.getFullYear() !== year ||
    day.getMonth() + 1 !== month ||
    day.getDate() !== date
  ) {
    return value;
  }
  return format(day, DATE_PRESETS[preset]);
}

/**
 * Elapsed time between two instants as words ("50 minutes ago", "in about 2
 * hours") or compact ("50 min ago", "in 2h"). Elapsed seconds only, so the
 * host zone and DST never change the answer. Seconds round half away from
 * zero, below 45 is "now"; minutes, hours and days each round from the
 * previous unit and switch at 60 minutes and 24 hours. Words keep days
 * through 29, compact switches to weeks at 7; months clamp to 1–11 through
 * 364 days, then years. Pinned with native `DatePresentation` by
 * `golden-vectors/date-presentation.json`.
 */
function elapsedDistance(seconds: number, compact: boolean): string {
  const magnitude = Math.round(Math.abs(seconds));
  if (magnitude < 45) return "now";
  const minutes = Math.round(magnitude / 60);
  const hours = Math.round(minutes / 60);
  const days = Math.round(hours / 24);
  const [count, unit, approximate] =
    minutes < 60
      ? [minutes, compact ? "min" : "minute", false]
      : hours < 24
        ? [hours, compact ? "h" : "hour", true]
        : days < 7 || (!compact && days < 30)
          ? [days, compact ? "d" : "day", false]
          : days < 30
            ? [Math.round(days / 7), "w", false]
            : days < 365
              ? [
                  Math.min(11, Math.max(1, Math.round(days / DAYS_PER_MONTH))),
                  compact ? "mo" : "month",
                  true,
                ]
              : [
                  Math.round(days / DAYS_PER_YEAR),
                  compact ? "y" : "year",
                  true,
                ];
  const label = !compact && count !== 1 ? `${unit}s` : unit;
  const space = !compact || unit === "min" || unit === "mo" ? " " : "";
  const amount = `${!compact && approximate ? "about " : ""}${count}${space}${label}`;
  return seconds > 0 ? `in ${amount}` : `${amount} ago`;
}

function relativeTo(
  value: Date | string | number,
  now: number,
  compact: boolean,
): string {
  const instant = new Date(value).getTime();
  if (Number.isNaN(instant)) return "Invalid Date";
  return elapsedDistance((instant - now) / 1000, compact);
}

/**
 * Elapsed time from now in words, independent of the display zone.
 * String timestamps need a `Z` or explicit UTC offset, as in `formatInstant`.
 */
export function formatRelative(
  value: Date | string | number,
  now: number = Date.now(),
): string {
  return relativeTo(value, now, false);
}

/**
 * Compact table distance with unambiguous minute and month units.
 * String timestamps need a `Z` or explicit UTC offset, as in `formatRelative`.
 */
export function formatCompactRelative(
  value: Date | string | number,
  now: number = Date.now(),
): string {
  return relativeTo(value, now, true);
}

/** String-only captions share DateDisplay's full timestamp presentation. */
export function formatTimestamp(
  value: Date | string | number,
  now: number = Date.now(),
): string {
  const label = formatInstant(value, "dateShortTime");
  return label === "Invalid Date"
    ? label
    : `${label} · ${formatRelative(value, now)}`;
}

// timeZone: "UTC" is load-bearing. The build date is an ISO string; without
// pinning the zone, the CF edge (UTC) and the client (local tz) format it in
// different zones and can land on different calendar days near a UTC midnight
// boundary — server renders e.g. "Jun 12", client "Jun 11" → React #418
// hydration text mismatch. Formatting both sides in UTC keeps the text stable.
/** Format a UTC ISO build-date string as "Mon D" (e.g. "Jun 12"), zone-pinned. */
export function formatBuildDate(iso: string): string {
  return formatInstant(iso, "monthDay", "UTC");
}
