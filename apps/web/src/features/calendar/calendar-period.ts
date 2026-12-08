import { TZDate } from "@date-fns/tz";
import {
  addDays,
  addMonths,
  addWeeks,
  endOfMonth,
  format,
  isSameMonth,
  isSameYear,
  startOfMonth,
  startOfWeek,
} from "date-fns";

import type { CalendarPeriod } from "~/features/calendar/event-calendar/event-calendar-types";
import { formatCalendarDay } from "~/lib/date-format";
import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import { parsePlainDate } from "~/lib/plain-date";

export type CalendarViewPeriod =
  | CalendarPeriod
  | "quarter"
  | "half-year"
  | "year"
  | "schedule";

export function isLongCalendarPeriod(period: CalendarViewPeriod) {
  return period === "quarter" || period === "half-year" || period === "year";
}

const LONG_PERIOD_MONTHS = { quarter: 3, "half-year": 6, year: 12 } as const;

function householdCalendarDate(plainDate: string) {
  const parsed = parsePlainDate(plainDate);
  return new TZDate(
    parsed.getFullYear(),
    parsed.getMonth(),
    parsed.getDate(),
    HOUSEHOLD_TIMEZONE,
  );
}

/** Weeks a period covers when it is week-aligned; month is not. */
const WEEK_ALIGNED_SPAN = new Map<CalendarViewPeriod, number>([
  ["week", 1],
  ["fortnight", 2],
]);

function getCalendarPeriodRange(anchor: Date, period: CalendarViewPeriod) {
  if (period === "quarter" || period === "half-year" || period === "year") {
    const months = LONG_PERIOD_MONTHS[period];
    const activeStart = addMonths(
      startOfMonth(anchor),
      -(anchor.getMonth() % months),
    );
    const activeEnd = addMonths(activeStart, months);
    // Padding belongs to the renderer, not the query: a leap year already
    // uses the full 366-day calendar range budget.
    return {
      activeStart,
      activeEnd,
      visibleStart: activeStart,
      visibleEnd: activeEnd,
    };
  }
  const weeks = WEEK_ALIGNED_SPAN.get(period);
  const activeStart = weeks
    ? startOfWeek(anchor, { weekStartsOn: 0 })
    : startOfMonth(anchor);
  const activeEnd = weeks
    ? addWeeks(activeStart, weeks)
    : addDays(endOfMonth(anchor), 1);
  if (weeks || period === "schedule") {
    return {
      activeStart,
      activeEnd,
      visibleStart: activeStart,
      visibleEnd: activeEnd,
    };
  }
  // Only the weeks the month touches: four to six rows, never a padding week.
  const visibleStart = startOfWeek(activeStart, { weekStartsOn: 0 });
  const visibleEnd = addWeeks(
    startOfWeek(addDays(activeEnd, -1), { weekStartsOn: 0 }),
    1,
  );
  return { activeStart, activeEnd, visibleStart, visibleEnd };
}

function shiftCalendarPeriod(
  anchor: Date,
  period: CalendarViewPeriod,
  direction: -1 | 1,
) {
  if (period === "quarter" || period === "half-year" || period === "year") {
    return addMonths(
      getCalendarPeriodRange(anchor, period).activeStart,
      direction * LONG_PERIOD_MONTHS[period],
    );
  }
  const weeks = WEEK_ALIGNED_SPAN.get(period);
  return weeks
    ? addWeeks(anchor, direction * weeks)
    : addMonths(anchor, direction);
}

function formatCalendarPeriodTitle(
  anchor: Date,
  period: CalendarViewPeriod,
  activeEnd: Date,
) {
  if (period === "year") return format(anchor, "yyyy");
  if (period === "quarter" || period === "half-year") {
    return `${format(anchor, "MMM")}–${format(addDays(activeEnd, -1), "MMM yyyy")}`;
  }
  if (period === "month" || period === "schedule")
    return formatCalendarDay(anchor, "monthYearLong");
  // Week and fortnight share the compact range label; `anchor` is the period's
  // first day for both, so the branches below need no period of their own.
  const end = addDays(activeEnd, -1);
  if (isSameMonth(anchor, end)) {
    return `${formatCalendarDay(anchor, "monthDay")}–${format(end, "d, yyyy")}`;
  }
  if (isSameYear(anchor, end)) {
    return `${formatCalendarDay(anchor, "monthDay")}–${formatCalendarDay(end, "dateShort")}`;
  }
  return `${formatCalendarDay(anchor, "dateShort")}–${formatCalendarDay(end, "dateShort")}`;
}

export {
  formatCalendarPeriodTitle,
  getCalendarPeriodRange,
  householdCalendarDate,
  shiftCalendarPeriod,
};
