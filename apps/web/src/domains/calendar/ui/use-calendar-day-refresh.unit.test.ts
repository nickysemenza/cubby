import type { CalendarRangeOut } from "@cubby/schemas/calendar";
import {
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";

import { refreshCalendarDay } from "./use-calendar-day-refresh";

const week = { startDate: "2026-12-06", endDateExclusive: "2026-12-13" };
const nextWeek = { startDate: "2026-12-13", endDateExclusive: "2026-12-20" };
const read = (rolledTo?: string): CalendarRangeOut => ({
  items: [],
  days: {},
  ...(rolledTo && {
    rollForward: { date: rolledTo, itemIds: [], overflowCount: 0 },
  }),
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

it("keeps the last good window under today's key while offline, then re-reads it", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-10T20:00:00Z") });
  const client = new QueryClient();
  client.mount();
  const yesterday = calendar.range.queryKey({
    ...week,
    rollForwardTo: "2026-12-10",
  });
  const today = calendar.range.queryOptions({
    ...week,
    rollForwardTo: "2026-12-11",
  });
  const held = read("2026-12-10");
  client.setQueryData(yesterday, held);

  vi.setSystemTime(new Date("2026-12-11T20:00:00Z"));
  onlineManager.setOnline(false);
  await refreshCalendarDay(client, "2026-12-11");
  expect(client.getQueryData(today.queryKey)).toBe(held);

  const fresh = read("2026-12-11");
  const observer = new QueryObserver(client, {
    ...today,
    networkMode: "online",
    refetchOnMount: (query) => query.state.isInvalidated,
    queryFn: async () => fresh,
  });
  const stop = observer.subscribe(() => undefined);
  expect(observer.getCurrentResult()).toMatchObject({
    data: held,
    fetchStatus: "paused",
  });
  onlineManager.setOnline(true);
  await vi.waitFor(() =>
    expect(client.getQueryData(today.queryKey)).toEqual(fresh),
  );
  stop();
  client.unmount();
  client.clear();
});

it("uses the most recent rolled answer and preserves a newer destination", async () => {
  const client = new QueryClient();
  const key = (rollForwardTo: string) =>
    calendar.range.queryKey({ ...week, rollForwardTo });
  const times = (day: string) => Date.parse(`${day}T20:00:00Z`);
  client.setQueryData(key("2026-12-09"), read("2026-12-09"), {
    updatedAt: times("2026-12-09"),
  });
  const latest = read("2026-12-10");
  client.setQueryData(key("2026-12-10"), latest, {
    updatedAt: times("2026-12-10"),
  });

  await refreshCalendarDay(client, "2026-12-11");
  expect(client.getQueryData(key("2026-12-11"))).toEqual(latest);

  const fresh = read("2026-12-11");
  client.setQueryData(key("2026-12-11"), fresh, {
    updatedAt: times("2026-12-11"),
  });
  await refreshCalendarDay(client, "2026-12-11");
  expect(client.getQueryData(key("2026-12-11"))).toEqual(fresh);
  client.clear();
});

it("re-reads a window without today once per day", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-10T20:00:00Z") });
  const client = new QueryClient();
  const queryFn = vi.fn(async () => read());
  const observer = new QueryObserver(client, {
    ...calendar.range.queryOptions(nextWeek),
    queryFn,
  });
  const stop = observer.subscribe(() => undefined);
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeTruthy());
  await refreshCalendarDay(client, "2026-12-10");
  expect(queryFn).toHaveBeenCalledTimes(1);

  vi.setSystemTime(new Date("2026-12-11T20:00:00Z"));
  await refreshCalendarDay(client, "2026-12-11");
  await refreshCalendarDay(client, "2026-12-11");
  expect(queryFn).toHaveBeenCalledTimes(2);
  stop();
  client.clear();
});
