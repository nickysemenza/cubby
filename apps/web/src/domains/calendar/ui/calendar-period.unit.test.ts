import { TZDate } from "@date-fns/tz";
import { describe, expect, it } from "vite-plus/test";

import { formatPlainDate } from "~/lib/plain-date";

import {
  defaultCalendarPeriod,
  formatCalendarPeriodTitle,
  getCalendarPeriodRange,
  resolveCalendarPeriod,
  shiftCalendarPeriod,
} from "./calendar-period";

const zone = "America/Los_Angeles";

describe("calendar period", () => {
  it("fits a leap year inside the server range budget without querying padding", () => {
    const range = getCalendarPeriodRange(new TZDate(2028, 7, 14, zone), "year");
    expect(formatPlainDate(range.visibleStart)).toBe("2028-01-01");
    expect(formatPlainDate(range.visibleEnd)).toBe("2029-01-01");
    expect(
      formatCalendarPeriodTitle(range.activeStart, "year", range.activeEnd),
    ).toBe("2028");
  });

  it("ends 3-month and 6-month spans with the anchor month and navigates by the complete span", () => {
    const anchor = new TZDate(2026, 10, 30, zone);
    const quarter = getCalendarPeriodRange(anchor, "quarter");
    const half = getCalendarPeriodRange(anchor, "half-year");
    expect(formatPlainDate(quarter.activeStart)).toBe("2026-09-01");
    expect(formatPlainDate(quarter.activeEnd)).toBe("2026-12-01");
    expect(formatPlainDate(half.activeStart)).toBe("2026-06-01");
    expect(formatPlainDate(half.activeEnd)).toBe("2026-12-01");
    expect(quarter.visibleStart).toEqual(quarter.activeStart);
    expect(quarter.visibleEnd).toEqual(quarter.activeEnd);
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "quarter", 1))).toBe(
      "2027-02-01",
    );
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "half-year", -1))).toBe(
      "2026-05-01",
    );
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "year", 1))).toBe(
      "2027-01-01",
    );
    expect(
      formatCalendarPeriodTitle(half.activeStart, "half-year", half.activeEnd),
    ).toBe("Jun–Nov 2026");
    const acrossYears = getCalendarPeriodRange(
      new TZDate(2027, 1, 14, zone),
      "half-year",
    );
    expect(
      formatCalendarPeriodTitle(
        acrossYears.activeStart,
        "half-year",
        acrossYears.activeEnd,
      ),
    ).toBe("Sep 2026–Feb 2027");
  });

  it("snaps 4 weeks to the anchor week and spans twenty-eight days", () => {
    const range = getCalendarPeriodRange(
      new TZDate(2026, 11, 24, 12, 0, 0, zone),
      "4-weeks",
    );

    expect(formatPlainDate(range.activeStart)).toBe("2026-12-20");
    expect(formatPlainDate(range.activeEnd)).toBe("2027-01-17");
    expect(range.visibleStart).toEqual(range.activeStart);
    expect(range.visibleEnd).toEqual(range.activeEnd);
    expect(
      formatCalendarPeriodTitle(range.activeStart, "4-weeks", range.activeEnd),
    ).toBe("Dec 20, 2026–Jan 16, 2027");
  });

  it("builds an exact Sunday-to-Sunday week across spring-forward", () => {
    const range = getCalendarPeriodRange(
      new TZDate(2026, 2, 11, 12, 0, 0, zone),
      "week",
    );

    expect(formatPlainDate(range.activeStart)).toBe("2026-03-08");
    expect(formatPlainDate(range.activeEnd)).toBe("2026-03-15");
    expect(range.visibleStart).toEqual(range.activeStart);
    expect(formatPlainDate(range.visibleEnd)).toBe("2026-03-22");
    expect(range.activeEnd.getTime() - range.activeStart.getTime()).toBe(
      167 * 60 * 60_000,
    );
  });

  it("reads only the weeks a month touches", () => {
    const range = getCalendarPeriodRange(
      new TZDate(2026, 6, 14, 12, 0, 0, zone),
      "month",
    );

    expect(formatPlainDate(range.activeStart)).toBe("2026-07-01");
    expect(formatPlainDate(range.activeEnd)).toBe("2026-08-01");
    expect(formatPlainDate(range.visibleStart)).toBe("2026-06-28");
    expect(formatPlainDate(range.visibleEnd)).toBe("2026-08-02");
  });

  it("anchors Schedule to the calendar month without six-week grid padding", () => {
    const anchor = new TZDate(2026, 6, 14, 12, 0, 0, zone);
    const range = getCalendarPeriodRange(anchor, "schedule");

    expect(formatPlainDate(range.activeStart)).toBe("2026-07-01");
    expect(formatPlainDate(range.activeEnd)).toBe("2026-08-01");
    expect(range.visibleStart).toEqual(range.activeStart);
    expect(range.visibleEnd).toEqual(range.activeEnd);
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "schedule", 1))).toBe(
      "2026-08-14",
    );
  });

  it("snaps a fortnight to the anchor week and spans fourteen days", () => {
    const range = getCalendarPeriodRange(
      new TZDate(2026, 7, 20, 12, 0, 0, zone),
      "fortnight",
    );

    expect(formatPlainDate(range.activeStart)).toBe("2026-08-16");
    expect(formatPlainDate(range.activeEnd)).toBe("2026-08-30");
    // The 2x7 grid queries exactly what it paints - no six-week padding.
    expect(range.visibleStart).toEqual(range.activeStart);
    expect(range.visibleEnd).toEqual(range.activeEnd);
  });

  it("steps by the selected period across a year boundary", () => {
    const anchor = new TZDate(2026, 11, 30, 12, 0, 0, zone);

    expect(formatPlainDate(shiftCalendarPeriod(anchor, "week", 1))).toBe(
      "2027-01-06",
    );
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "month", 1))).toBe(
      "2027-01-30",
    );
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "fortnight", 1))).toBe(
      "2027-01-13",
    );
    expect(formatPlainDate(shiftCalendarPeriod(anchor, "fortnight", -1))).toBe(
      "2026-12-16",
    );
  });

  it("formats compact same-month, cross-month, and cross-year week labels", () => {
    expect(
      formatCalendarPeriodTitle(
        new TZDate(2026, 7, 16, 0, 0, 0, zone),
        "week",
        new TZDate(2026, 7, 23, 0, 0, 0, zone),
      ),
    ).toBe("Aug 16–22, 2026");
    expect(
      formatCalendarPeriodTitle(
        new TZDate(2026, 7, 30, 0, 0, 0, zone),
        "week",
        new TZDate(2026, 8, 6, 0, 0, 0, zone),
      ),
    ).toBe("Aug 30–Sep 5, 2026");
    expect(
      formatCalendarPeriodTitle(
        new TZDate(2026, 11, 27, 0, 0, 0, zone),
        "week",
        new TZDate(2027, 0, 3, 0, 0, 0, zone),
      ),
    ).toBe("Dec 27, 2026–Jan 2, 2027");
  });

  it("labels a fortnight by its range, not the anchor month", () => {
    expect(
      formatCalendarPeriodTitle(
        new TZDate(2026, 7, 16, 0, 0, 0, zone),
        "fortnight",
        new TZDate(2026, 7, 30, 0, 0, 0, zone),
      ),
    ).toBe("Aug 16–29, 2026");
    expect(
      formatCalendarPeriodTitle(
        new TZDate(2026, 7, 30, 0, 0, 0, zone),
        "fortnight",
        new TZDate(2026, 8, 13, 0, 0, 0, zone),
      ),
    ).toBe("Aug 30–Sep 12, 2026");
  });

  it("opens Week first on phones while keeping Month available and 4-weeks on desktop", () => {
    expect(defaultCalendarPeriod(true)).toBe("week");
    expect(defaultCalendarPeriod(false)).toBe("4-weeks");
    expect(resolveCalendarPeriod(undefined, true)).toBe("week");
    expect(resolveCalendarPeriod("month", true)).toBe("month");
    expect(resolveCalendarPeriod("4-weeks", true)).toBe("4-weeks");
    expect(resolveCalendarPeriod("schedule", true)).toBe("schedule");
    expect(resolveCalendarPeriod("year", true)).toBe("month");
    expect(resolveCalendarPeriod("quarter", true)).toBe("month");
    expect(resolveCalendarPeriod(undefined, false)).toBe("4-weeks");
    expect(resolveCalendarPeriod("year", false)).toBe("year");
  });
});

describe("Schedule zoom", () => {
  it.each(["day", "week", "month"] as const)(
    "pages contiguous windows at %s scale",
    (zoom) => {
      const anchor = new TZDate(2028, 1, 29, zone);
      const range = getCalendarPeriodRange(anchor, "schedule", zoom);
      const next = getCalendarPeriodRange(
        shiftCalendarPeriod(anchor, "schedule", 1, zoom),
        "schedule",
        zoom,
      );
      const previous = getCalendarPeriodRange(
        shiftCalendarPeriod(anchor, "schedule", -1, zoom),
        "schedule",
        zoom,
      );
      expect(formatPlainDate(next.activeStart)).toBe(
        formatPlainDate(range.activeEnd),
      );
      expect(formatPlainDate(previous.activeEnd)).toBe(
        formatPlainDate(range.activeStart),
      );
    },
  );
});
