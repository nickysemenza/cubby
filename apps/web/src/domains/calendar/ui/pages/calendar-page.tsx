import {
  CALENDAR_SHARED_MEMBER,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { includeExcludeValues } from "@cubby/schemas/filter-sentinel-fields";
import { useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { CalendarConnectDialog } from "~/domains/calendar/ui/calendar-connect-dialog";
import { CalendarFilterBar } from "~/domains/calendar/ui/calendar-filter-bar";
import { useCalendarMetadata } from "~/domains/calendar/ui/calendar-filter-specs";
import { buildCalendarFilters } from "~/domains/calendar/ui/calendar-filters";
import { defaultCalendarPeriod } from "~/domains/calendar/ui/calendar-period";
import {
  formatCalendarRecord,
  parseCalendarRecord,
} from "~/domains/calendar/ui/calendar-search";
import {
  type CalendarSelection,
  UnifiedCalendar,
} from "~/domains/calendar/ui/unified-calendar";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { listChromePage } from "~/entity/routing/list-page";
import { useIsMobile } from "~/lib/hooks/use-mobile";

const route = getRouteApi("/_authenticated/calendar");

export const CalendarPage = listChromePage({
  title: "Calendar",
  layout: "full",
  bodyGutter: () => "standard",
  page: CalendarBody,
});

function CalendarBody() {
  const ready = useCalendarMetadata();
  return ready ? <ReadyCalendarBody /> : null;
}

function ReadyCalendarBody() {
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const defaultPeriod = defaultCalendarPeriod(isMobile);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const filterSearch = route.useSearch({
    select: ({
      scheduleLayout: _layout,
      scheduleZoom: _zoom,
      date: _date,
      day: _day,
      record: _record,
      shade: _shade,
      yearLayout: _yearLayout,
      ...params
    }) => params,
    structuralSharing: true,
  });
  const filters = useMemo(
    () => buildCalendarFilters(queryClient, filterSearch),
    [queryClient, filterSearch],
  );
  const members = useCachedHouseholdMembers();
  const nobody =
    members.length > 0 &&
    includeExcludeValues(
      [...members.map((member) => member.shortcode), CALENDAR_SHARED_MEMBER],
      filters.members,
      filters.membersExclude,
    ).length === 0;
  // Show both switches as off when an inherited filter only names other sources.
  const filterBarSearch = useMemo(() => {
    if (search.period !== "schedule") return search;
    const scheduleKinds = (kinds?: readonly CalendarSourceKind[]) =>
      kinds
        ?.filter((kind) => kind === "task" || kind === "planting")
        .join(",") || undefined;
    return {
      ...search,
      kinds: scheduleKinds(filters.kinds),
      kindsExclude:
        filters.kinds && !scheduleKinds(filters.kinds)
          ? "task,planting"
          : scheduleKinds(filters.kindsExclude),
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
        resetScroll: false,
      }),
    [navigate],
  );

  const onFilterChange = useCallback(
    (params: Record<string, string | undefined>) => {
      if (!("kinds" in params || "kindsExclude" in params))
        return onSearchChange(params);
      if (search.period !== "schedule")
        return onSearchChange({
          ...params,
          scheduleKinds: undefined,
          scheduleKindsExclude: undefined,
        });
      const { kinds, kindsExclude, ...rest } = params;
      onSearchChange({
        ...rest,
        scheduleKinds: kinds ?? (kindsExclude ? undefined : "task,planting"),
        scheduleKindsExclude: kindsExclude,
      });
    },
    [onSearchChange, search.period],
  );
  const selection = useMemo<CalendarSelection>(
    () => ({ day: search.day, record: parseCalendarRecord(search.record) }),
    [search.day, search.record],
  );
  // One navigation per change, merged into the latest URL, so a day and its
  // record land together.
  const onSelectionChange = useCallback(
    (patch: CalendarSelection) =>
      void navigate({
        search: (previous) => ({
          ...previous,
          ...("day" in patch ? { day: patch.day } : {}),
          ...("record" in patch
            ? {
                record: patch.record
                  ? formatCalendarRecord(patch.record)
                  : undefined,
              }
            : {}),
        }),
        replace: true,
        resetScroll: false,
      }),
    [navigate],
  );
  const [connectOpen, setConnectOpen] = useState(false);

  return (
    <>
      <UnifiedCalendar
        schedule={{
          zoom: search.scheduleZoom ?? "day",
          layout: search.scheduleLayout ?? "packed",
          onZoomChange: (zoom) =>
            void navigate({
              search: (previous) => ({
                ...previous,
                scheduleZoom: zoom === "day" ? undefined : zoom,
              }),
              resetScroll: false,
            }),
          onLayoutChange: (layout) =>
            void navigate({
              search: (previous) => ({
                ...previous,
                scheduleLayout: layout === "packed" ? undefined : layout,
              }),
              resetScroll: false,
            }),
        }}
        onShowEveryone={
          nobody
            ? () =>
                onSearchChange({
                  members: undefined,
                  membersExclude: undefined,
                })
            : undefined
        }
        period={search.period}
        date={search.date}
        selection={selection}
        onSelectionChange={onSelectionChange}
        shade={search.shade}
        yearLayout={search.yearLayout}
        onYearLayoutChange={(layout) =>
          onSearchChange({
            yearLayout: layout === "weeks" ? undefined : layout,
          })
        }
        googleOptions={{
          includes: filters.calendars,
          onShowCalendars: () =>
            onSearchChange({
              calendars: undefined,
              calendarsExclude: undefined,
            }),
          onResetTimed:
            search.timed === undefined
              ? undefined
              : () => onSearchChange({ timed: undefined }),
          excludes: filters.calendarsExclude ?? [],
          showEventFilters: search.period !== "schedule",
          hideRecurring: filters.includeRecurring === false,
          onExclusionChange: (id, excluded) => {
            const next = new Set(filters.calendarsExclude);
            if (excluded) next.add(id);
            else next.delete(id);
            onSearchChange({
              calendars:
                !excluded && filters.calendars
                  ? [...new Set([...filters.calendars, id])].join(",")
                  : search.calendars,
              calendarsExclude: [...next].join(",") || undefined,
            });
          },
          onTimedChange: (timed) =>
            onSearchChange({
              timed:
                timed === (search.period !== "year")
                  ? undefined
                  : timed
                    ? "1"
                    : "0",
            }),
          onRecurringChange: (hide) =>
            onSearchChange({ hideRecurring: hide ? "1" : undefined }),
          onManage: () => setConnectOpen(true),
        }}
        onShadeChange={(shade) =>
          void navigate({
            search: (previous) => ({
              ...previous,
              shade: shade === "events" ? undefined : shade,
            }),
            replace: true,
            resetScroll: false,
          })
        }
        onPeriodDateChange={(period, date) =>
          void navigate({
            search: (previous) => ({
              ...previous,
              period: period === defaultPeriod ? undefined : period,
              date,
            }),
            replace: true,
            resetScroll: false,
          })
        }
        filters={filters}
        onShowAllKinds={() =>
          onFilterChange({ kinds: undefined, kindsExclude: undefined })
        }
        onShowAllOrders={
          filters.orders === "mine"
            ? () => onSearchChange({ orders: "everyone" })
            : undefined
        }
        filterBar={({ kindCounts }) => (
          <CalendarFilterBar
            search={filterBarSearch}
            onSearchChange={onFilterChange}
            mode={search.period === "schedule" ? "schedule" : "calendar"}
            memberFilterActive={Boolean(
              filters.members?.length || filters.membersExclude?.length,
            )}
            kindCounts={kindCounts}
          />
        )}
        onPeriodChange={(period) =>
          void navigate({
            search: (previous) => ({
              ...previous,
              period: period === defaultPeriod ? undefined : period,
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
      />
      <CalendarConnectDialog open={connectOpen} onOpenChange={setConnectOpen} />
    </>
  );
}
