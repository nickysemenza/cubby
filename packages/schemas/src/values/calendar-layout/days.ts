/**
 * Calendar days as integers: whole days since 1970-01-01. The calendar layout
 * and period maths work on these so they never touch a time zone, a `Date`
 * instant or the DOM. The Apple client mirrors this module; both are pinned by
 * `packages/schemas/golden-vectors/calendar-period.json` and
 * `calendar-layout.json`.
 */
export type EpochDay = number;

/** A half-open run of days: `start` is the first day, `end` the day after the last. */
export type DayRange = { start: EpochDay; end: EpochDay };

const MILLISECONDS_PER_DAY = 86_400_000;

export type CivilDate = { year: number; month: number; day: number };

/** `month` is 1-12. Out-of-range months and days carry, as `Date.UTC` does. */
export function epochDayOfCivil(
  year: number,
  month: number,
  day: number,
): EpochDay {
  const date = new Date(0);
  return Math.round(
    date.setUTCFullYear(year, month - 1, day) / MILLISECONDS_PER_DAY,
  );
}

export function utcDateOfEpochDay(day: EpochDay): Date {
  return new Date(day * MILLISECONDS_PER_DAY);
}

export function civilOfEpochDay(day: EpochDay): CivilDate {
  const date = utcDateOfEpochDay(day);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/** Parses `YYYY-MM-DD`. The caller owns validation; this is layout arithmetic. */
export function epochDayOf(plainDate: string): EpochDay {
  return epochDayOfCivil(
    Number(plainDate.slice(0, 4)),
    Number(plainDate.slice(5, 7)),
    Number(plainDate.slice(8, 10)),
  );
}

export function plainDateOfEpochDay(day: EpochDay): string {
  const civil = civilOfEpochDay(day);
  return `${String(civil.year).padStart(4, "0")}-${String(civil.month).padStart(2, "0")}-${String(civil.day).padStart(2, "0")}`;
}

/** 0 is Sunday. 1970-01-01 was a Thursday. */
function weekdayOfEpochDay(day: EpochDay): number {
  return (((day + 4) % 7) + 7) % 7;
}

/** The Sunday on or before `day`. Cubby weeks start on Sunday. */
export function startOfWeekEpochDay(day: EpochDay): EpochDay {
  return day - weekdayOfEpochDay(day);
}

export function startOfMonthEpochDay(day: EpochDay): EpochDay {
  const { year, month } = civilOfEpochDay(day);
  return epochDayOfCivil(year, month, 1);
}

/** Moves by whole months and keeps the day of month, clamped to the target month's length. */
export function addMonthsToEpochDay(day: EpochDay, months: number): EpochDay {
  const civil = civilOfEpochDay(day);
  const first = epochDayOfCivil(civil.year, civil.month + months, 1);
  const { year, month } = civilOfEpochDay(first);
  const length = epochDayOfCivil(year, month + 1, 1) - first;
  return first + Math.min(civil.day, length) - 1;
}
