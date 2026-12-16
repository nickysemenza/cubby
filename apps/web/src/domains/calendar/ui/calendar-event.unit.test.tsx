import type { CalendarEventItem } from "@cubby/schemas/calendar";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CalendarDayEntryList,
  useCalendarEntryExpansion,
} from "~/domains/calendar/ui/calendar-day-entry";
import { CalendarRecordInspector } from "~/domains/calendar/ui/calendar-inspector";

const event: CalendarEventItem = {
  kind: "event",
  id: "example-occurrence",
  title: "Neighborhood meeting",
  startDate: "2026-12-14",
  endDateExclusive: "2026-12-15",
  interaction: "read-only",
  allDay: false,
  recurring: true,
  startAt: "2026-12-15T02:30:00Z",
  endAt: "2026-12-15T03:30:00Z",
  timeZone: null,
  location: "Community room",
  htmlLink: "https://calendar.google.com/calendar/event?eid=example",
  calendars: [
    {
      id: "neighborhood",
      name: "Neighborhood",
      color: "#aabbcc",
      memberId: null,
    },
    { id: "household", name: "Household", color: "invalid", memberId: null },
  ],
  memberIds: [],
  shared: true,
};

afterEach(cleanup);

describe("Google Calendar events", () => {
  it("opens a read-only day entry with both calendar names and a time prefix", () => {
    const onOpen = vi.fn();
    function DayEntries() {
      return (
        <CalendarDayEntryList
          items={[event]}
          today={event.startDate}
          expansion={useCalendarEntryExpansion()}
          onOpen={onOpen}
        />
      );
    }
    render(<DayEntries />);

    const button = screen.getByRole("button", {
      name: "Neighborhood meeting, 6:30 PM, Recurring, Neighborhood, Household",
    });
    expect(button.textContent).toContain("6:30p ↻ Neighborhood meeting");
    expect(button.style.getPropertyValue("--google-event-stripe")).toBe(
      "linear-gradient(to bottom, #aabbcc 0% 50%, #4285f4 50% 100%)",
    );
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledWith(event);
  });

  it("shows event details and the safe external link without editing controls", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CalendarRecordInspector
          record={{ kind: "event", id: event.id }}
          event={event}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/6:30 PM – 7:30 PM/)).toBeTruthy();
    expect(screen.getByText("Community room")).toBeTruthy();
    expect(screen.getByText("Household · Shared")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Open in Google Calendar/ });
    expect(link.getAttribute("href")).toBe(event.htmlLink);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryByRole("button", { name: /edit/i })).toBeNull();
  });
});
