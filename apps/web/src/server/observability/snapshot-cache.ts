import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";

export async function readWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh = false,
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const port = getDatabaseFreshnessPort();
  const snapshot = await port?.readObservabilitySnapshot(key);
  const version = 1;
  let cached: T | null = null;
  if (
    snapshot?.version === version &&
    (nightMode ||
      (!forceRefresh &&
        !snapshot.dirty &&
        now.getTime() - Date.parse(snapshot.computedAt) < 300_000))
  ) {
    try {
      cached = schema.parse(JSON.parse(snapshot.payload));
    } catch {
      // SILENT: A damaged snapshot is a cache miss. Night reads still avoid Postgres.
    }
  }
  const flags = {
    nightMode,
    quietHoursActive: nightMode,
    quietHoursUntil: until?.toISOString() ?? null,
  };
  if (nightMode || cached !== null)
    return {
      data: cached,
      meta: {
        ...flags,
        computedAt: cached === null ? null : snapshot!.computedAt,
        fromCache: true,
      },
    };
  const data = schema.parse(await compute());
  const computedAt = now.toISOString();
  await port?.writeObservabilitySnapshot(
    key,
    version,
    JSON.stringify(data),
    computedAt,
  );
  return { data, meta: { ...flags, computedAt, fromCache: false } };
}
