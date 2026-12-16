import {
  addMonthsToEpochDay,
  civilOfEpochDay,
  type EpochDay,
  epochDayOfCivil,
  startOfMonthEpochDay,
  startOfWeekEpochDay,
} from "./days";

/** The longest window one calendar range read accepts: a leap year. */
export const MAX_CALENDAR_RANGE_DAYS = 366;

export const CALENDAR_VIEW_PERIODS = [
  "week",
  "fortnight",
  "4-weeks",
  "month",
  "quarter",
  "half-year",
  "year",
  "schedule",
] as const;
export type CalendarViewPeriod = (typeof CALENDAR_VIEW_PERIODS)[number];

/** Weeks a period covers when it is week-aligned. */
export const CALENDAR_PERIOD_WEEKS: Readonly<
  Partial<Record<CalendarViewPeriod, number>>
> = { week: 1, fortnight: 2, "4-weeks": 4 };

/** Months a look-back period covers. Quarter and half-year end at the anchor month. */
export const CALENDAR_PERIOD_MONTHS: Readonly<
  Partial<Record<CalendarViewPeriod, number>>
> = { quarter: 3, "half-year": 6, year: 12 };

/**
 * `active` is the period itself. `visible` is the window to read from the
 * server: the active range, widened only for Month, whose grid paints the whole
 * weeks the month touches. `visible` never exceeds `MAX_CALENDAR_RANGE_DAYS`.
 * Every end is exclusive.
 *
 * Padding beyond `visible` is render-only: `placeWeeks` marks the days a
 * weeks-aligned grid adds around the range as `out`, and no read covers them.
 */
export type CalendarPeriodRange = {
  activeStart: EpochDay;
  activeEnd: EpochDay;
  visibleStart: EpochDay;
  visibleEnd: EpochDay;
};

/**
 * - Week, fortnight and 4 weeks start on the anchor's Sunday and plan ahead.
 * - Month and Schedule are the anchor's calendar month.
 * - Quarter and half-year look back: they END with the anchor's month.
 * - Year is the anchor's calendar year.
 */
export function calendarPeriodRange(
  anchor: EpochDay,
  period: CalendarViewPeriod,
): CalendarPeriodRange {
  const same = (activeStart: EpochDay, activeEnd: EpochDay) => ({
    activeStart,
    activeEnd,
    visibleStart: activeStart,
    visibleEnd: activeEnd,
  });
  const monthStart = startOfMonthEpochDay(anchor);
  if (period === "year") {
    const { year } = civilOfEpochDay(anchor);
    return same(epochDayOfCivil(year, 1, 1), epochDayOfCivil(year + 1, 1, 1));
  }
  const months = CALENDAR_PERIOD_MONTHS[period];
  if (months !== undefined) {
    return same(
      addMonthsToEpochDay(monthStart, 1 - months),
      addMonthsToEpochDay(monthStart, 1),
    );
  }
  const weeks = CALENDAR_PERIOD_WEEKS[period];
  if (weeks !== undefined) {
    const start = startOfWeekEpochDay(anchor);
    return same(start, start + weeks * 7);
  }
  const monthEnd = addMonthsToEpochDay(monthStart, 1);
  if (period === "schedule") return same(monthStart, monthEnd);
  // Only the weeks the month touches: four to six rows, never a padding week.
  return {
    activeStart: monthStart,
    activeEnd: monthEnd,
    visibleStart: startOfWeekEpochDay(monthStart),
    visibleEnd: startOfWeekEpochDay(monthEnd - 1) + 7,
  };
}

/**
 * The anchor one period earlier or later. Week-aligned periods and months keep
 * the anchor's weekday or day of month; look-back periods and Year land on the
 * first of the month, a whole span away.
 */
export function shiftCalendarPeriodAnchor(
  anchor: EpochDay,
  period: CalendarViewPeriod,
  direction: -1 | 1,
): EpochDay {
  const months = CALENDAR_PERIOD_MONTHS[period];
  if (months !== undefined)
    return addMonthsToEpochDay(
      period === "year"
        ? calendarPeriodRange(anchor, period).activeStart
        : startOfMonthEpochDay(anchor),
      direction * months,
    );
  const weeks = CALENDAR_PERIOD_WEEKS[period];
  return weeks === undefined
    ? addMonthsToEpochDay(anchor, direction)
    : anchor + direction * weeks * 7;
}
