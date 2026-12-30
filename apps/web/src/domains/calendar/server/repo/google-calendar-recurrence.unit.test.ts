import { describe, expect, it } from "vite-plus/test";

import {
  type CalendarEventRecord,
  expandCalendarEvents,
  householdDaysOfInstants,
} from "./google-calendar-recurrence";

const LA = "America/Los_Angeles";

const event = (
  overrides: Partial<CalendarEventRecord> & { remoteEventId: string },
): CalendarEventRecord => ({
  iCalUid: `${overrides.remoteEventId}@google.com`,
  status: "confirmed",
  eventType: "default",
  selfResponseStatus: null,
  summary: "Synthetic event",
  location: null,
  htmlLink: null,
  allDay: false,
  startDate: null,
  endDateExclusive: null,
  startAt: null,
  endAt: null,
  startTimeZone: LA,
  recurrence: null,
  recurringEventId: null,
  originalStartDate: null,
  originalStartAt: null,
  ...overrides,
});

const timed = (
  id: string,
  start: string,
  end: string,
  extra: Partial<CalendarEventRecord> = {},
) =>
  event({
    remoteEventId: id,
    startAt: new Date(start),
    endAt: new Date(end),
    ...extra,
  });

const allDay = (
  id: string,
  startDate: string,
  endDateExclusive: string,
  extra: Partial<CalendarEventRecord> = {},
) =>
  event({
    remoteEventId: id,
    allDay: true,
    startDate,
    endDateExclusive,
    startTimeZone: null,
    ...extra,
  });

const expand = (
  events: CalendarEventRecord[],
  startDate: string,
  endDateExclusive: string,
) => expandCalendarEvents(events, { window: { startDate, endDateExclusive } });

const instants = (occurrences: ReturnType<typeof expand>) =>
  occurrences.map((o) => o.startAt?.toISOString());

describe("timed recurrence across DST in America/Los_Angeles", () => {
  it("keeps 09:00 local through spring forward", () => {
    const master = timed(
      "daily",
      "2026-03-07T17:00:00Z",
      "2026-03-07T18:00:00Z",
      { recurrence: ["RRULE:FREQ=DAILY;COUNT=3"] },
    );
    const out = expand([master], "2026-03-01", "2026-03-31");
    expect(instants(out)).toEqual([
      "2026-03-07T17:00:00.000Z",
      "2026-03-08T16:00:00.000Z",
      "2026-03-09T16:00:00.000Z",
    ]);
    expect(out.map((o) => o.endAt?.toISOString())).toEqual([
      "2026-03-07T18:00:00.000Z",
      "2026-03-08T17:00:00.000Z",
      "2026-03-09T17:00:00.000Z",
    ]);
    expect(out.map((o) => o.startDate)).toEqual([
      "2026-03-07",
      "2026-03-08",
      "2026-03-09",
    ]);
  });

  it("keeps 09:00 local through fall back", () => {
    const master = timed(
      "fall",
      "2026-10-31T16:00:00Z",
      "2026-10-31T16:30:00Z",
      { recurrence: ["RRULE:FREQ=DAILY;COUNT=2"] },
    );
    expect(instants(expand([master], "2026-10-01", "2026-11-30"))).toEqual([
      "2026-10-31T16:00:00.000Z",
      "2026-11-01T17:00:00.000Z",
    ]);
  });

  it("applies a UTC EXDATE on the DST transition day", () => {
    const master = timed(
      "exdate",
      "2026-03-07T17:00:00Z",
      "2026-03-07T18:00:00Z",
      {
        recurrence: [
          "RRULE:FREQ=DAILY;COUNT=4",
          "EXDATE:20260308T160000Z",
          "EXDATE;TZID=America/New_York:20260310T120000",
        ],
      },
    );
    expect(instants(expand([master], "2026-03-01", "2026-03-31"))).toEqual([
      "2026-03-07T17:00:00.000Z",
      "2026-03-09T16:00:00.000Z",
    ]);
  });

  it("bounds a split 06:00 series by its UTC UNTIL without repeating the split day", () => {
    // Split on Mar 10: the old series ends 23:59:59 PT on Mar 9, which is
    // 06:59:59Z on Mar 10, after a floating 06:00 on Mar 10.
    const before = timed(
      "split",
      "2026-03-05T14:00:00Z",
      "2026-03-05T14:30:00Z",
      { recurrence: ["RRULE:FREQ=DAILY;UNTIL=20260310T065959Z"] },
    );
    const after = timed(
      "split_R20260310",
      "2026-03-10T13:00:00Z",
      "2026-03-10T13:30:00Z",
      { recurrence: ["RRULE:FREQ=DAILY;COUNT=2"] },
    );
    const out = expand([before, after], "2026-03-01", "2026-03-31");
    expect(out.filter((o) => o.startDate === "2026-03-10")).toHaveLength(1);
    expect(
      out
        .filter((o) => o.masterRemoteEventId === "split")
        .map((o) => o.startDate),
    ).toEqual([
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
      "2026-03-09",
    ]);
  });

  it("starts a UTC RDATE at its exact instant inside the fall-back hour", () => {
    // 2026-11-01 is fall-back day in Los Angeles: 01:30 happens twice, and
    // 09:30Z is the second (PST) 01:30.
    const master = timed(
      "rdate",
      "2026-10-25T16:00:00Z",
      "2026-10-25T17:00:00Z",
      { recurrence: ["RRULE:FREQ=DAILY;COUNT=1", "RDATE:20261101T093000Z"] },
    );
    const out = expand([master], "2026-10-01", "2026-11-30");
    expect(instants(out)).toEqual([
      "2026-10-25T16:00:00.000Z",
      "2026-11-01T09:30:00.000Z",
    ]);
    expect(out[1]!.endAt?.toISOString()).toBe("2026-11-01T10:30:00.000Z");
  });

  it("excludes only the exact instant a UTC EXDATE names", () => {
    const master = timed(
      "exact",
      "2026-10-25T16:00:00Z",
      "2026-10-25T17:00:00Z",
      {
        recurrence: [
          "RRULE:FREQ=DAILY;COUNT=1",
          "RDATE:20261101T083000Z,20261101T093000Z",
          "EXDATE:20261101T093000Z",
        ],
      },
    );
    expect(instants(expand([master], "2026-10-01", "2026-11-30"))).toEqual([
      "2026-10-25T16:00:00.000Z",
      "2026-11-01T08:30:00.000Z",
    ]);
  });

  it("keeps the master's duration for a slot in the spring-forward gap", () => {
    // 02:30–03:30 PST weekly; on 2026-03-08 02:30 does not exist.
    const master = timed(
      "gap",
      "2026-03-01T10:30:00Z",
      "2026-03-01T11:30:00Z",
      { recurrence: ["RRULE:FREQ=WEEKLY;COUNT=3"] },
    );
    const out = expand([master], "2026-03-01", "2026-03-31");
    expect(
      out.map((o) => (o.endAt?.getTime() ?? 0) - (o.startAt?.getTime() ?? 0)),
    ).toEqual([3_600_000, 3_600_000, 3_600_000]);
    expect(out.map((o) => o.startDate)).toEqual([
      "2026-03-01",
      "2026-03-08",
      "2026-03-15",
    ]);
  });

  it("expands an RDATE and a multi-day slot past the RRULE UNTIL", () => {
    const master = allDay("overhang", "2026-01-01", "2026-01-04", {
      recurrence: [
        "RRULE:FREQ=MONTHLY;UNTIL=20260301",
        "RDATE;VALUE=DATE:20260715",
      ],
    });
    // The March slot runs past UNTIL into the window; the RDATE is well past.
    expect(
      expand([master], "2026-03-02", "2026-08-01").map((o) => [
        o.startDate,
        o.endDateExclusive,
      ]),
    ).toEqual([
      ["2026-03-01", "2026-03-04"],
      ["2026-07-15", "2026-07-18"],
    ]);
  });
});

describe("expired recurrence rules", () => {
  it("keeps active rules, date additions and moved exceptions from the same master", () => {
    const master = timed(
      "mixed",
      "2026-01-01T17:00:00Z",
      "2026-01-01T18:00:00Z",
      {
        recurrence: [
          "RRULE:FREQ=DAILY;UNTIL=20260131T235959Z",
          "RRULE:FREQ=MONTHLY;COUNT=3",
          "RDATE:20260303T170000Z,20260304T170000Z",
          "EXDATE:20260304T170000Z",
        ],
      },
    );
    const moved = timed(
      "moved",
      "2026-03-05T17:00:00Z",
      "2026-03-05T18:00:00Z",
      {
        recurringEventId: master.remoteEventId,
        originalStartAt: new Date("2026-01-02T17:00:00Z"),
      },
    );
    expect(
      instants(expand([master, moved], "2026-03-01", "2026-04-01")),
    ).toEqual([
      "2026-03-01T17:00:00.000Z",
      "2026-03-03T17:00:00.000Z",
      "2026-03-05T17:00:00.000Z",
    ]);
  });

  it("keeps the final timed slot when its exact duration reaches the window", () => {
    const master = timed(
      "long",
      "2026-02-01T18:00:00Z",
      "2026-02-11T18:00:00Z",
      {
        recurrence: ["RRULE:FREQ=DAILY;UNTIL=20260220"],
      },
    );
    const out = expand([master], "2026-03-01", "2026-03-02");
    expect(instants(out)).toEqual([
      "2026-02-19T18:00:00.000Z",
      "2026-02-20T18:00:00.000Z",
    ]);
  });

  it("keeps the final all-day slot when its exclusive end reaches into the window", () => {
    const master = allDay("long-all-day", "2026-02-01", "2026-02-11", {
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20260222"],
    });
    expect(
      expand([master], "2026-03-01", "2026-03-02").map((o) => o.startDate),
    ).toEqual(["2026-02-22"]);
  });

  it("keeps a slot whose series date precedes its household date", () => {
    const master = timed(
      "across-date-line",
      "2026-02-26T08:30:00Z",
      "2026-02-26T08:45:00Z",
      {
        startTimeZone: "Pacific/Pago_Pago",
        recurrence: ["RRULE:FREQ=DAILY;UNTIL=20260228T083000Z"],
      },
    );
    const out = expandCalendarEvents([master], {
      householdTimeZone: "Pacific/Kiritimati",
      window: { startDate: "2026-02-28", endDateExclusive: "2026-03-01" },
    });
    expect(instants(out)).toEqual(["2026-02-28T08:30:00.000Z"]);
  });

  it("lets the existing parser handle malformed rules", () => {
    const master = allDay("malformed", "2026-01-01", "2026-01-02", {
      recurrence: ["RRULE:FREQ=DAILY;UNTIL=invalid"],
    });
    expect(() => expand([master], "2026-03-01", "2026-03-02")).toThrow(
      "Invalid Google Calendar recurrence UNTIL",
    );
    master.recurrence = ["RRULE:FREQ=DAILY;UNTIL=20260230"];
    expect(() => expand([master], "2026-03-01", "2026-03-02")).toThrow(
      "Invalid Google Calendar recurrence UNTIL",
    );
    master.recurrence = ["RRULE:FREQ=WEEKLY;BYMONTHDAY=1;UNTIL=20260201"];
    expect(() => expand([master], "2026-03-01", "2026-03-02")).toThrow(
      "For WEEKLY recurrences neither BYMONTHDAY nor BYYEARDAY may appear",
    );
  });
});

it("retains a slot before a UTC UNTIL within the repeated fall-back hour", () => {
  const master = timed(
    "repeated-hour",
    "2026-11-01T08:45:00Z",
    "2026-11-01T08:55:00Z",
    {
      recurrence: ["RRULE:FREQ=DAILY;UNTIL=20261101T091500Z"],
    },
  );
  expect(instants(expand([master], "2026-11-01", "2026-11-03"))).toEqual([
    "2026-11-01T08:45:00.000Z",
  ]);
});

it("reports an exhausted hourly rule instead of returning a silently incomplete window", () => {
  const master = timed(
    "hourly",
    "2020-01-01T00:00:00Z",
    "2020-01-01T00:10:00Z",
    {
      startTimeZone: "UTC",
      recurrence: ["RRULE:FREQ=HOURLY"],
    },
  );
  expect(() => expand([master], "2026-11-01", "2026-11-02")).toThrow(
    /occurrence limit/,
  );
});

describe("layout days", () => {
  it("includes the next household day when a timed event ends just after midnight", () => {
    expect(
      householdDaysOfInstants(
        new Date("2026-07-01T06:00:00.000Z"),
        new Date("2026-07-01T07:00:00.500Z"),
        LA,
      ),
    ).toEqual({ startDate: "2026-06-30", endDateExclusive: "2026-07-02" });
  });

  it("keeps all-day end dates exclusive", () => {
    const [out] = expand(
      [allDay("trip", "2026-05-01", "2026-05-03")],
      "2026-05-01",
      "2026-06-01",
    );
    expect(out).toMatchObject({
      allDay: true,
      startDate: "2026-05-01",
      endDateExclusive: "2026-05-03",
      startAt: null,
    });
  });

  it("does not let an event ending at 00:00 claim the next day", () => {
    expect(
      householdDaysOfInstants(
        new Date("2026-05-02T05:00:00Z"),
        new Date("2026-05-02T07:00:00Z"),
      ),
    ).toEqual({ startDate: "2026-05-01", endDateExclusive: "2026-05-02" });
  });

  it("gives a zero-length event its one day", () => {
    const [out] = expand(
      [timed("zero", "2026-05-01T17:00:00Z", "2026-05-01T17:00:00Z")],
      "2026-05-01",
      "2026-05-02",
    );
    expect(out).toMatchObject({
      startDate: "2026-05-01",
      endDateExclusive: "2026-05-02",
    });
  });

  it("projects another zone's event onto household days", () => {
    const [out] = expand(
      [
        timed("ny", "2026-05-02T02:00:00Z", "2026-05-02T03:00:00Z", {
          startTimeZone: "America/New_York",
        }),
      ],
      "2026-05-01",
      "2026-05-03",
    );
    expect(out).toMatchObject({
      startDate: "2026-05-01",
      timeZone: "America/New_York",
    });
  });
});

describe("exceptions", () => {
  const master = timed(
    "weekly",
    "2026-01-05T18:00:00Z",
    "2026-01-05T19:00:00Z",
    { recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] },
  );

  it("suppresses a slot moved outside the window and emits it where it moved", () => {
    const moved = timed(
      "weekly_20260105T180000Z",
      "2026-02-10T18:00:00Z",
      "2026-02-10T19:00:00Z",
      {
        recurringEventId: "weekly",
        originalStartAt: new Date("2026-01-05T18:00:00Z"),
        summary: "Moved title",
      },
    );
    const january = expand([master, moved], "2026-01-01", "2026-02-01");
    expect(january.map((o) => o.startDate)).toEqual([
      "2026-01-12",
      "2026-01-19",
      "2026-01-26",
    ]);
    const february = expand([master, moved], "2026-02-01", "2026-03-01");
    expect(february).toHaveLength(1);
    expect(february[0]).toMatchObject({
      occurrenceId: "weekly_20260105T180000Z",
      masterRemoteEventId: "weekly",
      startDate: "2026-02-10",
      summary: "Moved title",
      recurring: true,
    });
  });

  it("keeps the occurrence id when the master is retitled", () => {
    const retitled = { ...master, summary: "New name" };
    const ids = (m: CalendarEventRecord) =>
      expand([m], "2026-01-01", "2026-02-01").map((o) => o.occurrenceId);
    const expected = [
      "weekly_20260105T180000Z",
      "weekly_20260112T180000Z",
      "weekly_20260119T180000Z",
      "weekly_20260126T180000Z",
    ];
    expect(ids(master)).toEqual(expected);
    expect(ids(retitled)).toEqual(expected);
  });

  it("suppresses cancelled and declined exceptions without emitting them", () => {
    const cancelled = timed(
      "weekly_c",
      "2026-01-12T18:00:00Z",
      "2026-01-12T19:00:00Z",
      {
        recurringEventId: "weekly",
        originalStartAt: new Date("2026-01-12T18:00:00Z"),
        status: "cancelled",
      },
    );
    const declined = timed(
      "weekly_d",
      "2026-01-19T18:00:00Z",
      "2026-01-19T19:00:00Z",
      {
        recurringEventId: "weekly",
        originalStartAt: new Date("2026-01-19T18:00:00Z"),
        selfResponseStatus: "declined",
      },
    );
    expect(
      expand([master, cancelled, declined], "2026-01-01", "2026-02-01").map(
        (o) => o.startDate,
      ),
    ).toEqual(["2026-01-05", "2026-01-26"]);
  });
});

describe("rules and filters", () => {
  it("honours COUNT", () => {
    const master = allDay("count", "2026-01-01", "2026-01-02", {
      recurrence: ["RRULE:FREQ=MONTHLY;COUNT=3"],
    });
    expect(
      expand([master], "2026-01-01", "2027-01-01").map((o) => o.startDate),
    ).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
  });

  it("repeats a leap-day birthday only in leap years", () => {
    const master = allDay("leap", "2024-02-29", "2024-03-01", {
      recurrence: ["RRULE:FREQ=YEARLY"],
      eventType: "birthday",
    });
    expect(
      expand([master], "2024-01-01", "2029-01-01").map((o) => o.startDate),
    ).toEqual(["2024-02-29", "2028-02-29"]);
  });

  it("rejects Cubby's own feed events, cancellations, declines and working locations", () => {
    const out = expand(
      [
        timed("echo", "2026-05-01T17:00:00Z", "2026-05-01T18:00:00Z", {
          iCalUid: "TSK-0001@cubby.nickysemenza.com",
        }),
        timed("gone", "2026-05-01T17:00:00Z", "2026-05-01T18:00:00Z", {
          status: "cancelled",
        }),
        timed("no", "2026-05-01T17:00:00Z", "2026-05-01T18:00:00Z", {
          selfResponseStatus: "declined",
        }),
        allDay("office", "2026-05-01", "2026-05-02", {
          eventType: "workingLocation",
        }),
        timed("kept", "2026-05-01T17:00:00Z", "2026-05-01T18:00:00Z"),
      ],
      "2026-05-01",
      "2026-05-02",
    );
    expect(out.map((o) => o.remoteEventId)).toEqual(["kept"]);
  });

  it("preserves ambiguous fall-back master instants and later UTC RDATEs", () => {
    // 2026-11-01 fall-back in America/Los_Angeles: 01:00–02:00 occurs twice
    // (08:00Z PDT and 09:00Z PST).
    const rdateOut = expand(
      [
        timed(
          "fallback-rdate",
          "2026-11-01T08:45:00Z",
          "2026-11-01T09:00:00Z",
          {
            startTimeZone: "America/Los_Angeles",
            recurrence: ["RDATE:20261101T091500Z"],
          },
        ),
      ],
      "2026-11-01",
      "2026-11-02",
    );
    expect(rdateOut.map((o) => o.startAt?.toISOString())).toEqual([
      "2026-11-01T08:45:00.000Z",
      "2026-11-01T09:15:00.000Z",
    ]);

    const exdateOut = expand(
      [
        timed(
          "fallback-exdate",
          "2026-11-01T09:30:00Z",
          "2026-11-01T10:30:00Z",
          {
            startTimeZone: "America/Los_Angeles",
            recurrence: ["RRULE:FREQ=DAILY;COUNT=2", "EXDATE:20261101T093000Z"],
          },
        ),
      ],
      "2026-11-01",
      "2026-11-03",
    );
    expect(exdateOut.map((o) => o.startAt?.toISOString())).toEqual([
      "2026-11-02T09:30:00.000Z",
    ]);
  });
});
