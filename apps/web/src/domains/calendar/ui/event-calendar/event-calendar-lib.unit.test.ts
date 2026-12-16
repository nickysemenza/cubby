import { TZDate } from "@date-fns/tz";
import { differenceInCalendarDays } from "date-fns";
import { describe, expect, it } from "vite-plus/test";

import {
  buildEventIndex,
  compactWeekBars,
  fitAdaptiveWeeks,
  getDayKey,
  getViewDateRange,
  toZoned,
} from "~/domains/calendar/ui/event-calendar/event-calendar-lib";
import type { CalendarEvent } from "~/domains/calendar/ui/event-calendar/event-calendar-types";

describe("week row span lanes", () => {
  const zone = "America/Los_Angeles";
  // Sunday Mar 1 2026 through Saturday Mar 14: two week rows, DST on Mar 8.
  const range = {
    start: new Date("2026-03-01T08:00:00.000Z"),
    end: new Date("2026-03-15T07:00:00.000Z"),
  };
  const day = (date: string) =>
    new TZDate(
      Number(date.slice(0, 4)),
      Number(date.slice(5, 7)) - 1,
      Number(date.slice(8, 10)),
      zone,
    );
  const span = (
    id: string,
    start: string,
    end: string,
    priority = 0,
  ): CalendarEvent => ({
    id,
    title: id,
    start: day(start),
    end: day(end),
    allDay: true,
    priority,
  });
  const rows = (events: CalendarEvent[]) =>
    buildEventIndex(events, range, { timeZone: zone, weekStartsOn: 0 })
      .weekRows;

  it("breaks a span at the row edge and marks where it continues", () => {
    const [first, second] = rows([span("trip", "2026-03-06", "2026-03-10")]);
    expect(first?.bars[0]).toMatchObject({
      colStart: 5,
      colSpan: 2,
      lane: 0,
      continuesBefore: false,
      continuesAfter: true,
    });
    // Across spring-forward the second row still starts on Sunday's column.
    expect(second?.bars[0]).toMatchObject({
      colStart: 0,
      colSpan: 2,
      continuesBefore: true,
      continuesAfter: false,
    });
  });

  it("caps each row at three lanes and counts the rest as hidden", () => {
    const [row] = rows([
      span("a", "2026-03-01", "2026-03-05", 100),
      span("b", "2026-03-01", "2026-03-05", 100),
      span("c", "2026-03-02", "2026-03-04", 50),
      span("d", "2026-03-02", "2026-03-04", 10),
      span("e", "2026-03-05", "2026-03-07", 10),
    ]);
    expect(row?.lanes).toBe(3);
    expect(row?.hiddenSpans).toBe(1);
    expect(row?.bars.map((bar) => bar.occurrence.eventId).sort()).toEqual([
      "a",
      "b",
      "c",
      "e",
    ]);
  });

  it("keeps starts and ends ahead of carryovers and counts each hidden occurrence once", () => {
    const [, middle] = rows([
      span("carryover", "2026-03-01", "2026-03-16", 100),
      span("ending", "2026-03-04", "2026-03-10"),
      span("starting", "2026-03-12", "2026-03-15"),
      span("overlap", "2026-03-12", "2026-03-16", -1),
    ]);
    const spans = middle!.spans;
    const layout = compactWeekBars([...spans, spans[0]!], 7);
    expect(layout.bars.map((bar) => bar.occurrence.eventId).sort()).toEqual([
      "ending",
      "starting",
    ]);
    expect(layout.hidden.map((bar) => bar.occurrence.eventId).sort()).toEqual([
      "carryover",
      "overlap",
    ]);
    expect(layout.spans).toHaveLength(4);
    expect(layout.lanes).toBe(1);
  });

  it("lets a one-column bar's label spill into a free cell after it", () => {
    const [first, second] = rows([
      span("weekend", "2026-03-07", "2026-03-09"),
      span("monday", "2026-03-09", "2026-03-11"),
    ]);
    // Saturday is the row's last column: nothing to spill into.
    expect(first?.bars[0]).toMatchObject({ colSpan: 1, labelSpan: 1 });
    const bars = new Map(
      second?.bars.map((bar) => [bar.occurrence.eventId, bar]),
    );
    // Monday's bar shares the lane, so Sunday's label cannot spill.
    expect(bars.get("weekend")).toMatchObject({
      colStart: 0,
      colSpan: 1,
      lane: 0,
      labelSpan: 1,
    });
    expect(
      rows([span("weekend", "2026-03-07", "2026-03-09")])[1]?.bars[0],
    ).toMatchObject({ colSpan: 1, labelSpan: 2 });
  });
});

describe("adaptive week height budget", () => {
  const weeks = Array.from({ length: 5 }, () => ({
    days: [
      { records: 8, extras: 0 },
      { records: 0, extras: 1 },
    ],
    rail: 0,
    spanLines: 0,
    disclosure: true,
    boundaryLine: true,
  }));

  it("protects a daily title even when six weeks exceed the viewport", () => {
    expect(fitAdaptiveWeeks([...weeks, weeks[0]!], 350)).toEqual(
      Array.from({ length: 6 }, () => ({ lines: 1, showBoundary: false })),
    );
  });

  it("accounts for gutters and controls before adding titles and boundary bars", () => {
    const [withRail, withControls] = fitAdaptiveWeeks(
      [
        { ...weeks[0]!, rail: 80 },
        { ...weeks[1]!, days: [{ records: 8, extras: 2 }] },
      ],
      232,
    );
    expect(withRail).toEqual({ lines: 2, showBoundary: false });
    expect(withControls).toEqual({ lines: 2, showBoundary: false });
  });

  it("uses spare space for a second title and a boundary lane on every row", () => {
    expect(fitAdaptiveWeeks(weeks, 550)).toEqual(
      Array.from({ length: 5 }, () => ({ lines: 2, showBoundary: true })),
    );
  });
});

describe("buildEventIndex month boundaries", () => {
  const range = {
    start: new Date("2026-03-01T08:00:00.000Z"),
    end: new Date("2026-04-01T07:00:00.000Z"),
  };
  const index = (events: CalendarEvent[]) =>
    buildEventIndex(events, range, {
      timeZone: "America/Los_Angeles",
      weekStartsOn: 0,
    });

  it("keeps point events inside the range and excludes points at its end", () => {
    expect(
      index([
        { id: "inside", title: "inside", start: range.start, end: range.start },
        { id: "end", title: "end", start: range.end, end: range.end },
      ]).occurrences.map((item) => item.eventId),
    ).toEqual(["inside"]);
  });

  it("includes only spans that intersect the exclusive range", () => {
    expect(
      index([
        {
          id: "before",
          title: "before",
          start: new Date("2026-02-27T08:00:00Z"),
          end: range.start,
        },
        {
          id: "cross",
          title: "cross",
          start: new Date("2026-02-28T08:00:00Z"),
          end: new Date("2026-03-02T08:00:00Z"),
        },
        {
          id: "after",
          title: "after",
          start: range.end,
          end: new Date("2026-04-02T07:00:00Z"),
        },
      ]).occurrences.map((item) => item.eventId),
    ).toEqual(["cross"]);
  });

  it("places a DST-crossing span in each Pacific calendar day", () => {
    const result = index([
      {
        id: "dst",
        title: "DST",
        start: new Date("2026-03-07T08:00:00.000Z"),
        end: new Date("2026-03-10T07:00:00.000Z"),
        allDay: true,
      },
    ]);
    expect(
      [...result.byDay.entries()]
        .filter(([, bucket]) =>
          bucket.spans.some((segment) => segment.occurrence.eventId === "dst"),
        )
        .map(([day]) => day),
    ).toEqual(["2026-03-07", "2026-03-08", "2026-03-09"]);
  });
});

describe("weekly calendar ranges", () => {
  const options = {
    timeZone: "America/Los_Angeles",
    weekStartsOn: 0 as const,
  };

  it("uses an exclusive Sunday boundary across spring-forward and draws the next week", () => {
    const { activeRange, visibleRange } = getViewDateRange(
      "week",
      new Date("2026-03-11T19:00:00.000Z"),
      options,
    );

    expect(getDayKey(activeRange.start, options.timeZone)).toBe("2026-03-08");
    expect(getDayKey(activeRange.end, options.timeZone)).toBe("2026-03-15");
    expect(visibleRange.start).toEqual(activeRange.start);
    expect(getDayKey(visibleRange.end, options.timeZone)).toBe("2026-03-22");
    expect(activeRange.end.getTime() - activeRange.start.getTime()).toBe(
      167 * 60 * 60_000,
    );
  });

  it("week-aligns a fortnight to fourteen local days across spring-forward", () => {
    const { activeRange, visibleRange } = getViewDateRange(
      "fortnight",
      new Date("2026-03-11T19:00:00.000Z"),
      options,
    );

    expect(getDayKey(activeRange.start, options.timeZone)).toBe("2026-03-08");
    expect(getDayKey(activeRange.end, options.timeZone)).toBe("2026-03-22");
    // Active === visible, so the fortnight grid has no outside days at all.
    expect(activeRange).toEqual(visibleRange);
    // Days, not hours: this fortnight loses an hour to DST, so a fixed
    // millisecond span would be wrong here in a way the week test's is not.
    expect(
      differenceInCalendarDays(
        toZoned(activeRange.end, options.timeZone),
        toZoned(activeRange.start, options.timeZone),
      ),
    ).toBe(14);
  });
});
