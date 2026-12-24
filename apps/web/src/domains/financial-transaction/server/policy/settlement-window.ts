import { shiftPlainDate } from "~/lib/household-date";

/**
 * Payment lines and statement rows may disagree by posting lag, never more.
 * Two semantics share this width and must stay apart: a payment line carries an
 * instant, a statement row carries only a calendar date. Comparing them as one
 * moves matches near midnight.
 */
export const POSTING_WINDOW_DAYS = 3;
const DAY_MS = 86_400_000;

/** Two instants within the window, to the millisecond. */
export const withinPostingInstantWindow = (a: Date, b: Date): boolean =>
  Math.abs(a.getTime() - b.getTime()) <= POSTING_WINDOW_DAYS * DAY_MS;

/** Two `YYYY-MM-DD` dates within the window, each read as its UTC midnight. */
export const withinPostingDateWindow = (
  a: string,
  b: string,
  days = POSTING_WINDOW_DAYS,
): boolean => Math.abs(Date.parse(a) - Date.parse(b)) <= days * DAY_MS;

const OBSERVED_SETTLED_DAYS = 14;

/** Whether a statement row its bank gave no status is old enough to count as
 * posted. A fresh one may be an authorization, which can settle for less. */
export const isOldObserved = (status: string, day: string | null): boolean =>
  status === "observed" &&
  day !== null &&
  day <
    shiftPlainDate(
      new Date().toISOString().slice(0, 10),
      -OBSERVED_SETTLED_DAYS,
    );

/** Whether a charge is final: its bank posted it, or its row is old enough. */
export const countsAsPosted = (charge: {
  status: string;
  postedDate: string | null;
  transactionDate: string | null;
}): boolean =>
  charge.status === "posted" ||
  isOldObserved(charge.status, charge.postedDate ?? charge.transactionDate);
