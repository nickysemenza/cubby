import { calendarOverviewScale } from "@cubby/schemas/calendar";
import { describe, expect, it } from "vite-plus/test";

import { calendarHeatLegend, calendarHeatReading } from "./calendar-heat";
import {
  continuousColumns,
  DAY_HEADER_PADDING_PX,
  fitDayHeader,
  overviewChipPriority,
} from "./calendar-overview-model";

it("orders repeated local hours by instant and keeps all-day events below appointments", () => {
  const priority = (startAt: string | null) =>
    overviewChipPriority(
      {
        kind: "event",
        id: "sample",
        title: "Appointment",
        startDate: "2026-11-01",
        endDateExclusive: "2026-11-02",
        allDay: !startAt,
        recurring: false,
        startAt,
        calendars: [{ id: "demo", name: "Demo", color: "#008000" }],
      },
      "2026-11-01",
    );
  expect(priority("2026-11-01T08:45:00Z")).toBeGreaterThan(
    priority("2026-11-01T09:15:00Z"),
  );
  expect(priority("2026-11-01T09:15:00Z")).toBeGreaterThan(priority(null));
});

describe("continuousColumns", () => {
  it("steps at the 60px-per-column boundary and clamps the extremes", () => {
    expect(continuousColumns(320, 48)).toBe(10);
    expect(continuousColumns(767, 48)).toBe(11);
    expect(continuousColumns(768, 48)).toBe(12);
    expect(continuousColumns(2560, 48)).toBe(31);
  });
});

describe("fitDayHeader", () => {
  const parts = { month: 0, date: 14, weekday: 8, dots: 3, figure: 34 };

  it("keeps a whole figure, dropping the weekday then dots first", () => {
    expect(fitDayHeader(200, parts)).toEqual({
      month: false,
      date: true,
      weekday: true,
      dots: 3,
      figure: "whole",
    });
    // Room for date + figure + one dot only.
    const tight = 2 + DAY_HEADER_PADDING_PX + 14 + 3 + 34 + 3 + 4;
    expect(fitDayHeader(tight, parts)).toEqual({
      month: false,
      date: true,
      weekday: false,
      dots: 1,
      figure: "whole",
    });
  });

  it("preserves meal dots before the weekday, with or without a figure", () => {
    expect(fitDayHeader(71, parts)).toMatchObject({
      weekday: false,
      dots: 1,
      figure: "whole",
    });
    expect(fitDayHeader(27, { ...parts, dots: 1, figure: 0 })).toMatchObject({
      weekday: false,
      dots: 1,
      figure: "none",
    });
  });

  it("shows a mark, never partial digits, when the figure cannot fit", () => {
    const fit = fitDayHeader(DAY_HEADER_PADDING_PX + 14 + 3 + 20, parts);
    expect(fit.figure).toBe("mark");
    expect(fit.weekday).toBe(false);
  });

  it("reserves room for the mark even when the month and date alone fit", () => {
    expect(fitDayHeader(40, { ...parts, month: 22, date: 7 })).toMatchObject({
      month: true,
      date: false,
      figure: "mark",
    });
  });

  it("lets the month name stand for the 1st, except on today", () => {
    const first = { ...parts, month: 24, figure: 0, dots: 0, weekday: 0 };
    const narrow = DAY_HEADER_PADDING_PX + 33;
    expect(fitDayHeader(narrow, first)).toMatchObject({
      month: true,
      date: false,
    });
    expect(fitDayHeader(narrow, { ...first, today: true })).toMatchObject({
      month: false,
      date: true,
    });
  });
});

describe("calendar heat reading", () => {
  const day = {
    actualSpend: 320,
    plannedSpend: 80,
    mealCount: 2,
    busyCount: 6,
  };

  it("reads spend with a planned corner mark over a recorded fill", () => {
    const reading = calendarHeatReading(
      "spend",
      day,
      "2026-11-10",
      "2026-11-18",
    );
    expect(reading).toMatchObject({
      value: 320,
      planned: 80,
      step: 3,
      plannedMarker: true,
      hatched: false,
    });
    expect(reading.spoken).toMatch(
      /^Spend: \$320(\.00)? spent, \$80(\.00)? planned$/,
    );
  });

  it("keeps a planned credit beside recorded spend or on its own", () => {
    for (const actualSpend of [100, 0]) {
      const reading = calendarHeatReading(
        "spend",
        { ...day, actualSpend, plannedSpend: -20 },
        "2026-11-10",
        "2026-11-18",
      );
      expect(reading.spoken).toMatch(/[-−]\$20(\.00)? planned$/);
      expect(reading.plannedMarker).toBe(actualSpend > 0);
      expect(reading.hatched).toBe(actualSpend === 0);
    }
  });

  it("hatches planned with nothing recorded and gives refunds a true minus", () => {
    expect(
      calendarHeatReading(
        "spend",
        { ...day, actualSpend: 0 },
        "2026-11-20",
        "2026-11-18",
      ),
    ).toMatchObject({
      step: 0,
      hatched: true,
      plannedMarker: false,
      figure: null,
    });
    const refund = calendarHeatReading(
      "spend",
      { ...day, actualSpend: -30, plannedSpend: 0 },
      "2026-11-10",
      "2026-11-18",
    );
    expect(refund.step).toBe(0);
    expect(refund.figure?.startsWith("−")).toBe(true);
    expect(refund.spoken).toContain("refunded");
  });

  it("counts meals logged up to today and planned after, and caps Busy", () => {
    expect(
      calendarHeatReading("cooking", day, "2026-11-18", "2026-11-18"),
    ).toMatchObject({ value: 2, planned: 0 });
    expect(
      calendarHeatReading("cooking", day, "2026-11-19", "2026-11-18"),
    ).toMatchObject({ value: 0, planned: 2, hatched: true });
    expect(
      calendarHeatReading("busyness", day, "2026-11-10", "2026-11-18"),
    ).toMatchObject({ value: 6, step: 5, planned: 0 });
    expect(calendarHeatLegend("busyness")).toContain(
      "not counting meals, all-day events and ongoing spans",
    );
  });

  it("reads an absent day as empty", () => {
    expect(
      calendarHeatReading("spend", undefined, "2026-11-10", "2026-11-18"),
    ).toMatchObject({ value: 0, planned: 0, step: 0, figure: null });
  });
});

describe("calendarOverviewScale", () => {
  it("picks the scale from the window length", () => {
    expect(
      calendarOverviewScale({
        startDate: "2026-10-01",
        endDateExclusive: "2027-01-01",
      }),
    ).toBe("quarter");
    expect(
      calendarOverviewScale({
        startDate: "2026-07-01",
        endDateExclusive: "2027-01-01",
      }),
    ).toBe("half-year");
    expect(
      calendarOverviewScale({
        startDate: "2026-01-01",
        endDateExclusive: "2027-01-01",
      }),
    ).toBe("year");
  });
});
