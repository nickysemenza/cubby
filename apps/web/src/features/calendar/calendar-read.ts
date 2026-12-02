import type {
  CalendarRangeInput,
  CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { hashKey, type QueryClient } from "@tanstack/react-query";

import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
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
 * Grids read the days they paint; Schedule reads the period's own days and only
 * its task and planting sources.
 */
function calendarRead({
  period,
  anchorDate,
  filters,
  lockedKinds,
}: {
  period: CalendarViewPeriod;
  anchorDate: string;
  filters?: CalendarFilters;
  lockedKinds?: CalendarSourceKind[];
}): CalendarRead {
  const range = getCalendarPeriodRange(
    householdCalendarDate(anchorDate),
    period,
  );
  if (period === "schedule") {
    const selectedKinds = (lockedKinds ?? filters?.kinds)?.filter(
      (kind) => kind === "task" || kind === "planting",
    );
    const input: CalendarRangeInput = {
      startDate: formatPlainDate(range.activeStart),
      endDateExclusive: formatPlainDate(range.activeEnd),
      filters: {
        task: filters?.filters?.task,
        planting: filters?.filters?.planting,
      },
    };
    if (selectedKinds?.length) {
      input.kinds = [selectedKinds[0]!, ...selectedKinds.slice(1)];
    }
    return { kind: "schedule", input };
  }
  return {
    kind: "range",
    input: {
      startDate: formatPlainDate(range.visibleStart),
      endDateExclusive: formatPlainDate(range.visibleEnd),
      ...filters,
      ...(lockedKinds ? { kinds: lockedKinds } : {}),
    },
  };
}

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
