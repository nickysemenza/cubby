import dayVectors from "@cubby/schemas/golden-vectors/household-day.json";
import { describe, expect, it } from "vite-plus/test";

import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  householdDaysAgo,
  householdDaysFromNow,
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "./household-date";

describe("household calendar dates", () => {
  it("shifts calendar days across the spring DST boundary", () => {
    const justAfterMidnight = new Date("2026-03-09T07:30:00Z");
    expect(householdLocalDate(justAfterMidnight)).toBe("2026-03-09");
    expect(householdDaysAgo(1, justAfterMidnight)).toBe("2026-03-08");
  });

  it("shifts calendar days across the fall DST boundary", () => {
    const justAfterMidnight = new Date("2026-11-02T08:30:00Z");
    expect(householdLocalDate(justAfterMidnight)).toBe("2026-11-02");
    expect(householdDaysAgo(1, justAfterMidnight)).toBe("2026-11-01");
    expect(householdDaysFromNow(1, justAfterMidnight)).toBe("2026-11-03");
  });
});

describe("householdDateTime", () => {
  it("resolves a wall time against the offset in force on that date", () => {
    // 7pm dinner. August is PDT (UTC-7), January is PST (UTC-8) — a hardcoded
    // offset would be wrong for half of every published feed window.
    expect(householdDateTime("2026-08-15", 19 * 60).toISOString()).toBe(
      "2026-08-16T02:00:00.000Z",
    );
    expect(householdDateTime("2026-01-15", 19 * 60).toISOString()).toBe(
      "2026-01-16T03:00:00.000Z",
    );
  });

  it("defaults to household midnight", () => {
    expect(householdDateTime("2026-08-15").toISOString()).toBe(
      "2026-08-15T07:00:00.000Z",
    );
  });

  it("rejects a value that is not a plain date", () => {
    expect(() => householdDateTime("2026-08")).toThrow(/plain date/);
  });
});

// Native reads the same file (CubbyKit HouseholdDayTests): the zone and the
// day boundaries cannot be changed on one client without the other failing.
describe("household day golden vectors", () => {
  it("uses the shared household zone", () => {
    expect(HOUSEHOLD_TIMEZONE).toBe(dayVectors.timeZone);
  });

  it.each(dayVectors.days)("$instant falls on $day", ({ instant, day }) => {
    expect(householdLocalDate(new Date(instant))).toBe(day);
  });
});

describe("shiftPlainDate", () => {
  it("carries across month, year, and leap-day boundaries in both directions", () => {
    expect(shiftPlainDate("2026-01-31", 1)).toBe("2026-02-01");
    expect(shiftPlainDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftPlainDate("2028-03-01", -1)).toBe("2028-02-29");
    expect(shiftPlainDate("2026-03-08", 7)).toBe("2026-03-15");
    expect(shiftPlainDate("2026-09-07", 0)).toBe("2026-09-07");
  });

  it("throws instead of returning a garbled date", () => {
    expect(() => shiftPlainDate("2026", 1)).toThrow(RangeError);
    expect(() => shiftPlainDate("not-a-date", 1)).toThrow(RangeError);
    expect(() => shiftPlainDate("2026-02-30", 1)).toThrow(RangeError);
    expect(() => plainDateDaysBetween("2026-02-30", "2026-03-02")).toThrow(
      RangeError,
    );
    expect(shiftPlainDate("0099-12-31", 1)).toBe("0100-01-01");
    expect(plainDateDaysBetween("0099-12-31", "0100-01-01")).toBe(1);
  });
});
