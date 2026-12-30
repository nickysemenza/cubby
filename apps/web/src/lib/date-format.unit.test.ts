import vectors from "@cubby/schemas/golden-vectors/date-presentation.json";
import { TZDate } from "@date-fns/tz";
import { describe, expect, it } from "vite-plus/test";

import {
  type DatePreset,
  formatCalendarDay,
  formatCompactRelative,
  formatInstant,
  formatLocalWallTime,
  formatPlainDate,
  formatRelative,
  localWallTimeDay,
} from "./date-format";
import { relativeDay } from "./date-span";
import { HOUSEHOLD_TIMEZONE, householdLocalDate } from "./household-date";

// Shared with native DatePresentationTests. A style with no preset has no
// date-fns pattern, so its row throws rather than passing silently.
describe("date-presentation golden vectors", () => {
  it("formats in the household zone", () => {
    expect(vectors.timeZone).toBe(HOUSEHOLD_TIMEZONE);
  });

  it.each(vectors.day)("day $style $in -> $out", ({ style, in: day, out }) => {
    expect(formatCalendarDay(day, style as DatePreset)).toBe(out);
  });

  it.each(vectors.instant)("instant $style $in -> $out", (row) => {
    expect(formatInstant(row.in, row.style as DatePreset)).toBe(row.out);
  });

  it.each(vectors.relativeDay.rows)("relative day $in -> $out", (row) => {
    const today = householdLocalDate(
      new Date(row.now ?? vectors.relativeDay.now),
    );
    expect(relativeDay(row.in, today, "words")).toBe(row.out);
    expect(relativeDay(row.in, today, "compact")).toBe(row.compact);
  });

  it.each(vectors.relativeInstant.rows)(
    "relative instant $in -> $out",
    (row) => {
      const now = Date.parse(row.now ?? vectors.relativeInstant.now);
      expect(formatRelative(row.in, now)).toBe(row.out);
      expect(formatCompactRelative(row.in, now)).toBe(row.compact);
    },
  );

  it("rejects an unknown preset", () => {
    const unknown = "nope" as DatePreset;
    expect(() => formatInstant(0, unknown)).toThrow(TypeError);
    expect(() => formatCalendarDay("2026-01-05", unknown)).toThrow(TypeError);
  });
});

describe("relative time adapters", () => {
  it("renders Invalid Date for an unparseable instant", () => {
    expect(formatRelative("not-a-date", 0)).toBe("Invalid Date");
    expect(formatCompactRelative(Number.NaN, 0)).toBe("Invalid Date");
  });
});

// Household zone is America/Los_Angeles: PDT (UTC-7) until 2026-11-01 02:00
// local, PST (UTC-8) after; PST until 2026-03-08 02:00 local, PDT after.
const PDT_MIDNIGHT = "2026-07-22T07:00:00Z";
const PDT_LAST_SECOND = "2026-07-22T06:59:59Z";

describe("formatInstant", () => {
  it("rolls the calendar day at household midnight, not UTC or process midnight", () => {
    expect(formatInstant(PDT_LAST_SECOND, "dateShort")).toBe("Jul 21, 2026");
    expect(formatInstant(PDT_MIDNIGHT, "dateShort")).toBe("Jul 22, 2026");
  });

  it("accepts a Date, an ISO string, or epoch milliseconds for the same instant", () => {
    const iso = "2026-07-22T19:30:45Z";
    const expected = "7/22/2026, 12:30:45 PM";
    expect(formatInstant(iso, "dateTime")).toBe(expected);
    expect(formatInstant(new Date(iso), "dateTime")).toBe(expected);
    expect(formatInstant(Date.parse(iso), "dateTime")).toBe(expected);
  });

  it("follows the household offset across the spring-forward gap", () => {
    expect(formatInstant("2026-03-08T07:59:59Z", "dateShort")).toBe(
      "Mar 7, 2026",
    );
    expect(formatInstant("2026-03-08T08:00:00Z", "dateShort")).toBe(
      "Mar 8, 2026",
    );
    // 01:59:59 PST, then the clock jumps to 03:00:00 PDT.
    expect(formatInstant("2026-03-08T09:59:59Z", "time")).toBe("1:59:59 AM");
    expect(formatInstant("2026-03-08T10:00:00Z", "time")).toBe("3:00:00 AM");
  });

  it("follows the household offset across the fall-back repeat hour", () => {
    expect(formatInstant("2026-11-01T06:59:59Z", "dateShort")).toBe(
      "Oct 31, 2026",
    );
    expect(formatInstant("2026-11-01T07:00:00Z", "dateShort")).toBe(
      "Nov 1, 2026",
    );
    // 01:30 occurs twice: once as PDT, once as PST.
    expect(formatInstant("2026-11-01T08:30:00Z", "time")).toBe("1:30:00 AM");
    expect(formatInstant("2026-11-01T09:30:00Z", "time")).toBe("1:30:00 AM");
    expect(formatInstant("2026-11-01T10:00:00Z", "time")).toBe("2:00:00 AM");
  });

  it("formats in an explicit zone when one is pinned", () => {
    expect(formatInstant("2026-06-12T03:00:00Z", "monthDay", "UTC")).toBe(
      "Jun 12",
    );
    expect(formatInstant("2026-06-12T03:00:00Z", "monthDay")).toBe("Jun 11");
  });

  it("renders Invalid Date for an unparseable instant, like Date#toLocaleString", () => {
    expect(formatInstant("not-a-date", "dateTime")).toBe("Invalid Date");
    expect(formatInstant(Number.NaN, "time")).toBe("Invalid Date");
  });
});

describe("formatCalendarDay", () => {
  it("never shifts a plain date across zones", () => {
    // parseISO/new Date("2026-01-05") would be UTC midnight = Jan 4 in PST.
    expect(formatCalendarDay("2026-01-05", "dateShort")).toBe("Jan 5, 2026");
    expect(formatCalendarDay("2026-07-22", "dateShort")).toBe("Jul 22, 2026");
    expect(formatCalendarDay("2026-03-08", "dateShort")).toBe("Mar 8, 2026");
    expect(formatCalendarDay("2026-11-01", "dateShort")).toBe("Nov 1, 2026");
  });

  it("formats a local or zoned calendar Date by its own components", () => {
    expect(formatCalendarDay(new Date(2026, 0, 5), "dateShort")).toBe(
      "Jan 5, 2026",
    );
    // A TZDate keeps its own zone; it must not be re-projected into ours.
    const tokyo = new TZDate(2026, 0, 5, 23, 30, "Asia/Tokyo");
    expect(formatCalendarDay(tokyo, "dateShort")).toBe("Jan 5, 2026");
    const auckland = new TZDate(2026, 0, 5, 0, 0, "Pacific/Auckland");
    expect(formatCalendarDay(auckland, "dateShort")).toBe("Jan 5, 2026");
  });

  it("hands back the raw string when it is not a plain date", () => {
    expect(formatCalendarDay("not-a-date", "dateShort")).toBe("not-a-date");
    expect(formatCalendarDay("2026-13-45", "dateShort")).toBe("2026-13-45");
    expect(formatCalendarDay("", "dateShort")).toBe("");
  });
});

// formatPlainDate is pinned across Rust, web, and Swift by
// `display-format.json`; these cases cover leap-year and malformed boundaries.
describe("formatPlainDate edge cases", () => {
  it.each([
    ["2026-01-05", "Jan 5, 2026"],
    ["2026-12-31", "Dec 31, 2026"],
    ["2024-02-29", "Feb 29, 2024"],
    ["2000-02-29", "Feb 29, 2000"],
    ["2026-04-30", "Apr 30, 2026"],
    ["0001-01-01", "Jan 1, 1"],
    ["0099-12-31", "Dec 31, 99"],
    ["9999-12-31", "Dec 31, 9999"],
  ])("formats valid %j -> %j", (value, expected) => {
    expect(formatPlainDate(value)).toBe(expected);
  });

  it.each([
    "0000-01-01",
    "2025-02-29",
    "1900-02-29",
    "2026-04-31",
    "2026-00-10",
    "2026-13-01",
    "2026-01-00",
    "2026-01-32",
    "2026-1-05",
    "2026/01/05",
    "2026-01-05T00:00",
    " 2026-01-05",
    "２０２６-01-05",
    "2026-01-0a",
    "+026-01-05",
    "",
    "not-a-date",
  ])("leaves invalid %j unchanged", (value) => {
    expect(formatPlainDate(value)).toBe(value);
  });

  it("handles every day of leap and common years consistently", () => {
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    for (const year of [2024, 2026, 1900, 2000]) {
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const daysInMonth = [
        31,
        leap ? 29 : 28,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
      ];
      for (let month = 1; month <= 12; month += 1) {
        const maxDay = daysInMonth[month - 1]!;
        for (let day = 0; day <= 32; day += 1) {
          const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
          const expected =
            day >= 1 && day <= maxDay
              ? `${months[month - 1]} ${day}, ${year}`
              : value;
          expect(formatPlainDate(value)).toBe(expected);
        }
      }
    }
  });
});

describe("formatLocalWallTime", () => {
  it.each(["0099-01-01T25:01", "2026-12-20T09:61", "2026-12-20T09:33:60"])(
    "preserves invalid wall times (%s)",
    (value) => {
      expect(formatLocalWallTime(value)).toBe(value);
      expect(localWallTimeDay(value)).toBeNull();
    },
  );

  it("formats valid early Gregorian years with non-lexical presets", () => {
    expect(formatCalendarDay("0099-01-01", "monthDay")).toBe("Jan 1");
  });

  it("formats ISO local wall-clock strings without timezone conversion", () => {
    expect(
      formatLocalWallTime("2026-12-13T14:15", { currentYear: "2026" }),
    ).toBe("Dec 13, 2:15 PM");
    expect(
      formatLocalWallTime("2025-12-13T00:05:30", { currentYear: "2026" }),
    ).toBe("Dec 13, 2025, 12:05 AM");
    expect(formatLocalWallTime("2026-12-20T09:33:01", { omitDate: true })).toBe(
      "9:33 AM",
    );
    expect(formatLocalWallTime("June 5 morning")).toBe("June 5 morning");
  });

  it("extracts literal calendar days for valid local wall-clock strings only", () => {
    expect(localWallTimeDay("2026-12-20T09:33:01")).toBe("2026-12-20");
    expect(localWallTimeDay("2026-02-30T09:33")).toBeNull();
    expect(localWallTimeDay("June 5 morning")).toBeNull();
  });
});
