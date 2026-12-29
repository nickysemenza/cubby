import {
  type CalendarRangeInput,
  calendarDetailInput,
  calendarRangeInput,
} from "@cubby/schemas/calendar";
import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { rereadQueries } from "~/integrations/tanstack-query/operation-cache";
import { isOperationQueryKey } from "~/integrations/tanstack-query/operation-catalog";
import { householdLocalDate } from "~/lib/household-date";
import { subscribeHouseholdToday } from "~/lib/use-household-today";

/** The window as `calendarRead` asks for it on `today`. */
function windowOn(
  { rollForwardTo: _rolled, ...window }: CalendarRangeInput,
  today: string,
): CalendarRangeInput {
  return window.startDate <= today && today < window.endDateExclusive
    ? { ...window, rollForwardTo: today }
    : window;
}

/** A cached calendar read whose answer depends on the household's today. */
function dayRead(queryKey: QueryKey, today: string) {
  if (!isOperationQueryKey(queryKey)) return null;
  const { input } = queryKey[2];
  switch (queryKey[1]) {
    case "calendar.range":
    case "calendar.overview": {
      const window = calendarRangeInput.safeParse(input).data;
      if (!window) return null;
      const next = windowOn(window, today);
      // An overview has no card words; only its roll-forward day dates it.
      if (queryKey[1] === "calendar.overview")
        return window.rollForwardTo
          ? {
              rolledTo: window.rollForwardTo,
              nextKey: calendar.overview.queryKey(next),
            }
          : null;
      return {
        rolledTo: window.rollForwardTo,
        nextKey: calendar.range.queryKey(next),
      };
    }
    case "calendar.detail": {
      const detail = calendarDetailInput.safeParse(input).data;
      if (!detail) return null;
      return {
        rolledTo: detail.parent.rollForwardTo,
        nextKey: calendar.detail.queryKey({
          ...detail,
          parent: windowOn(detail.parent, today),
        }),
      };
    }
    default:
      return null;
  }
}

/**
 * Re-reads every cached calendar window last read on another household day: the
 * server words cards ("Due tomorrow", "Late") and rolls late items on that day.
 * A window holding today is keyed by it, so its last good answer is first
 * carried to today's key. The grid keeps showing that answer while the new read
 * runs, fails, or waits for a connection.
 */
export function refreshCalendarDay(queryClient: QueryClient, today: string) {
  const readOnAnotherDay = (query: Query) =>
    query.state.data !== undefined &&
    householdLocalDate(new Date(query.state.dataUpdatedAt)) !== today;
  const cache = queryClient.getQueryCache();
  for (const query of cache.findAll({ predicate: readOnAnotherDay })) {
    const read = dayRead(query.queryKey, today);
    if (
      !read ||
      hashKey(read.nextKey) === query.queryHash ||
      (queryClient.getQueryState(read.nextKey)?.dataUpdatedAt ?? -1) >=
        query.state.dataUpdatedAt
    )
      continue;
    queryClient.setQueryData(read.nextKey, query.state.data, {
      updatedAt: query.state.dataUpdatedAt,
    });
  }
  return rereadQueries(queryClient, (query) => {
    if (query.state.fetchStatus !== "idle" || !readOnAnotherDay(query))
      return false;
    const read = dayRead(query.queryKey, today);
    // A window rolled onto an earlier day is replaced by today's, not re-read.
    return (
      read !== null && (read.rolledTo === undefined || read.rolledTo === today)
    );
  });
}

/** Refreshes calendar reads at household midnight and whenever the page resumes. */
export function useCalendarDayRefresh() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const refresh = () =>
      void refreshCalendarDay(queryClient, householdLocalDate());
    refresh();
    const unsubscribe = subscribeHouseholdToday(refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [queryClient]);
}
