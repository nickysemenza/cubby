import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildCalendarFilters } from "./calendar-filters";
import { calendarRead } from "./calendar-read";
import { calendarSearchSchema, parseCalendarRecord } from "./calendar-search";

vi.mock("./calendar-filter-specs", () => ({
  calendarEntityFilterSpecs: () => [],
}));

describe("Google Calendar search", () => {
  it("retains one-valued URL flags after TanStack parses them as numbers", () => {
    expect(
      calendarSearchSchema.parse({
        timed: 0,
        hideRecurring: 1,
        calendarsExclude: "holiday,personal",
        yearLayout: "months",
      }),
    ).toMatchObject({
      timed: "0",
      hideRecurring: "1",
      calendarsExclude: "holiday,personal",
      yearLayout: "months",
    });
  });

  it("drops unknown layouts and preserves event occurrence keys", () => {
    expect(
      calendarSearchSchema.parse({ yearLayout: "agenda" }).yearLayout,
    ).toBeUndefined();
    expect(parseCalendarRecord("event:occurrence:2026-12-14")).toEqual({
      kind: "event",
      id: "occurrence:2026-12-14",
    });
    expect(parseCalendarRecord("unknown:123")).toBeUndefined();
  });

  it("reads Events in the kind filter and keeps calendar exclusions at the range level", () => {
    const filters = buildCalendarFilters(new QueryClient(), {
      kinds: "event",
      calendarsExclude: "holiday,holiday,shared",
      hideRecurring: "1",
    });
    expect(filters).toMatchObject({
      kinds: ["event"],
      calendarsExclude: ["holiday", "shared"],
      includeRecurring: false,
    });
  });

  it("omits timed events by default for Year and honors explicit filters", () => {
    const date = { anchorDate: "2026-12-14", today: "2026-12-14" };
    expect(calendarRead({ ...date, period: "year" }).input.includeTimed).toBe(
      false,
    );
    expect(
      calendarRead({ ...date, period: "week" }).input.includeTimed,
    ).toBeUndefined();
    expect(
      calendarRead({
        ...date,
        period: "year",
        filters: {
          includeTimed: true,
          includeRecurring: false,
          calendarsExclude: ["holiday"],
        },
      }).input,
    ).toMatchObject({
      includeTimed: true,
      includeRecurring: false,
      calendarsExclude: ["holiday"],
    });
  });
});
