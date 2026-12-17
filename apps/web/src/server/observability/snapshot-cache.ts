import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse } from "~/server/cf-env";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { createLogger } from "~/server/observability/log";

const log = createLogger("observability-snapshot");
const refreshing = new Set<string>();
const failedUntil = new Map<string, number>();
const REFRESH_FAILURE_BACKOFF_MS = 60_000;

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
  const serveNightSnapshot = nightMode && !(preferSnapshot && forceRefresh);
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
    (serveNightSnapshot || (!forceRefresh && (preferSnapshot || !stale)))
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
  if (serveNightSnapshot || cached !== null) {
    const backoffUntil = failedUntil.get(key) ?? 0;
    if (
      preferSnapshot &&
      !nightMode &&
      stale &&
      cached !== null &&
      port &&
      !refreshing.has(key) &&
      now.getTime() >= backoffUntil
    ) {
      refreshing.add(key);
      await afterResponse(async () => {
        try {
          const data = schema.parse(await compute());
          failedUntil.delete(key);
          await port.writeObservabilitySnapshot(
            key,
            version,
            JSON.stringify(data),
            new Date().toISOString(),
          );
        } catch (error) {
          failedUntil.set(key, Date.now() + REFRESH_FAILURE_BACKOFF_MS);
          log.warn("Observability snapshot refresh failed", { key, error });
        } finally {
          refreshing.delete(key);
        }
      });
    }
    return {
      data: cached,
      meta: {
        ...flags,
        ...(preferSnapshot && cached !== null && stale ? { stale: true } : {}),
        computedAt: cached === null ? null : snapshot!.computedAt,
        fromCache: true,
      },
    };
  }
  // Parse strips fields outside the snapshot schema before they are stored.
  const data = schema.parse(await compute());
  failedUntil.delete(key);
  const computedAt = new Date().toISOString();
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
