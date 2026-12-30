import {
  UTILITY_SERVICES,
  type UtilityBillCheck,
  type UtilityBillLine,
} from "@cubby/schemas/utility";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";

function missingDateRanges(
  start: string,
  end: string,
  covered: readonly string[],
): string[] {
  const missing: string[] = [];
  const add = (from: string, to: string) =>
    missing.push(from === to ? from : `${from} through ${to}`);
  let next = start;
  for (const date of covered.toSorted()) {
    if (date > next) add(next, shiftPlainDate(date, -1));
    if (date === end) return missing;
    next = shiftPlainDate(date, 1);
  }
  add(next, end);
  return missing;
}

/** Compare one bill line with the meter's own days over the same period. */
export function checkUtilityLine(
  line: UtilityBillLine,
  days: ReadonlyMap<string, number>,
): UtilityBillCheck {
  const { stream, perUnit, tolerance, unit } = UTILITY_SERVICES[line.service];
  const none = (note: string): UtilityBillCheck => ({
    status: "no_readings",
    measured: null,
    note,
  });
  if (!stream) return none("Billed from water use, which has its own check.");
  const expected = plainDateDaysBetween(line.periodStart, line.periodEnd) + 1;
  const covered: string[] = [];
  let sum = 0;
  for (const [date, value] of days) {
    if (date < line.periodStart || date > line.periodEnd) continue;
    covered.push(date);
    sum += value;
  }
  if (covered.length < expected) {
    const missing = missingDateRanges(
      line.periodStart,
      line.periodEnd,
      covered,
    );
    return none(
      `Readings cover ${covered.length} of ${expected} days. Missing readings for ${missing.join(", ")}.`,
    );
  }
  const measured = Math.round((sum / perUnit) * 1000) / 1000;
  const gap = Math.round((measured - line.quantity) * 1000) / 1000;
  return Math.abs(gap) <= tolerance
    ? { status: "match", measured, note: "The readings match this bill." }
    : {
        status: "differs",
        measured,
        note: `The readings add up to ${Math.abs(gap)} ${unit} ${gap > 0 ? "more" : "less"} than billed.`,
      };
}
