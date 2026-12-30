import { type Component, casual } from "chrono-node/en";
import {
  type Day,
  addDays,
  addMonths,
  addWeeks,
  addYears,
  nextDay,
} from "date-fns";

import { formatPlainDate } from "~/lib/plain-date";

const PLAIN_DATE_INPUT_ERROR =
  "Couldn’t understand that date. Try ‘Aug 18, 2026’ or ‘next Friday’.";

export type PlainDateInputResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

const NUMBER_WORDS = new Map<string, number>([
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
]);

const WEEKDAYS = new Map<string, Day>([
  ["sunday", 0],
  ["monday", 1],
  ["tuesday", 2],
  ["wednesday", 3],
  ["thursday", 4],
  ["friday", 5],
  ["saturday", 6],
]);

const DURATION_PATTERN =
  /^(\d+|[a-z]+)\s+(days?|weeks?|months?|years?)\s+(ago|from now|from ([a-z]+))$/i;

const TIME_COMPONENTS: readonly Component[] = [
  "hour",
  "minute",
  "second",
  "millisecond",
  "meridiem",
  "timezoneOffset",
];

function parseNumber(value: string): number | null {
  const numeric = Number.parseInt(value, 10);
  if (Number.isFinite(numeric)) return numeric;
  return NUMBER_WORDS.get(value.toLowerCase()) ?? null;
}

function shiftCalendarDate(base: Date, amount: number, unit: string): Date {
  if (unit.startsWith("day")) return addDays(base, amount);
  if (unit.startsWith("week")) return addWeeks(base, amount);
  if (unit.startsWith("month")) return addMonths(base, amount);
  return addYears(base, amount);
}

/** Resolve calendar durations explicitly so Chrono cannot drop a duration before a weekday. */
function parseCalendarDuration(
  input: string,
  referenceDate: Date,
): Date | null {
  const match = DURATION_PATTERN.exec(input);
  if (!match) return null;

  const [, amountText, unitText, direction, weekdayText] = match;
  const amount = amountText ? parseNumber(amountText) : null;
  if (amount === null || !unitText) return null;
  const unit = unitText.toLowerCase();

  if (weekdayText) {
    const weekday = WEEKDAYS.get(weekdayText.toLowerCase());
    if (weekday === undefined) return null;
    return shiftCalendarDate(nextDay(referenceDate, weekday), amount, unit);
  }
  return shiftCalendarDate(
    referenceDate,
    direction?.toLowerCase() === "ago" ? -amount : amount,
    unit,
  );
}

/**
 * Parse one English-US calendar-date expression into Cubby's timezone-free
 * plain-date value. The complete input must resolve to exactly one date; time
 * expressions, ranges, and prose containing an incidental date are rejected.
 */
export function parsePlainDateInput(
  rawInput: string,
  referenceDate = new Date(),
): PlainDateInputResult {
  const input = rawInput.trim().replace(/\s+/g, " ");
  if (input === "") return { ok: true, value: null };

  const duration = parseCalendarDuration(input, referenceDate);
  if (duration && !Number.isNaN(duration.getTime())) {
    return { ok: true, value: formatPlainDate(duration) };
  }

  const results = casual.parse(input, referenceDate);
  const result = results[0];
  const parsedDate = result?.start.date();
  if (
    results.length !== 1 ||
    !result ||
    result.index !== 0 ||
    result.text.length !== input.length ||
    result.end ||
    TIME_COMPONENTS.some((component) => result.start.isCertain(component)) ||
    !parsedDate ||
    Number.isNaN(parsedDate.getTime())
  ) {
    return { ok: false, error: PLAIN_DATE_INPUT_ERROR };
  }

  return { ok: true, value: formatPlainDate(parsedDate) };
}
