import { CALENDAR_SHARED_MEMBER } from "@cubby/schemas/calendar";
import { calendarSourceEntity } from "@cubby/schemas/calendar-kinds";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { CalendarPage } from "#web/route-page/calendar/ui/pages/calendar-page";
import { buildCalendarFilters } from "~/domains/calendar/ui/calendar-filters";
import {
  DEFAULT_CALENDAR_PERIOD,
  isLongCalendarPeriod,
} from "~/domains/calendar/ui/calendar-period";
import {
  calendarRead,
  prefetchCalendarRead,
  visibleCalendarKinds,
} from "~/domains/calendar/ui/calendar-read";
import {
  entityCalendarKinds,
  calendarSearchDefaults,
  calendarSearchSchema,
} from "~/domains/calendar/ui/calendar-search";
import { ensureEntityMetadata } from "~/entity/metadata";
import { matchesMediaQuery } from "~/lib/hooks/use-media-query";
import { householdLocalDate } from "~/lib/household-date";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/calendar")({
  validateSearch: calendarSearchSchema,
  search: { middlewares: [stripSearchParams(calendarSearchDefaults)] },
  // The inspector's day and record and the shade lens change no read.
  loaderDeps: ({
    search: {
      day: _day,
      record: _record,
      shade: _shade,
      yearLayout: _yearLayout,
      scheduleLayout: _scheduleLayout,
      ...read
    },
  }) => read,
  // Ordinary calendar links need no field metadata to begin reading.
  // A source-specific filter, however, must be compiled before any read.
  loader: async ({ context, deps, cause, abortController }) => {
    const metadata = Promise.all(
      entityCalendarKinds.map((kind) =>
        ensureEntityMetadata(context.queryClient, calendarSourceEntity(kind)),
      ),
    );
    // The mounted calendar owns filter and period changes. An extra loader
    // prefetch can outlive a discarded selection or reload a cached layout.
    if (cause === "stay") {
      await metadata;
      return;
    }
    if (Object.keys(deps).some((key) => key.includes("."))) await metadata;
    const today = householdLocalDate();
    const requested = deps.period ?? DEFAULT_CALENDAR_PERIOD;
    const period =
      isLongCalendarPeriod(requested) && matchesMediaQuery("(max-width: 767px)")
        ? "4-weeks"
        : requested;
    const read = calendarRead({
      period,
      scheduleZoom: deps.scheduleZoom,
      anchorDate: deps.date ?? today,
      today,
      filters: buildCalendarFilters(context.queryClient, deps),
    });
    if (
      !abortController.signal.aborted &&
      // Exclusions may hide everyone. Let the mounted page check its roster
      // before starting a read if shared records are also excluded.
      !read.input.membersExclude?.includes(CALENDAR_SHARED_MEMBER) &&
      visibleCalendarKinds(read.input, read.kind === "timeline").length
    )
      void prefetchCalendarRead(context.queryClient, read);
    await metadata;
  },
  component: CalendarPage,
  head: () => ({ meta: [{ title: pageTitle("Calendar") }] }),
});
