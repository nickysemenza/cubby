import type { CalendarSourceKind } from "@cubby/schemas/calendar";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { listChromePage } from "~/entity/routing/list-page";
import { CalendarConnectDialog } from "~/features/calendar/calendar-connect-dialog";
import { CalendarFilterBar } from "~/features/calendar/calendar-filter-bar";
import { useCalendarMetadata } from "~/features/calendar/calendar-filter-specs";
import { buildCalendarFilters } from "~/features/calendar/calendar-filters";
import { DEFAULT_CALENDAR_PERIOD } from "~/features/calendar/calendar-period";
import {
  formatCalendarRecord,
  parseCalendarRecord,
} from "~/features/calendar/calendar-search";
import {
  type CalendarSelection,
  UnifiedCalendar,
} from "~/features/calendar/unified-calendar";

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
        period={search.period ?? DEFAULT_CALENDAR_PERIOD}
        date={search.date}
        selection={selection}
        onSelectionChange={onSelectionChange}
        shade={search.shade}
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
              period: period === DEFAULT_CALENDAR_PERIOD ? undefined : period,
              date,
            }),
            replace: true,
            resetScroll: false,
          })
        }
        filters={filters}
        onShowAllKinds={() =>
          onSearchChange({
            kinds: undefined,
            kindsExclude: undefined,
            members: undefined,
            membersExclude: undefined,
          })
        }
        filterBar={({ kindCounts }) => (
          <CalendarFilterBar
            search={filterBarSearch}
            onSearchChange={onSearchChange}
            mode={search.period === "schedule" ? "schedule" : "calendar"}
            kindCounts={kindCounts}
          />
        )}
        menuItems={() => [
          {
            key: "connect",
            label: "Connect Calendar…",
            icon: ArrowsClockwiseIcon,
            onSelect: () => setConnectOpen(true),
          },
        ]}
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
      />
      <CalendarConnectDialog open={connectOpen} onOpenChange={setConnectOpen} />
    </>
  );
}
