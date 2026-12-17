import { shiftPlainDateMonths } from "~/lib/household-date";

/** The server returns sorted, populated months. Keep an empty month distinct from a posted zero. */
export function postingMonths<T extends { month: string }>(rows: readonly T[]) {
  const calendar: { month: string; row: T | null }[] = [];
  let next = rows[0]?.month;
  for (const row of rows) {
    while (next && next < row.month) {
      calendar.push({ month: next, row: null });
      next = shiftPlainDateMonths(next + "-01", 1).slice(0, 7);
    }
    calendar.push({ month: row.month, row });
    next = shiftPlainDateMonths(row.month + "-01", 1).slice(0, 7);
  }
  return calendar;
}
