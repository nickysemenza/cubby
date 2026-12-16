import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse } from "~/server/cf-env";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { createLogger } from "~/server/observability/log";

const log = createLogger("observability-snapshot");

export async function readWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh = false,
  preferSnapshot = false,
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const port = getDatabaseFreshnessPort();
  const snapshot = await port?.readObservabilitySnapshot(key);
  const version = 1;
  let cached: T | null = null;
  const stale =
    !!snapshot &&
    (Boolean(snapshot.dirty) ||
      !(now.getTime() - Date.parse(snapshot.computedAt) < 300_000));
  if (
    snapshot?.version === version &&
    (nightMode || (!forceRefresh && (preferSnapshot || !stale)))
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
        ...(preferSnapshot && !nightMode && stale ? { stale: true } : {}),
        computedAt: cached === null ? null : snapshot!.computedAt,
        fromCache: true,
      },
    };
  // Parse strips fields outside the snapshot schema before they are stored.
  const data = schema.parse(await compute());
  const computedAt = now.toISOString();
  // The response does not wait on the snapshot write.
  if (port)
    await afterResponse(async () => {
      try {
        await port.writeObservabilitySnapshot(
          key,
          version,
          JSON.stringify(data),
          computedAt,
        );
      } catch (error) {
        log.warn("Observability snapshot write failed", { key, error });
      }
    });
  return { data, meta: { ...flags, computedAt, fromCache: false } };
}
