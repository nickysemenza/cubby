import { shiftPlainDate } from "~/lib/household-date";

import type { ExpandedOccurrence } from "./google-calendar-recurrence";

/**
 * The household-wide virtual Company Holidays calendar: nine US company
 * holidays computed from rules, so every year works without a sync. It is a
 * `GoogleCalendarSource` row with no account (`kind = "company_holidays"`).
 */
export const COMPANY_HOLIDAYS_REMOTE_ID = "virtual:company-holidays";
export const COMPANY_HOLIDAYS_NAME = "Company Holidays";
export const COMPANY_HOLIDAYS_COLOR = "#e91e63";

type CompanyHoliday = { date: string; name: string };

const pad = (value: number) => String(value).padStart(2, "0");
const plainDate = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month, day));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};
const weekdayOf = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month, day)).getUTCDay();

/** The `n`th `weekday` (0 = Sunday) of a 0-based `month`. */
function nthWeekday(year: number, month: number, weekday: number, n: number) {
  const offset = (weekday - weekdayOf(year, month, 1) + 7) % 7;
  return plainDate(year, month, 1 + offset + (n - 1) * 7);
}

/** The last `weekday` of a 0-based `month`. */
function lastWeekday(year: number, month: number, weekday: number) {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const offset = (weekdayOf(year, month, lastDay) - weekday + 7) % 7;
  return plainDate(year, month, lastDay - offset);
}

/** A fixed-date holiday observed Saturday → Friday and Sunday → Monday. */
function observed(
  year: number,
  month: number,
  day: number,
  name: string,
): CompanyHoliday {
  const weekday = weekdayOf(year, month, day);
  if (weekday === 6)
    return {
      date: plainDate(year, month, day - 1),
      name: `${name} (observed)`,
    };
  if (weekday === 0)
    return {
      date: plainDate(year, month, day + 1),
      name: `${name} (observed)`,
    };
  return { date: plainDate(year, month, day), name };
}

/** The company holidays of one year, by rule. */
function companyHolidaysForYear(year: number): CompanyHoliday[] {
  const thanksgiving = nthWeekday(year, 10, 4, 4);
  return [
    observed(year, 0, 1, "New Year's Day"),
    { date: nthWeekday(year, 0, 1, 3), name: "Martin Luther King Jr. Day" },
    { date: nthWeekday(year, 1, 1, 3), name: "Presidents' Day" },
    { date: lastWeekday(year, 4, 1), name: "Memorial Day" },
    observed(year, 6, 4, "Independence Day"),
    { date: nthWeekday(year, 8, 1, 1), name: "Labor Day" },
    { date: thanksgiving, name: "Thanksgiving" },
    { date: shiftPlainDate(thanksgiving, 1), name: "Day After Thanksgiving" },
    observed(year, 11, 25, "Christmas"),
  ];
}

/**
 * Company holidays overlapping `[startDate, endDateExclusive)`. Rules run for
 * the window's years plus one on each side, so a New Year's Day observed on
 * the prior December 31 is never missed.
 */
export function companyHolidayOccurrences(window: {
  startDate: string;
  endDateExclusive: string;
}): ExpandedOccurrence[] {
  const startYear = Number(window.startDate.slice(0, 4));
  const endYear = Number(window.endDateExclusive.slice(0, 4));
  const out: ExpandedOccurrence[] = [];
  for (let year = startYear - 1; year <= endYear + 1; year += 1) {
    for (const [index, holiday] of companyHolidaysForYear(year).entries()) {
      const end = shiftPlainDate(holiday.date, 1);
      if (holiday.date >= window.endDateExclusive || end <= window.startDate)
        continue;
      const id = `company-holiday-${year}-${index}`;
      out.push({
        occurrenceId: id,
        masterRemoteEventId: id,
        remoteEventId: id,
        iCalUid: null,
        originalStartKey: holiday.date.replaceAll("-", ""),
        summary: holiday.name,
        location: null,
        htmlLink: null,
        eventType: "default",
        allDay: true,
        recurring: false,
        startDate: holiday.date,
        endDateExclusive: end,
        startAt: null,
        endAt: null,
        timeZone: null,
      });
    }
  }
  return out.sort((a, b) => a.startDate.localeCompare(b.startDate));
}
