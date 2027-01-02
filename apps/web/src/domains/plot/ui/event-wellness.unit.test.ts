import type { PlotEventsOutput } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";

import {
  analyzeFestivalActivity,
  analyzeSleepAfterConcerts,
  plainDateWeekday,
  wellnessHealthWindows,
  wellnessQueryWindow,
  wellnessReportEvents,
} from "./event-wellness";

const outId = (code: string) => testShortcode("outing", code);

describe("wellnessQueryWindow", () => {
  it("pads wake-date and pre/post windows and clamps to MAX_PLOT_SPAN_DAYS", () => {
    expect(
      wellnessQueryWindow("sleep-after-concerts", "2030-06-01", "2030-06-30"),
    ).toEqual({ dateFrom: "2030-06-01", dateTo: "2030-07-01" });

    expect(
      wellnessQueryWindow("festival-activity", "2030-06-10", "2030-06-20"),
    ).toEqual({ dateFrom: "2030-06-07", dateTo: "2030-06-24" });

    // Exactly 7305 days span -> zero slack, no out-of-range padding.
    expect(
      wellnessQueryWindow("festival-activity", "2010-06-01", "2030-06-01"),
    ).toEqual({ dateFrom: "2010-06-01", dateTo: "2030-06-01" });
  });
});

describe("plainDateWeekday", () => {
  it("throws RangeError on malformed, non-numeric, or invalid calendar dates", () => {
    expect(() => plainDateWeekday("2030-ab-01")).toThrow(RangeError);
    expect(() => plainDateWeekday("2030-01")).toThrow(RangeError);
    expect(() => plainDateWeekday("2030-02-30")).toThrow(RangeError);
    expect(() => plainDateWeekday("")).toThrow(RangeError);
  });
});

describe("analyzeSleepAfterConcerts", () => {
  it("separates the paired concert mean from observed nights without a weekday baseline", () => {
    const result = analyzeSleepAfterConcerts({
      events: ["2030-06-07", "2030-06-18"].map((day, index) => ({
        outingId: outId(`00${index}`),
        name: `Synthetic concert ${index}`,
        kind: "concert",
        start: day,
        end: day,
        attendedSetDates: [day],
      })),
      sleepByWakeDate: new Map([
        ["2030-06-01", 8],
        ["2030-06-08", 6],
        ["2030-06-19", 4],
      ]),
      dateFrom: "2030-06-01",
      dateTo: "2030-06-30",
    });
    expect(result).toMatchObject({
      concertMeanHours: 5,
      pairedConcertMeanHours: 6,
      matchedBaselineHours: 8,
      unmatchedWeekdayNights: 1,
      deltaHours: -2,
    });
  });

  it("flags adjacency to an attended date just before the reporting window", () => {
    const result = analyzeSleepAfterConcerts({
      events: [
        {
          outingId: outId("001"),
          name: "Synthetic two-night concert",
          kind: "concert",
          start: "2030-06-09",
          end: "2030-06-10",
          attendedSetDates: ["2030-06-09", "2030-06-10"],
        },
      ],
      sleepByWakeDate: new Map(),
      dateFrom: "2030-06-10",
      dateTo: "2030-06-20",
    });
    expect(result.candidateNights).toBe(1);
    expect(result.adjacentEventNights).toBe(1);
  });

  it("aligns show dates to following wake dates and weights matched non-event weekdays", () => {
    // 2030-06-07 is Fri (wake Sat 2030-06-08)
    // 2030-06-14 is Fri (wake Sat 2030-06-15)
    // 2030-06-18 is Tue (wake Wed 2030-06-19)
    // Non-event Sat wakes: 2030-06-01 (8.0h), 2030-06-22 (9.0h) -> Sat baseline = 8.5h
    // Non-event Wed wakes: 2030-06-05 (7.0h), 2030-06-12 (7.0h) -> Wed baseline = 7.0h
    // Also a non-concert dining outing on 2030-06-28 (Fri) -> wake Sat 2030-06-29 (5.0h) MUST be excluded from baseline.
    expect(plainDateWeekday("2030-06-07")).toBe(5); // Fri
    expect(plainDateWeekday("2030-06-08")).toBe(6); // Sat
    expect(plainDateWeekday("2030-06-18")).toBe(2); // Tue
    expect(plainDateWeekday("2030-06-19")).toBe(3); // Wed

    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("101"),
        name: "Friday Show A",
        kind: "concert",
        start: "2030-06-07",
        end: "2030-06-07",
        attendedSetDates: ["2030-06-07"],
      },
      {
        outingId: outId("102"),
        name: "Friday Show B",
        kind: "concert",
        start: "2030-06-14",
        end: "2030-06-14",
        attendedSetDates: [],
      },
      {
        outingId: outId("103"),
        name: "Tuesday Club Set",
        kind: "concert",
        start: "2030-06-18",
        end: "2030-06-18",
        attendedSetDates: ["2030-06-18"],
      },
      {
        outingId: outId("104"),
        name: "Late Dinner",
        kind: "dining",
        start: "2030-06-28",
        end: "2030-06-28",
        attendedSetDates: [],
      },
    ];

    const sleepByWakeDate = new Map<string, number>([
      ["2030-06-01", 8.0],
      ["2030-06-05", 7.0],
      ["2030-06-08", 6.5], // after Fri Show A
      ["2030-06-12", 7.0],
      ["2030-06-15", 6.5], // after Fri Show B
      ["2030-06-19", 6.0], // after Tue Club Set
      ["2030-06-22", 9.0],
      ["2030-06-29", 5.0], // after Late Dinner -> excluded from baseline
    ]);

    const result = analyzeSleepAfterConcerts({
      events,
      sleepByWakeDate,
      dateFrom: "2030-06-01",
      dateTo: "2030-06-30",
    });

    expect(result.observedNights).toBe(3);
    expect(result.missingSleepNights).toBe(0);
    expect(result.adjacentEventNights).toBe(0);
    expect(result.baselineNightsTotal).toBe(4); // 2 Sat + 2 Wed (Jun 29 excluded)
    // Concert mean: (6.5 + 6.5 + 6.0) / 3 = 19/3 = 6.3333...
    expect(result.concertMeanHours).toBeCloseTo(19 / 3, 5);
    // Weighted baseline: (8.5 + 8.5 + 7.0) / 3 = 8.0
    expect(result.matchedBaselineHours).toBeCloseTo(8.0, 5);
    expect(result.deltaHours).toBeCloseTo(19 / 3 - 8.0, 5);
    expect(result.byWeekday).toHaveLength(2);
  });

  it("discloses missing sleep, adjacent outings, and unconfirmed multi-day concerts without fabricating data", () => {
    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("201"),
        name: "Missing Sleep Show",
        kind: "concert",
        start: "2030-06-10",
        end: "2030-06-10",
        attendedSetDates: ["2030-06-10"],
      },
      {
        outingId: outId("202"),
        name: "Adjacent Comedy",
        kind: "comedy",
        start: "2030-06-11",
        end: "2030-06-11",
        attendedSetDates: [],
      },
      {
        outingId: outId("203"),
        name: "Unconfirmed Two-Night Run",
        kind: "concert",
        start: "2030-06-20",
        end: "2030-06-21",
        attendedSetDates: [],
      },
    ];

    const result = analyzeSleepAfterConcerts({
      events,
      sleepByWakeDate: new Map([["2030-06-04", 7.5]]),
      dateFrom: "2030-06-01",
      dateTo: "2030-06-30",
    });

    expect(result.candidateNights).toBe(1);
    expect(result.observedNights).toBe(0);
    expect(result.missingSleepNights).toBe(1);
    expect(result.adjacentEventNights).toBe(1);
    expect(result.concertMeanHours).toBeNull();
    expect(result.unconfirmedMultiDayConcerts).toHaveLength(1);
    expect(result.nights[0]).toMatchObject({
      showDate: "2030-06-10",
      wakeDate: "2030-06-11",
      sleepHours: null,
      hasAdjacentEvent: true,
      adjacentEventNames: ["Adjacent Comedy"],
    });
  });
});

describe("analyzeFestivalActivity", () => {
  it("computes aligned pre, confirmed festival, and post metrics with wake-date sleep and overlap exclusions", () => {
    const events: PlotEventsOutput["events"] = [
      {
        outingId: outId("301"),
        name: "Meadow Fest",
        kind: "festival",
        start: "2030-07-10",
        end: "2030-07-12",
        // Partial attendance: member only confirmed Day 1 and Day 3 (Day 2 unconfirmed -> excluded).
        attendedSetDates: ["2030-07-10", "2030-07-12"],
      },
      {
        outingId: outId("302"),
        name: "Pre-Fest Warmup",
        kind: "concert",
        // Overlaps Pre -1 (2030-07-09) -> excluded from pre baseline.
        start: "2030-07-09",
        end: "2030-07-09",
        attendedSetDates: ["2030-07-09"],
      },
      {
        outingId: outId("303"),
        name: "Unlogged Multi-Day Fest",
        kind: "festival",
        start: "2030-07-20",
        end: "2030-07-22",
        // No confirmed set dates -> attendance unknown, never assumed.
        attendedSetDates: [],
      },
    ];

    const stepsByDay = new Map<string, number>([
      ["2030-07-07", 8000], // Pre -3
      ["2030-07-08", 10000], // Pre -2
      ["2030-07-09", 14000], // Pre -1 (overlapped by Pre-Fest Warmup -> excluded!)
      ["2030-07-10", 22000], // Day 1 (confirmed)
      ["2030-07-11", 5000], // Day 2 (unconfirmed -> MUST NOT enter festival avg)
      ["2030-07-12", 26000], // Day 3 (confirmed)
      ["2030-07-13", 6000], // Post +1
      // Post +2 missing -> stays missing, not 0
      ["2030-07-15", 8000], // Post +3
    ]);

    const activeEnergyByDay = new Map<string, number>([
      ["2030-07-07", 400],
      ["2030-07-08", 500],
      ["2030-07-10", 1100],
      ["2030-07-12", 1300],
      ["2030-07-13", 300],
    ]);

    // Sleep is keyed by wake date D+1!
    const sleepByWakeDate = new Map<string, number>([
      ["2030-07-08", 7.5], // after Pre -3 (Jul 7)
      ["2030-07-09", 8.5], // after Pre -2 (Jul 8)
      ["2030-07-11", 5.5], // after Day 1 (Jul 10)
      ["2030-07-13", 6.5], // after Day 3 (Jul 12)
      ["2030-07-14", 9.0], // after Post +1 (Jul 13)
    ]);

    const result = analyzeFestivalActivity({
      events,
      stepsByDay,
      activeEnergyByDay,
      sleepByWakeDate,
      dateFrom: "2030-07-01",
      dateTo: "2030-07-31",
    });

    expect(result.totalFestivals).toBe(2);
    expect(result.includedFestivals).toBe(1);
    expect(result.partialAttendanceFestivals).toBe(1);
    expect(result.unknownAttendanceFestivals).toBe(1);

    // Pre: 2 non-overlapped days (Jul 7, Jul 8), 1 overlapped excluded (Jul 9)
    expect(result.pre).toMatchObject({
      expectedDays: 2,
      excludedOverlapDays: 1,
      stepsAvg: 9000,
      stepsCount: 2,
      activeEnergyAvg: 450,
      sleepAvg: 8.0,
    });

    // During: only confirmed Day 1 (Jul 10) & Day 3 (Jul 12), Day 2 excluded
    expect(result.during).toMatchObject({
      expectedDays: 2,
      stepsAvg: 24000,
      stepsCount: 2,
      activeEnergyAvg: 1200,
      sleepAvg: 6.0,
    });

    // Post: 3 eligible days, 2 observed for steps (Jul 13, Jul 15)
    expect(result.post).toMatchObject({
      expectedDays: 3,
      stepsAvg: 7000,
      stepsCount: 2,
      activeEnergyAvg: 300,
      activeEnergyCount: 1,
      sleepAvg: 9.0,
      sleepCount: 1,
    });

    expect(result.deltasVsPre.duringSteps).toBe(15000);
    expect(result.deltasVsPre.duringActiveEnergy).toBe(750);
    expect(result.deltasVsPre.duringSleep).toBeCloseTo(-2.0, 5);

    const [meadow, unlogged] = result.festivals;
    expect(meadow?.attendanceStatus).toBe("partial");
    expect(meadow?.unconfirmedDays).toEqual(["2030-07-11"]);
    expect(meadow?.coverageStatus).toBe("partial");
    expect(unlogged?.attendanceStatus).toBe("unknown");
    expect(unlogged?.coverageStatus).toBe("missing");

    // Aligned slots include Pre -3, Pre -2, Day 1, Day 3, Post +1, Post +2, Post +3
    expect(result.alignedSlots.map((s) => s.label)).toEqual([
      "Pre -3",
      "Pre -2",
      "Day 1",
      "Day 3",
      "Post +1",
      "Post +2",
      "Post +3",
    ]);
  });
});

it("covers the full padded health range with consecutive daily queries below the server cap", () => {
  const from = "2020-01-01";
  const to = "2025-12-31";
  const windows = wellnessHealthWindows("sleep-after-concerts", from, to);
  expect(windows).toHaveLength(2);
  expect(windows[0]?.dateFrom).toBe(from);
  expect(windows[1]?.dateFrom).toBe(shiftPlainDate(windows[0]!.dateTo, 1));
  expect(windows[1]?.dateTo).toBe("2026-01-01");
  for (const window of windows) {
    expect(
      plainDateDaysBetween(window.dateFrom, window.dateTo) + 1,
    ).toBeLessThanOrEqual(1826);
  }
  expect(
    wellnessQueryWindow("sleep-after-concerts", from, to, true).dateFrom,
  ).toBe("2019-12-31");
});

it("keeps padding-only festivals out of report eligibility and phase totals", () => {
  const events: PlotEventsOutput["events"] = [
    {
      outingId: outId("101"),
      name: "Padding festival",
      kind: "festival",
      start: "2030-06-16",
      end: "2030-06-16",
      attendedSetDates: ["2030-06-16"],
    },
  ];
  const dateFrom = "2030-06-01";
  const dateTo = "2030-06-15";
  expect(
    wellnessReportEvents(events, "festival-activity", dateFrom, dateTo),
  ).toEqual([]);
  expect(
    analyzeFestivalActivity({
      events,
      dateFrom,
      dateTo,
      stepsByDay: new Map([["2030-06-16", 500]]),
      activeEnergyByDay: new Map(),
      sleepByWakeDate: new Map(),
    }),
  ).toMatchObject({ totalFestivals: 0, includedFestivals: 0, festivals: [] });
});
