import { TZDate } from "@date-fns/tz";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EventCalendarGrid } from "./event-calendar";
import type { CalendarEvent } from "./event-calendar-types";

const zone = "America/Los_Angeles";
const day = (date: number) => new TZDate(2026, 6, date, 0, 0, 0, zone);

const renderFortnight = (events: CalendarEvent[]) =>
  render(
    <EventCalendarGrid
      period="fortnight"
      events={events}
      // A Wednesday: the grid still starts on its Sunday.
      date={day(8)}
      timeZone={zone}
      renderEvent={({ occurrence }) => occurrence.event.title}
      onEventsChange={() => undefined}
    />,
  );

describe("EventCalendarMonthView", () => {
  it("paints fourteen week-aligned cells for a fortnight", () => {
    const { container } = renderFortnight([]);

    expect(
      container.querySelectorAll('[data-slot="event-calendar-month-cell"]'),
    ).toHaveLength(14);
    // Active === visible, so nothing is dimmed as an outside day.
    expect(
      container.querySelectorAll(
        '[data-slot="event-calendar-month-cell"][data-outside]',
      ),
    ).toHaveLength(0);
    expect(
      container.querySelector('[data-slot="event-calendar-month-view"]'),
    ).toHaveAttribute("data-view", "fortnight");
  });
});
