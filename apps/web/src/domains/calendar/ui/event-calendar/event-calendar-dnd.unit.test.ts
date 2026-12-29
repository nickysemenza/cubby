import { format } from "date-fns";
import { describe, expect, it } from "vite-plus/test";

import {
  type EventCalendarDragData,
  isEventCalendarKeyboardTarget,
  proposeEventCalendarDrop,
} from "./event-calendar-dnd";
import { toZoned } from "./event-calendar-lib";
import type {
  CalendarEvent,
  EventCalendarOccurrence,
  EventCalendarSegment,
} from "./event-calendar-types";

const TIME_ZONE = "America/Los_Angeles";

function segment(
  start: string,
  end: string,
  day: string,
  allDay = false,
): EventCalendarSegment {
  const event: CalendarEvent = {
    id: "event",
    title: "Event",
    start: new Date(start),
    end: new Date(end),
    allDay,
  };
  const occurrence: EventCalendarOccurrence = {
    key: `event::${start}`,
    eventId: event.id,
    event,
    start: event.start,
    end: event.end,
    allDay,
  };
  return {
    occurrence,
    day: new Date(day),
    isStart: true,
    isEnd: true,
    continuesBefore: false,
    continuesAfter: false,
  };
}

function drag(value: EventCalendarSegment): EventCalendarDragData<unknown> {
  return { calendarGesture: true, kind: "move", segment: value };
}

const local = (date: Date) =>
  format(toZoned(date, TIME_ZONE), "yyyy-MM-dd HH:mm");

describe("isEventCalendarKeyboardTarget", () => {
  it("skips the source cell so an arrow reaches the adjacent day", () => {
    const value = segment(
      "2026-07-14T07:00:00.000Z",
      "2026-07-15T07:00:00.000Z",
      "2026-07-14T07:00:00.000Z",
      true,
    );
    const active = drag(value);

    expect(
      isEventCalendarKeyboardTarget(active, {
        calendarDrop: true,
        day: value.day,
        allDay: true,
      }),
    ).toBe(false);
    expect(
      isEventCalendarKeyboardTarget(active, {
        calendarDrop: true,
        day: new Date("2026-07-15T07:00:00.000Z"),
        allDay: true,
      }),
    ).toBe(true);
  });
});

describe("proposeEventCalendarDrop", () => {
  it("preserves local start time and exact duration across spring-forward", () => {
    const value = segment(
      "2026-03-08T22:00:00.000Z",
      "2026-03-08T23:00:00.000Z",
      "2026-03-08T08:00:00.000Z",
    );

    const update = proposeEventCalendarDrop(
      drag(value),
      {
        calendarDrop: true,
        day: new Date("2026-03-09T07:00:00.000Z"),
        allDay: false,
      },
      TIME_ZONE,
    );

    expect(update).not.toBeNull();
    expect(local(update!.start)).toBe("2026-03-09 15:00");
    expect(update!.end.getTime() - update!.start.getTime()).toBe(60 * 60_000);
  });

  it("keeps the exclusive local midnight when a civil day moves onto spring-forward", () => {
    const value = segment(
      "2026-03-07T08:00:00.000Z",
      "2026-03-08T08:00:00.000Z",
      "2026-03-07T08:00:00.000Z",
      true,
    );

    const update = proposeEventCalendarDrop(
      drag(value),
      {
        calendarDrop: true,
        day: new Date("2026-03-08T08:00:00.000Z"),
        allDay: true,
      },
      TIME_ZONE,
    );

    expect(local(update!.start)).toBe("2026-03-08 00:00");
    expect(local(update!.end)).toBe("2026-03-09 00:00");
  });

  it("uses the grabbed segment day instead of re-anchoring a spanning bar", () => {
    const value = segment(
      "2026-03-07T08:00:00.000Z",
      "2026-03-10T07:00:00.000Z",
      "2026-03-08T08:00:00.000Z",
      true,
    );

    const update = proposeEventCalendarDrop(
      drag(value),
      {
        calendarDrop: true,
        day: new Date("2026-03-11T07:00:00.000Z"),
        allDay: true,
      },
      TIME_ZONE,
    );

    expect(local(update!.start)).toBe("2026-03-10 00:00");
  });
});
