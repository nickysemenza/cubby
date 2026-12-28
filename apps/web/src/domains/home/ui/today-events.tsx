import type { CalendarEventItem } from "@cubby/schemas/calendar";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useState } from "react";

import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  compactEventTime,
} from "~/domains/calendar/ui/calendar-event-style";
import { formatCalendarRecord } from "~/domains/calendar/ui/calendar-search";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { shiftPlainDate } from "~/lib/household-date";

import { HomeCard } from "./home-list";

export function TodayEvents({ day }: { day: string }) {
  const { data } = useQuery(
    calendar.range.queryOptions({
      startDate: day,
      endDateExclusive: shiftPlainDate(day, 1),
      kinds: ["event"],
    }),
  );
  const [now, setNow] = useState<number>();
  const hasEvents = Boolean(data?.items.length);
  useEffect(() => {
    if (!hasEvents) return;
    const tick = () => setNow(Date.now());
    tick();
    const interval = window.setInterval(tick, 60_000);
    return () => window.clearInterval(interval);
  }, [hasEvents]);

  const items =
    data?.items.filter(
      (item): item is CalendarEventItem => item.kind === "event",
    ) ?? [];
  const allDay = items.filter((item) => item.allDay);
  const timed = items
    .flatMap((item) => {
      if (item.allDay || !item.startAt) return [];
      const start = Date.parse(item.startAt);
      const end = item.endAt ? Date.parse(item.endAt) : start;
      if (now !== undefined && end <= now) return [];
      return [{ item, start, ongoing: now !== undefined && start <= now }];
    })
    .sort((a, b) => Number(b.ongoing) - Number(a.ongoing) || a.start - b.start);
  if (!allDay.length && !timed.length) return null;

  return (
    <HomeCard>
      <ul
        aria-label="Today's calendar events"
        className="flex flex-col gap-1 p-2"
      >
        {timed.map(({ item, ongoing }) => (
          <EventRow key={item.id} day={day} item={item} ongoing={ongoing} />
        ))}
        {allDay.map((item) => (
          <EventRow key={item.id} day={day} item={item} />
        ))}
      </ul>
    </HomeCard>
  );
}

function EventRow({
  day,
  item,
  ongoing = false,
}: {
  day: string;
  item: CalendarEventItem;
  ongoing?: boolean;
}) {
  const when = item.allDay
    ? "All day"
    : item.startAt
      ? compactEventTime(item.startAt)
      : "";
  const label = [
    ongoing ? "In progress" : null,
    calendarEventLabel(item),
    item.location,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <li>
      <Link
        to="/calendar"
        search={{ date: day, day, record: formatCalendarRecord(item) }}
        className={cn(
          calendarEventClass,
          "flex min-h-9 items-baseline gap-2 rounded-sm py-1.5 pr-2 text-xs hover:underline",
        )}
        style={calendarEventStyle(item)}
        title={label}
        aria-label={label}
      >
        <span className="min-w-12 shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
          {when}
        </span>
        <span className="min-w-0 flex-1">
          <span className="font-medium">
            {item.recurring && <span aria-hidden>↻ </span>}
            {item.title}
          </span>
          {item.location && (
            <span className="ms-1.5 text-muted-foreground">
              {item.location}
            </span>
          )}
        </span>
        {ongoing && (
          <span className="shrink-0 text-xs text-muted-foreground">Now</span>
        )}
      </Link>
    </li>
  );
}
