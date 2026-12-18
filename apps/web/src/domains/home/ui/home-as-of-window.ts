import {
  householdDaysFromNow,
  householdLocalDate,
  shiftPlainDateMonths,
} from "~/lib/household-date";

const PRIOR_MONTHS = 6;

export interface HomeAsOfWindow {
  meals: { from: string; to: string };
  spend: {
    months: string[];
    filters: { dateFrom: string; dateTo: string };
  };
}

/** Share the same household-local date window between the loader and Today.
 * Read the six comparison months plus this month, including commitments. */
export function getHomeAsOfWindow(now: Date = new Date()): HomeAsOfWindow {
  const today = householdLocalDate(now);
  const first = today.slice(0, 7) + "-01";
  const months = Array.from({ length: PRIOR_MONTHS + 1 }, (_, i) =>
    shiftPlainDateMonths(first, i - PRIOR_MONTHS).slice(0, 7),
  );
  return {
    meals: { from: today, to: householdDaysFromNow(6, now) },
    spend: {
      months,
      filters: {
        dateFrom: months[0] + "-01",
        dateTo: today,
      },
    },
  };
}
