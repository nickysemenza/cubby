const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** 1 to 12 for an English month, written out or short (`Sep`, `Sept`). */
export function printedMonth(name: string): number | null {
  const month = name.toLowerCase();
  const at = MONTHS.findIndex(
    (full) =>
      month === full ||
      month === full.slice(0, 3) ||
      (month === "sept" && full === "september"),
  );
  return at < 0 ? null : at + 1;
}

/** `YYYY-MM-DD`, or null for a day no calendar has. */
export function calendarDay(
  year: number,
  month: number,
  day: number,
): string | null {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1)
    return null;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() + 1 !== month ||
    candidate.getUTCDate() !== day
  )
    return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Normalize an extracted order or refund date into strict `YYYY-MM-DD` (or an
 * ISO timestamp with explicit timezone offset), tolerating common printed
 * receipt formats (`April 5, 2026`, `Mar 9, 2026`, `5 Apr 2026`,
 * `2026-04-05T12:00:00`) so model formatting quirks never crash ingestion.
 */
export function normalizeExtractedDate(
  raw: string | null | undefined,
): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const isoDayMatch = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (isoDayMatch)
    return calendarDay(
      Number(isoDayMatch[1]),
      Number(isoDayMatch[2]),
      Number(isoDayMatch[3]),
    );
  // ISO timestamp with timezone offset (`Z` or `±HH:MM`): preserve if valid date.
  const isoTs =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/iu.exec(
      value,
    );
  if (isoTs) {
    const day = calendarDay(
      Number(isoTs[1]),
      Number(isoTs[2]),
      Number(isoTs[3]),
    );
    if (!day) return null;
    return isoTs[4] ? value : day;
  }
  // Month name first: "April 5, 2026", "Mar 9 2026", "Sep. 4, 2026"
  const mdy = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/u.exec(value);
  if (mdy) {
    const month = printedMonth(mdy[1]!);
    if (month) return calendarDay(Number(mdy[3]), month, Number(mdy[2]));
  }
  // Day first: "5 Apr 2026", "5 April, 2026"
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/u.exec(value);
  if (dmy) {
    const month = printedMonth(dmy[2]!);
    if (month) return calendarDay(Number(dmy[3]), month, Number(dmy[1]));
  }
  // Slash numeric US format when unambiguous or standard MM/DD/YYYY
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (slash)
    return calendarDay(Number(slash[3]), Number(slash[1]), Number(slash[2]));
  return null;
}

/** The seller's calendar day, or null for a labeled date we can't read. */
export function printedOrderDate(line: string, next?: string) {
  const label =
    /^(?:order date|ordered on|order placed(?: on)?)\s*:?(?:\s+(.+))?$/iu.exec(
      line.trim(),
    );
  if (!label) return;
  const value = (label[1] ?? next ?? "").trim();
  const month = /^([a-z]+)\.?\s+\d{1,2},?\s+\d{4}$/iu.exec(value)?.[1];
  if (month ? !printedMonth(month) : !/^\d{4}-\d{2}-\d{2}$/u.test(value))
    return null;
  // A day no calendar has still contradicts another one.
  return normalizeExtractedDate(value) ?? value;
}
