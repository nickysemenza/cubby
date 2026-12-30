import { recordSyncActivity } from "@cubby/schemas/sync-activity";
import { expect, it } from "vite-plus/test";

import { cumulativeRecords, pagesInLastHour } from "./source-sync-card";

const at = (clock: string) => `2026-12-26T${clock}.000Z`;

// Failure mode: a stalled backfill draws as steady progress.
it("draws a pause flat and names it, and counts only the trailing hour", () => {
  const activity = [
    { at: at("10:01:00"), records: 5 },
    { at: at("10:04:59"), records: 3 },
    { at: at("20:00:00"), records: 2 },
  ].reduce(
    (seen, page) => recordSyncActivity(seen, page),
    recordSyncActivity(undefined, { at: at("10:00:00"), records: 1 }),
  );
  expect(activity).toEqual([
    { at: at("10:00:00"), pages: 3, records: 9 },
    { at: at("20:00:00"), pages: 1, records: 2 },
  ]);

  const now = Date.parse(at("20:30:00"));
  const { points, total, gap } = cumulativeRecords(activity, now);
  expect(points).toEqual([
    { time: Date.parse(at("10:00:00")) / 1_000, value: 0 },
    { time: Date.parse(at("10:05:00")) / 1_000, value: 9 },
    { time: Date.parse(at("20:00:00")) / 1_000, value: 9 },
    { time: Date.parse(at("20:05:00")) / 1_000, value: 11 },
    { time: now / 1_000, value: 11 },
  ]);
  expect(total).toBe(11);
  expect(gap).toEqual({
    from: Date.parse(at("10:05:00")),
    ms: 9 * 3_600_000 + 55 * 60_000,
  });
  expect(pagesInLastHour(activity, now)).toBe(1);
});
