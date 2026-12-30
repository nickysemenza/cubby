import { z } from "zod";

const count = z.int().nonnegative();

/** Days of daily sync history a source card shows, today included. */
export const SYNC_ACTIVITY_DAYS = 30;

/** One household day of a source's sync work: pages read, syncs run or searches finished. */
export const syncActivityDay = z.object({ day: z.iso.date(), count });
export type SyncActivityDay = z.infer<typeof syncActivityDay>;

/** Backfill pages that landed inside one five-minute bucket; empty buckets are absent. */
export const syncActivityBucket = z.object({
  at: z.iso.datetime({ offset: true }),
  pages: count,
  records: count,
});
export type SyncActivityBucket = z.infer<typeof syncActivityBucket>;
export const SYNC_ACTIVITY_BUCKET_MS = 5 * 60_000;
/** Bounds the Run's stored progress; the oldest buckets drop first. */
const MAX_BUCKETS = 300;

/** Adds one landed page to its bucket without mutating `activity`. */
export function recordSyncActivity(
  activity: readonly SyncActivityBucket[] | undefined,
  page: { at: string; records: number },
): SyncActivityBucket[] {
  const start =
    Math.floor(Date.parse(page.at) / SYNC_ACTIVITY_BUCKET_MS) *
    SYNC_ACTIVITY_BUCKET_MS;
  const at = new Date(start).toISOString();
  const previous = activity ?? [];
  const last = previous.at(-1);
  if (last && Date.parse(last.at) === start)
    return [
      ...previous.slice(0, -1),
      { at, pages: last.pages + 1, records: last.records + page.records },
    ];
  return [...previous, { at, pages: 1, records: page.records }].slice(
    -MAX_BUCKETS,
  );
}
