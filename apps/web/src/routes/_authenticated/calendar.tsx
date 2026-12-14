import { calendarSourceEntity } from "@cubby/schemas/calendar-kinds";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { ensureEntityMetadata } from "~/entity/metadata";
import { buildCalendarFilters } from "~/features/calendar/calendar-filters";
import { DEFAULT_CALENDAR_PERIOD } from "~/features/calendar/calendar-period";
import {
  calendarRead,
  prefetchCalendarRead,
} from "~/features/calendar/calendar-read";
import {
  entityCalendarKinds,
  calendarSearchDefaults,
  calendarSearchSchema,
} from "~/features/calendar/calendar-search";
import { CalendarPage } from "~/features/calendar/pages/calendar-page";
import { householdLocalDate } from "~/lib/household-date";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/calendar")({
  beforeLoad: async ({ context }) => {
    await Promise.all(
      entityCalendarKinds.map((kind) =>
        ensureEntityMetadata(context.queryClient, calendarSourceEntity(kind)),
      ),
    );
  },
  validateSearch: calendarSearchSchema,
  search: { middlewares: [stripSearchParams(calendarSearchDefaults)] },
  // The inspector's day and record and the shade lens change no read.
  loaderDeps: ({
    search: {
      day: _day,
      record: _record,
      shade: _shade,
      yearLayout: _yearLayout,
      ...read
    },
  }) => read,
  // Starts the page's one read; the component's query picks it up. A phone
  // showing a long period reads its month instead, from the component.
  loader: ({ context, deps }) => {
    const today = householdLocalDate();
    void prefetchCalendarRead(
      context.queryClient,
      calendarRead({
        period: deps.period ?? DEFAULT_CALENDAR_PERIOD,
        anchorDate: deps.date ?? today,
        today,
        filters: buildCalendarFilters(context.queryClient, deps),
      }),
    );
  },
  component: CalendarPage,
  head: () => ({ meta: [{ title: pageTitle("Calendar") }] }),
});
