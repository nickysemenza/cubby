import { describe, expect, it } from "vite-plus/test";

import vectors from "@cubby/schemas/golden-vectors/calendar-period.json";
import { epochDayOf, plainDateOfEpochDay } from "./days";
import {
  CALENDAR_VIEW_PERIODS,
  type CalendarViewPeriod,
  calendarPeriodRange,
  MAX_CALENDAR_RANGE_DAYS,
  shiftCalendarPeriodAnchor,
} from "./period";

const periodOf = (value: string): CalendarViewPeriod => {
  const period = CALENDAR_VIEW_PERIODS.find((known) => known === value);
  if (!period) throw new Error(`Unknown period ${value}`);
  return period;
};

describe("calendar period golden vectors", () => {
  it.each(vectors.cases)("$period at $anchor", (vector) => {
    const anchor = epochDayOf(vector.anchor);
    const period = periodOf(vector.period);
    const range = calendarPeriodRange(anchor, period);
    expect({
      activeStart: plainDateOfEpochDay(range.activeStart),
      activeEnd: plainDateOfEpochDay(range.activeEnd),
      visibleStart: plainDateOfEpochDay(range.visibleStart),
      visibleEnd: plainDateOfEpochDay(range.visibleEnd),
      previous: plainDateOfEpochDay(
        shiftCalendarPeriodAnchor(anchor, period, -1),
      ),
      next: plainDateOfEpochDay(shiftCalendarPeriodAnchor(anchor, period, 1)),
    }).toEqual({
      activeStart: vector.activeStart,
      activeEnd: vector.activeEnd,
      visibleStart: vector.visibleStart,
      visibleEnd: vector.visibleEnd,
      previous: vector.previous,
      next: vector.next,
    });
    expect(range.visibleEnd - range.visibleStart).toBeLessThanOrEqual(
      MAX_CALENDAR_RANGE_DAYS,
    );
  });
});
