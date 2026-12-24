import { calendarSourceMatches } from "@cubby/schemas/calendar";
import type {
  CalendarRangeInput,
  CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import { hashKey, type QueryClient } from "@tanstack/react-query";

import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { shiftPlainDate } from "~/lib/household-date";
import { formatPlainDate } from "~/lib/plain-date";

import type { CalendarFilters } from "./calendar-filters";
import {
  getCalendarPeriodRange,
  isLongCalendarPeriod,
  type ScheduleZoom,
  householdCalendarDate,
  type CalendarViewPeriod,
} from "./calendar-period";
import { calendarKinds } from "./calendar-search";

/** The one read a calendar period makes; the route loader and the page share it. */
type CalendarRead = {
  kind: "range" | "timeline" | "overview";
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
  scheduleZoom,
}: {
  period: CalendarViewPeriod;
  anchorDate: string;
  /** The household's today, as a plain date. */
  today: string;
  filters?: CalendarFilters;
  lockedKinds?: CalendarSourceKind[];
  scheduleZoom?: ScheduleZoom;
}): CalendarRead {
  const range = getCalendarPeriodRange(
    householdCalendarDate(anchorDate),
    period,
    scheduleZoom,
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
  const orders =
    !lockedKinds && !members.members && !members.membersExclude
      ? filters?.orders
      : undefined;
  if (period === "schedule") {
    // Schedule's server read evaluates its two sources against the same
    // kind sides, so a Show filter naming neither is an empty Schedule.
    return {
      kind: "timeline",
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
  const includesEvents = calendarSourceMatches("event", {
    ...kinds,
    filters: filters?.filters,
  });
  const startDate = formatPlainDate(range.visibleStart);
  // Week draws the next week compact below it, so it reads both; its totals
  // and actions stay on the one week.
  const endDateExclusive =
    period === "week"
      ? shiftPlainDate(formatPlainDate(range.visibleEnd), 7)
      : formatPlainDate(range.visibleEnd);
  return {
    kind: isLongCalendarPeriod(period) ? "overview" : "range",
    input: {
      startDate,
      endDateExclusive,
      ...(startDate <= today && today < endDateExclusive
        ? { rollForwardTo: today }
        : {}),
      filters: filters?.filters,
      ...kinds,
      ...members,
      ...(orders ? { orders } : {}),
      ...(includesEvents && {
        calendars: filters?.calendars,
        calendarsExclude: filters?.calendarsExclude,
        includeTimed:
          filters?.includeTimed ?? (period === "year" ? false : undefined),
        includeRecurring: filters?.includeRecurring,
      }),
    },
  };
}

const nonEmpty = <T>(values: readonly T[]): [T, ...T[]] | undefined =>
  values.length ? [values[0]!, ...values.slice(1)] : undefined;

export function visibleCalendarKinds(
  input: CalendarRangeInput,
  schedule: boolean,
) {
  return includeExcludeValues(
    calendarKinds,
    input.kinds,
    input.kindsExclude,
  ).filter((kind) => !schedule || kind === "task" || kind === "planting");
}

// Filter bursts otherwise retain every rich day envelope for five minutes.
export function desktopRangeOptions(input: CalendarRangeInput) {
  return { ...calendar.range.queryOptions(input), gcTime: 60_000 };
}

function prefetchCalendarRead(queryClient: QueryClient, read: CalendarRead) {
  switch (read.kind) {
    case "timeline":
      return queryClient.prefetchQuery(
        calendar.timeline.queryOptions(read.input),
      );
    case "overview":
      return queryClient.prefetchQuery(
        calendar.overview.queryOptions(read.input),
      );
    case "range":
      return queryClient.prefetchQuery(desktopRangeOptions(read.input));
  }
}

/** The read's query scope; a new scope mounts a fresh loading boundary. */
const calendarReadKey = (read: CalendarRead) =>
  hashKey(calendar[read.kind].queryKey(read.input));

export { calendarRead, calendarReadKey, prefetchCalendarRead };
export type { CalendarRead };
