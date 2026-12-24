import {
  UTILITY_SERVICES,
  type UtilityBillCheck,
  type UtilityBillLine,
} from "@cubby/schemas/utility";

import { plainDateDaysBetween } from "~/lib/household-date";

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
  let covered = 0;
  let sum = 0;
  for (const [date, value] of days) {
    if (date < line.periodStart || date > line.periodEnd) continue;
    covered += 1;
    sum += value;
  }
  if (covered < expected)
    return none(`Readings cover ${covered} of ${expected} days.`);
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
