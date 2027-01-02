import {
  DAYS_PER_MONTH,
  DAYS_PER_YEAR,
  formatCalendarDay,
} from "~/lib/date-format";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";

const PLAIN_DATE = /^(\d{4})-(\d{2})-\d{2}$/;

/**
 * The one human format for a (start, optional end) plain-date span: "Sep 22",
 * "Sep 22 – 25", "Sep 30 – Oct 2". The year always appears, on both ends when they differ in year. Past, present,
 * and future days include relative context; a range covering today is ongoing. A null
 * or equal end collapses to a single day. Compound date ranges and every ad hoc range label share this.
 */
export function formatDateSpan(
  start: string | null,
  end: string | null,
  today: string = householdLocalDate(),
): string {
  const { label, relative } = dateSpanParts(start, end, today, "words");
  return relative ? `${label} · ${relative}` : label;
}

type DateSpanParts = { label: string; relative: string | null };

export function dateSpanParts(
  start: string | null,
  end: string | null,
  today: string,
  distance: "words" | "compact" = "words",
): DateSpanParts {
  const first = start ?? end;
  if (first === null) return { label: "No date", relative: null };
  const last = start === null || end === start ? null : end;
  const from = PLAIN_DATE.exec(first);
  const to = last === null ? null : PLAIN_DATE.exec(last);
  if (!from || (last !== null && !to) || !validCalendarDays(first, last))
    return {
      label: last === null ? first : `${first} – ${last}`,
      relative: null,
    };
  const relative = spanContext(first, last, today, distance);
  const yearSuffix = `, ${from[1]}`;
  if (last === null || to === null)
    return {
      label: `${formatCalendarDay(first, "monthDay")}${yearSuffix}`,
      relative,
    };
  if (from[1] !== to[1])
    return {
      label: `${formatCalendarDay(first, "dateShort")} – ${formatCalendarDay(last, "dateShort")}`,
      relative,
    };
  return {
    label: `${monthDayRange(first, last)}${yearSuffix}`,
    relative,
  };
}

/** "Sep 22 – 25" inside one month, "Sep 30 – Oct 2" across months. */
function monthDayRange(first: string, last: string) {
  const endText =
    first.slice(5, 7) === last.slice(5, 7)
      ? String(Number(last.slice(8)))
      : formatCalendarDay(last, "monthDay");
  return `${formatCalendarDay(first, "monthDay")} – ${endText}`;
}

/** A year as the stacked cell's muted mark: "’25". */
export const yearMark = (year: string) => `’${year.slice(-2)}`;

/** A stacked cell's day line and its muted distance line. */
type StackedDate = { primary: string; secondary: string | null };

/**
 * The stacked table-cell form of `formatDateSpan`: the day ("Sep 3",
 * "Sep 30 – Oct 2") over its compact distance ("5d ago", "in 7 mo"). A year
 * other than the household's current one stays attached to the day line
 * ("Dec 25 ’26" over "1w overdue") so the distance line stays purely relative.
 */
export function stackedDateSpan(
  start: string | null,
  end: string | null,
  today: string = householdLocalDate(),
): StackedDate {
  const first = start ?? end;
  const last = start === null || end === start ? null : end;
  const parts = dateSpanParts(start, end, today, "compact");
  if (first === null || parts.relative === null)
    return { primary: parts.label, secondary: parts.relative };
  const currentYear = today.slice(0, 4);
  const firstYear = first.slice(0, 4);
  let primary: string;
  if (last === null) {
    const day = formatCalendarDay(first, "monthDay");
    primary = firstYear === currentYear ? day : `${day} ${yearMark(firstYear)}`;
  } else {
    const lastYear = last.slice(0, 4);
    if (firstYear !== lastYear) {
      primary = `${formatCalendarDay(first, "monthDay")} ${yearMark(firstYear)} – ${formatCalendarDay(last, "monthDay")} ${yearMark(lastYear)}`;
    } else {
      const range = monthDayRange(first, last);
      primary =
        firstYear === currentYear ? range : `${range} ${yearMark(firstYear)}`;
    }
  }
  return {
    primary,
    secondary: parts.relative,
  };
}

/**
 * The shortest honest form, for a table out of room: the compact distance
 * inside a year ("5d", "in 3w", "ongoing"), then the month and year
 * ("Jul ’24"). Callers keep the whole span within reach.
 */
export function tightDateSpan(
  start: string | null,
  end: string | null,
  today: string = householdLocalDate(),
): string {
  const first = start ?? end;
  const { label, relative } = dateSpanParts(start, end, today, "compact");
  if (first === null || relative === null) return label;
  return /\dy/.test(relative)
    ? `${formatCalendarDay(first, "monthShort")} ${yearMark(first.slice(0, 4))}`
    : relative.replace(/ ago$/, "");
}

function spanContext(
  start: string,
  end: string | null,
  today: string,
  distance: "words" | "compact" = "words",
): string {
  if (end !== null && start <= today && end >= today) return "ongoing";
  return relativeDay(
    end !== null && end < today ? end : start,
    today,
    distance,
  );
}

/**
 * A plain day's distance from the household today, by civil day: "today",
 * "yesterday", "in 3 days", "about 2 months ago", or compact "5d ago",
 * "in 7 mo". Pinned with native `DatePresentation.plainDate` by
 * `golden-vectors/date-presentation.json`.
 */
export function relativeDay(
  day: string,
  today: string = householdLocalDate(),
  distance: "words" | "compact" = "words",
): string {
  const days = plainDateDaysBetween(today, day);
  return distance === "words"
    ? calendarDayContext(days)
    : compactCalendarDayContext(days);
}

function validCalendarDays(...days: (string | null)[]): boolean {
  return days.every(
    (day) => day === null || formatCalendarDay(day, "dateShort") !== day,
  );
}

/** Calendar-day distance avoids elapsed-hour rounding at midnight and DST. */
function calendarDayContext(days: number): string {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const magnitude = Math.abs(days);
  let amount: string;
  if (magnitude < 30) amount = `${magnitude} days`;
  else if (magnitude < 365) {
    const months = Math.min(
      11,
      Math.max(1, Math.round(magnitude / DAYS_PER_MONTH)),
    );
    amount = `about ${months} ${months === 1 ? "month" : "months"}`;
  } else {
    const years = Math.max(1, Math.round(magnitude / DAYS_PER_YEAR));
    amount = `about ${years} ${years === 1 ? "year" : "years"}`;
  }
  return days < 0 ? `${amount} ago` : `in ${amount}`;
}

/** "today", "5d ago", "in 3w", "in 7 mo", "2y ago" — calendar days, not hours. */
function compactCalendarDayContext(days: number): string {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const magnitude = Math.abs(days);
  const amount =
    magnitude < 7
      ? `${magnitude}d`
      : magnitude < 30
        ? `${Math.round(magnitude / 7)}w`
        : magnitude < 365
          ? `${Math.min(11, Math.max(1, Math.round(magnitude / DAYS_PER_MONTH)))} mo`
          : `${Math.round(magnitude / DAYS_PER_YEAR)}y`;
  return days < 0 ? `${amount} ago` : `in ${amount}`;
}
