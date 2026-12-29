import { describe, expect, it } from "vite-plus/test";

import { aggregateSleepByWakeDate } from "~/domains/plot/sleep-aggregation";
import { householdDateTime } from "~/lib/household-date";

import { availableYears, reviewPeriods } from "../review";
import type { AttendedSet, Visit } from "./attendance";
import { summarizeAttendance, summarizeHealth } from "./summarize";

const festival: Visit = {
  id: "synthetic-festival",
  name: "Example festival",
  kind: "festival",
  start: "2024-01-01",
  end: "2024-01-03",
  venue: "synthetic-venue",
  venueName: "Example venue",
  city: "Example city",
  attended: true,
};

function festivalSet(id: string, day: string): AttendedSet {
  return {
    id,
    day,
    label: "Example set",
    visit: festival.id,
    venue: festival.venue,
    venueName: festival.venueName,
    city: festival.city,
    rating: null,
  };
}

describe("year in review", () => {
  it("defaults to the latest visible completed year and hides unlisted years", () => {
    expect(
      availableYears([2021, 2023, 2024, 2027], "2024-02-29", 2022),
    ).toEqual({ options: [2024, 2023, 2021], year: 2023 });
    expect(availableYears([], "2024-02-29")).toEqual({
      options: [2024],
      year: 2024,
    });
  });

  it("compares to the same calendar cutoff and clamps a leap day", () => {
    expect(reviewPeriods(2024, "2024-02-29")).toEqual([
      { from: "2024-01-01", to: "2024-02-29" },
      { from: "2023-01-01", to: "2023-02-28" },
    ]);
    expect(reviewPeriods(2023, "2024-02-29")).toEqual([
      { from: "2023-01-01", to: "2023-12-31" },
      { from: "2022-01-01", to: "2022-12-31" },
    ]);
  });

  it("keeps an empty live year selectable while defaulting to a completed year", () => {
    expect(availableYears([2021, 2023], "2024-02-29")).toEqual({
      options: [2024, 2023, 2021],
      year: 2023,
    });
    expect(availableYears([2021, 2023], "2024-02-29", 2024)).toEqual({
      options: [2024, 2023, 2021],
      year: 2024,
    });
  });

  it("keeps same-day, same-name set ratings distinct", () => {
    const { shows } = summarizeAttendance(
      {
        visits: [festival],
        sets: [
          { ...festivalSet("one", "2024-01-02"), rating: 9 },
          { ...festivalSet("two", "2024-01-02"), rating: 6 },
        ],
      },
      { from: "2024-01-01", to: "2024-01-04" },
    );
    const ratings = shows.sections.find(
      (section) => section.label === "Recorded set ratings",
    );
    expect(ratings?.rows.map(({ key, value }) => [key, value])).toEqual([
      ["one", 9],
      ["two", 6],
    ]);
  });

  it("counts confirmed festival dates once and keeps an uncovered reading missing", () => {
    const range = { from: "2024-01-01", to: "2024-01-04" };
    const { attendedDates, shows } = summarizeAttendance(
      {
        visits: [festival],
        sets: [
          festivalSet("one", "2024-01-02"),
          festivalSet("two", "2024-01-02"),
        ],
      },
      range,
    );
    expect([...attendedDates.keys()]).toEqual(["2024-01-02"]);
    expect(shows.measures.slice(0, 2).map(({ value }) => value)).toEqual([
      2, 1,
    ]);
    expect(
      shows.measures[0]?.evidence.every(({ ref }) => ref?.id === festival.id),
    ).toBe(true);

    const nights = aggregateSleepByWakeDate(
      [
        {
          start: householdDateTime("2024-01-02", 23 * 60),
          end: householdDateTime("2024-01-03", 7 * 60),
          label: "asleepCore",
        },
      ],
      { dateFrom: range.from, dateTo: range.to },
    );
    const health = summarizeHealth(
      range,
      attendedDates,
      new Map([["2024-01-04", 7000]]),
      new Map([...nights].map(([day, night]) => [day, night.totalAsleepHours])),
      new Map(),
      new Map(),
    );
    expect(health.walking.measures[1]).toMatchObject({
      value: null,
      coverage: "0 of 1 days measured",
    });
    expect(health.sleep.measures[1]).toMatchObject({
      value: 8,
      coverage: "1 of 1 days measured",
    });
    expect(health.sleep.measures[2]?.value).toBeNull();
  });
});
