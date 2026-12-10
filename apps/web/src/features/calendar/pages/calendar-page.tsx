import type { CalendarSourceKind } from "@cubby/schemas/calendar";
import { useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";

import { listChromePage } from "~/entity/routing/list-page";
import { CalendarConnectDialog } from "~/features/calendar/calendar-connect-dialog";
import { CalendarFilterBar } from "~/features/calendar/calendar-filter-bar";
import { useCalendarMetadata } from "~/features/calendar/calendar-filter-specs";
import { buildCalendarFilters } from "~/features/calendar/calendar-filters";
import { DEFAULT_CALENDAR_PERIOD } from "~/features/calendar/calendar-period";
import { UnifiedCalendar } from "~/features/calendar/unified-calendar";

const route = getRouteApi("/_authenticated/calendar");

export const CalendarPage = listChromePage({
  title: "Calendar",
  layout: "full",
  actions: () => <CalendarConnectDialog />,
  bodyGutter: () => "standard",
  page: CalendarBody,
});

function CalendarBody() {
  const ready = useCalendarMetadata();
  return ready ? <ReadyCalendarBody /> : null;
}

function ReadyCalendarBody() {
  const queryClient = useQueryClient();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // `search` is referentially stable per navigation, and `filters` is a
  // `useMemo` dependency of the query range downstream — building it inline
  // would allocate a fresh object every render and churn the range.
  const filters = useMemo(
    () => buildCalendarFilters(queryClient, search),
    [queryClient, search],
  );
  // Schedule's Show filter offers only its two sources.
  const filterBarSearch = useMemo(() => {
    if (search.period !== "schedule") return search;
    const scheduleKinds = (kinds?: readonly CalendarSourceKind[]) =>
      kinds
        ?.filter((kind) => kind === "task" || kind === "planting")
        .join(",") || undefined;
    return {
      ...search,
      kinds: scheduleKinds(filters.kinds),
      kindsExclude: scheduleKinds(filters.kindsExclude),
    };
  }, [filters, search]);
  // Stable, so `ManifestFilterBar`'s `commit` callback — and the draft effect
  // that depends on it — don't churn every render. `LedgerFilters` gets this
  // for free from its `[table]` dep; the URL-backed bar has to say it.
  const onSearchChange = useCallback(
    (params: Record<string, string | undefined>) =>
      void navigate({
        search: (previous) => ({ ...previous, ...params }),
        replace: true,
      }),
    [navigate],
  );

  return (
    <UnifiedCalendar
      period={search.period ?? DEFAULT_CALENDAR_PERIOD}
      date={search.date}
      day={search.day}
      filters={filters}
      onShowAllKinds={() =>
        onSearchChange({
          kinds: undefined,
          kindsExclude: undefined,
          members: undefined,
          membersExclude: undefined,
        })
      }
      filterBar={
        <CalendarFilterBar
          search={filterBarSearch}
          onSearchChange={onSearchChange}
          mode={search.period === "schedule" ? "schedule" : "calendar"}
        />
      }
      onPeriodChange={(period) =>
        void navigate({
          search: (previous) => ({
            ...previous,
            period: period === DEFAULT_CALENDAR_PERIOD ? undefined : period,
            day: period === "schedule" ? undefined : previous.day,
          }),
          replace: true,
          resetScroll: false,
        })
      }
      onDateChange={(date) =>
        void navigate({
          search: (previous) => ({ ...previous, date }),
          replace: true,
          resetScroll: false,
        })
      }
      onDayChange={(day) =>
        void navigate({
          search: (previous) => ({ ...previous, day }),
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
}
