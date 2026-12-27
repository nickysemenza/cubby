import {
  type EpochDay,
  addMonthsToEpochDay,
  civilOfEpochDay,
  epochDayOfCivil,
} from "@cubby/schemas/values/calendar-layout/days";
import {
  CALENDAR_PERIOD_MONTHS,
  CALENDAR_PERIOD_WEEKS,
  type CalendarViewPeriod,
  calendarPeriodRange,
  shiftCalendarPeriodAnchor,
} from "@cubby/schemas/values/calendar-layout/period";
import { TZDate } from "@date-fns/tz";
import { addDays, isSameMonth, isSameYear } from "date-fns";

import type { CalendarPeriod } from "~/domains/calendar/ui/event-calendar/event-calendar-types";
import { formatCalendarDay } from "~/lib/date-format";
import { HOUSEHOLD_TIMEZONE } from "~/lib/household-date";
import { parsePlainDate } from "~/lib/plain-date";

export type { CalendarViewPeriod };

/** Quarter, 6 months and Year: the periods that look back. */
export function isLongCalendarPeriod(period: CalendarViewPeriod) {
  return CALENDAR_PERIOD_MONTHS[period] !== undefined;
}

function householdCalendarDate(plainDate: string) {
  const parsed = parsePlainDate(plainDate);
  return new TZDate(
    parsed.getFullYear(),
    parsed.getMonth(),
    parsed.getDate(),
    HOUSEHOLD_TIMEZONE,
  );
}

/** Default desktop planning window: 4 rolling weeks with the current week on row 1. */
const DEFAULT_CALENDAR_PERIOD: CalendarPeriod = "4-weeks";

/** Default phone planning window: Week first, with Month available. */
const DEFAULT_PHONE_CALENDAR_PERIOD: CalendarPeriod = "week";

/** The default calendar period for the active viewport. */
export function defaultCalendarPeriod(isMobile: boolean): CalendarPeriod {
  return isMobile ? DEFAULT_PHONE_CALENDAR_PERIOD : DEFAULT_CALENDAR_PERIOD;
}

/**
 * Resolves the requested URL period for the active viewport:
 * phones open on Week by default and fall long look-back periods back to Month;
 * desktop opens on 4 weeks.
 */
export function resolveCalendarPeriod(
  requested: CalendarViewPeriod | undefined,
  isMobile: boolean,
): CalendarViewPeriod {
  if (!isMobile) return requested ?? DEFAULT_CALENDAR_PERIOD;
  if (requested === undefined) return DEFAULT_PHONE_CALENDAR_PERIOD;
  return isLongCalendarPeriod(requested) ? "month" : requested;
}

/** Weeks a period covers when it is week-aligned; month and schedule are not. */
export const WEEK_ALIGNED_SPAN: ReadonlyMap<CalendarViewPeriod, number> =
  new Map(
    (["week", "fortnight", "4-weeks"] as const).flatMap((period) => {
      const weeks = CALENDAR_PERIOD_WEEKS[period];
      return weeks === undefined ? [] : [[period, weeks] as const];
    }),
  );

// The period maths is `@cubby/schemas/values/calendar-layout/period`, shared with the
// Apple client. This module only converts between its day integers and the
// household-zone dates the web calendar renders.
const epochDayOfDate = (date: Date): EpochDay =>
  epochDayOfCivil(date.getFullYear(), date.getMonth() + 1, date.getDate());

/**
 * Week-aligned periods start on the anchor's Sunday; Month is the anchor's
 * month; Quarter and 6 months end with the anchor's month; Year is the
 * anchor's calendar year. `visible` is the window to read.
 */
function getCalendarPeriodRange(
  anchor: Date,
  period: CalendarViewPeriod,
  zoom: ScheduleZoom = "day",
) {
  const range = calendarPeriodRange(epochDayOfDate(anchor), period);
  if (period === "schedule" && zoom !== "day") {
    const first = addMonthsToEpochDay(
      range.activeStart,
      zoom === "week" ? -1 : -5,
    );
    range.activeStart = range.visibleStart = first;
    range.activeEnd = range.visibleEnd = addMonthsToEpochDay(
      first,
      scheduleMonths[zoom],
    );
  }
  const dates = new Map<EpochDay, TZDate>();
  const dateOf = (day: EpochDay) => {
    const known = dates.get(day);
    if (known) return known;
    const { year, month, day: dayOfMonth } = civilOfEpochDay(day);
    const date = new TZDate(year, month - 1, dayOfMonth, HOUSEHOLD_TIMEZONE);
    dates.set(day, date);
    return date;
  };
  return {
    activeStart: dateOf(range.activeStart),
    activeEnd: dateOf(range.activeEnd),
    visibleStart: dateOf(range.visibleStart),
    visibleEnd: dateOf(range.visibleEnd),
  };
}

export type ScheduleZoom = "day" | "week" | "month";
export const scheduleMonths = { day: 1, week: 3, month: 12 } as const;

function shiftCalendarPeriod(
  anchor: Date,
  period: CalendarViewPeriod,
  direction: -1 | 1,
  zoom: ScheduleZoom = "day",
) {
  const { year, month, day } = civilOfEpochDay(
    period === "schedule"
      ? addMonthsToEpochDay(
          epochDayOfDate(anchor),
          direction * scheduleMonths[zoom],
        )
      : shiftCalendarPeriodAnchor(epochDayOfDate(anchor), period, direction),
  );
  return new Date(year, month - 1, day);
}

function formatCalendarPeriodTitle(
  anchor: Date,
  period: CalendarViewPeriod,
  activeEnd: Date,
) {
  if (period === "year") return formatCalendarDay(anchor, "year");
  if (
    period === "quarter" ||
    period === "half-year" ||
    (period === "schedule" && !isSameMonth(anchor, addDays(activeEnd, -1)))
  ) {
    const end = addDays(activeEnd, -1);
    return isSameYear(anchor, end)
      ? `${formatCalendarDay(anchor, "monthShort")}–${formatCalendarDay(end, "monthYear")}`
      : `${formatCalendarDay(anchor, "monthYear")}–${formatCalendarDay(end, "monthYear")}`;
  }
  if (period === "month" || period === "schedule")
    return formatCalendarDay(anchor, "monthYearLong");
  // Week, fortnight, and 4 weeks share the compact range label; `anchor` is
  // the period's first day for all three.
  const end = addDays(activeEnd, -1);
  if (isSameMonth(anchor, end)) {
    return `${formatCalendarDay(anchor, "monthDay")}–${formatCalendarDay(end, "dayYear")}`;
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
