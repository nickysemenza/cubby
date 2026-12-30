import type { CalendarRangeOut } from "@cubby/schemas/calendar";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildCalendarFilters } from "./calendar-filters";
import {
  calendarRead,
  desktopRangeOptions,
  visibleCalendarKinds,
} from "./calendar-read";
import {
  calendarKinds,
  calendarSearchSchema,
  parseCalendarRecord,
} from "./calendar-search";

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

describe("calendar view scope", () => {
  const date = { anchorDate: "2028-02-29", today: "2028-02-29" };
  it("keeps an inherited grid selection while recovering Schedule", () => {
    const search = {
      period: "schedule",
      kinds: "meal",
      scheduleKinds: "task,planting",
      scheduleKindsExclude: "planting",
      members: "shared",
    };
    const client = new QueryClient();
    const schedule = buildCalendarFilters(client, search);
    expect(schedule.kinds).toEqual(["task", "planting"]);
    expect(schedule.kindsExclude).toEqual(["planting"]);
    expect(
      buildCalendarFilters(client, { ...search, period: "month" }).kinds,
    ).toEqual(["meal"]);
  });
  it("strips irrelevant Google restrictions without widening an event filter", () => {
    const input = calendarRead({
      ...date,
      period: "year",
      filters: {
        kindsExclude: ["event"],
        includeTimed: true,
        calendars: ["other"],
      },
    });
    expect(input.kind).toBe("overview");
    expect(input.input).not.toHaveProperty("calendars");
    expect(input.input).not.toHaveProperty("includeTimed");
    expect(input.input.kindsExclude).toEqual(["event"]);
  });
  it("drops event settings while a field filter excludes calendar events", () => {
    const read = calendarRead({
      ...date,
      period: "year",
      filters: {
        filters: { task: { searchQuery: "garden" } },
        includeTimed: true,
        calendars: ["other"],
      },
    });
    expect(read.input).not.toHaveProperty("calendars");
    expect(read.input).not.toHaveProperty("includeTimed");
    expect(read.input.filters?.task?.searchQuery).toBe("garden");
  });

  it("reads a leap-year timeline without any Google filters", () => {
    const read = calendarRead({
      ...date,
      period: "schedule",
      scheduleZoom: "month",
      filters: {
        includeTimed: true,
        includeRecurring: false,
        calendars: ["work"],
        calendarsExclude: ["holidays"],
      },
    });
    expect(read).toMatchObject({
      kind: "timeline",
      input: { startDate: "2027-09-01", endDateExclusive: "2028-09-01" },
    });
    for (const key of [
      "includeTimed",
      "includeRecurring",
      "calendars",
      "calendarsExclude",
    ])
      expect(read.input).not.toHaveProperty(key);
  });
});

describe("calendar scope isolation", () => {
  it("projects every source mask without losing the empty set or leaking grid kinds to Schedule", () => {
    const client = new QueryClient();
    for (let mask = 0; mask < 2 ** calendarKinds.length; mask++) {
      const shown = calendarKinds.filter((_, index) => mask & (1 << index));
      const hidden = calendarKinds.filter((kind) => !shown.includes(kind));
      for (const params of [
        { kindsExclude: hidden.join(",") || undefined },
        ...(shown.length ? [{ kinds: shown.join(",") }] : []),
      ]) {
        const filters = buildCalendarFilters(client, params);
        const read = calendarRead({
          anchorDate: "2026-12-14",
          today: "2026-12-14",
          period: "year",
          filters,
        });
        expect(visibleCalendarKinds(read.input, false)).toEqual(shown);
        expect(visibleCalendarKinds(read.input, true)).toEqual(
          shown.filter((kind) => kind === "task" || kind === "planting"),
        );
        expect(read.input.includeTimed).toBe(
          shown.includes("event") ? false : undefined,
        );
      }
    }
  });

  it("does not compile view options as source fields or widen unknown links", () => {
    const search = calendarSearchSchema.parse({
      period: "schedule",
      scheduleZoom: "year",
      scheduleLayout: "arbitrary",
      kinds: "unknown",
    });
    expect(search.scheduleZoom).toBeUndefined();
    expect(search.scheduleLayout).toBeUndefined();
    expect(
      buildCalendarFilters(new QueryClient(), search).kindsExclude,
    ).toEqual(calendarKinds);
  });

  it("defaults orders to mine, honors orders=everyone, and drops it for member filters, schedule, and locked kinds", () => {
    const client = new QueryClient();
    const date = { anchorDate: "2026-12-14", today: "2026-12-14" };

    expect(calendarSearchSchema.parse({}).orders).toBeUndefined();
    expect(calendarSearchSchema.parse({ orders: "everyone" }).orders).toBe(
      "everyone",
    );
    expect(calendarSearchSchema.parse({ orders: "invalid" }).orders).toBe(
      undefined,
    );

    const mineFilters = buildCalendarFilters(client, {});
    expect(mineFilters.orders).toBe("mine");
    expect(
      calendarRead({ ...date, period: "month", filters: mineFilters }).input
        .orders,
    ).toBe("mine");
    expect(
      calendarRead({ ...date, period: "quarter", filters: mineFilters }).input
        .orders,
    ).toBe("mine");
    expect(
      calendarRead({ ...date, period: "schedule", filters: mineFilters }).input,
    ).not.toHaveProperty("orders");
    expect(
      calendarRead({
        ...date,
        period: "month",
        lockedKinds: ["spending"],
        filters: mineFilters,
      }).input,
    ).not.toHaveProperty("orders");

    const everyoneFilters = buildCalendarFilters(client, {
      orders: "everyone",
    });
    expect(everyoneFilters.orders).toBe("everyone");
    expect(
      calendarRead({ ...date, period: "month", filters: everyoneFilters }).input
        .orders,
    ).toBe("everyone");

    const memberFilters = buildCalendarFilters(client, { members: "shared" });
    expect(memberFilters.orders).toBeUndefined();
    expect(
      calendarRead({ ...date, period: "month", filters: memberFilters }).input,
    ).not.toHaveProperty("orders");

    // Embedded entity calendar passes no orders field and gets no default.
    expect(
      calendarRead({ ...date, period: "month", lockedKinds: ["meal"] }).input,
    ).not.toHaveProperty("orders");
  });
});

it("keeps a late response from replacing the selected event mask", async () => {
  const client = new QueryClient();
  const window = { startDate: "2026-12-01", endDateExclusive: "2027-01-01" };
  const earlier = desktopRangeOptions({ ...window, includeTimed: false });
  const current = desktopRangeOptions({ ...window, includeTimed: true });
  const slow = Promise.withResolvers<CalendarRangeOut>();
  const cancelled = vi.fn();
  const observer = new QueryObserver(client, {
    ...earlier,
    queryFn: ({ signal }) => {
      signal.addEventListener("abort", cancelled);
      return slow.promise;
    },
  });
  const stop = observer.subscribe(() => undefined);
  try {
    const selected = { items: [], days: {}, plantingSeasons: [] };
    observer.setOptions({ ...current, queryFn: async () => selected });
    await observer.refetch();
    expect(cancelled).toHaveBeenCalledOnce();
    slow.resolve({ items: [], days: {} });
    await slow.promise;
    expect(observer.getCurrentResult().data).toEqual(selected);
    expect(client.getQueryData(earlier.queryKey)).toBeUndefined();
    expect(client.getQueryData(current.queryKey)).toEqual(selected);
  } finally {
    stop();
    client.clear();
  }
});

it("discards impossible URL dates while retaining valid leap days", () => {
  expect(
    calendarSearchSchema.parse({ date: "2026-02-31", day: "2026-02-29" }),
  ).toMatchObject({ date: undefined, day: undefined });
  expect(calendarSearchSchema.parse({ day: "2028-02-29" }).day).toBe(
    "2028-02-29",
  );
});
