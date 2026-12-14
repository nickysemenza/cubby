import type {
  CalendarRangeInput,
  CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { hashKey, type QueryClient } from "@tanstack/react-query";

import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { shiftPlainDate } from "~/lib/household-date";
import { formatPlainDate } from "~/lib/plain-date";

import type { CalendarFilters } from "./calendar-filters";
import {
  getCalendarPeriodRange,
  householdCalendarDate,
  type CalendarViewPeriod,
} from "./calendar-period";

/** The one read a calendar period makes; the route loader and the page share it. */
type CalendarRead = {
  kind: "range" | "schedule";
  input: CalendarRangeInput;
};

/**
 * Grids read the days they paint (Week paints the next week too); Schedule reads the period's own days and only
 * its task and planting sources. A range that holds `today` asks the server to
 * roll late open Tasks and unpaid planned Expenses forward onto it.
 */
function calendarRead({
  period,
  anchorDate,
  today,
  filters,
  lockedKinds,
}: {
  period: CalendarViewPeriod;
  anchorDate: string;
  /** The household's today, as a plain date. */
  today: string;
  filters?: CalendarFilters;
  lockedKinds?: CalendarSourceKind[];
}): CalendarRead {
  const range = getCalendarPeriodRange(
    householdCalendarDate(anchorDate),
    period,
  );
  // An embedded calendar's pinned kinds are its whole scope: the page's
  // Show filter neither widens nor narrows it.
  const kinds = lockedKinds
    ? { kinds: nonEmpty(lockedKinds) }
    : { kinds: filters?.kinds, kindsExclude: filters?.kindsExclude };
  const members = {
    members: filters?.members,
    membersExclude: filters?.membersExclude,
  };
  if (period === "schedule") {
    // Schedule's server read evaluates its two sources against the same
    // kind sides, so a Show filter naming neither is an empty Schedule.
    return {
      kind: "schedule",
      input: {
        startDate: formatPlainDate(range.activeStart),
        endDateExclusive: formatPlainDate(range.activeEnd),
        ...kinds,
        ...members,
        filters: {
          task: filters?.filters?.task,
          planting: filters?.filters?.planting,
        },
      },
    };
  }
  const startDate = formatPlainDate(range.visibleStart);
  // Week draws the next week compact below it, so it reads both; its totals
  // and actions stay on the one week.
  const endDateExclusive =
    period === "week"
      ? shiftPlainDate(formatPlainDate(range.visibleEnd), 7)
      : formatPlainDate(range.visibleEnd);
  return {
    kind: "range",
    input: {
      startDate,
      endDateExclusive,
      ...(startDate <= today && today < endDateExclusive
        ? { rollForwardTo: today }
        : {}),
      filters: filters?.filters,
      ...kinds,
      ...members,
      calendars: filters?.calendars,
      calendarsExclude: filters?.calendarsExclude,
      includeTimed:
        filters?.includeTimed ?? (period === "year" ? false : undefined),
      includeRecurring: filters?.includeRecurring,
    },
  };
}

const nonEmpty = <T>(values: readonly T[]): [T, ...T[]] | undefined =>
  values.length ? [values[0]!, ...values.slice(1)] : undefined;

function prefetchCalendarRead(queryClient: QueryClient, read: CalendarRead) {
  return read.kind === "schedule"
    ? queryClient.prefetchQuery(calendar.schedule.queryOptions(read.input))
    : queryClient.prefetchQuery(calendar.range.queryOptions(read.input));
}

/** The read's query scope; a new scope mounts a fresh loading boundary. */
const calendarReadKey = (read: CalendarRead) =>
  hashKey(calendar[read.kind].queryKey(read.input));

export { calendarRead, calendarReadKey, prefetchCalendarRead };
export type { CalendarRead };
