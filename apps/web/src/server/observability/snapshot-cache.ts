import { eq, lte } from "drizzle-orm";
import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createLogger } from "~/server/observability/log";

const log = createLogger("observability-snapshot");
const refreshing = new Set<string>();
const failedUntil = new Map<string, number>();
const REFRESH_FAILURE_BACKOFF_MS = 60_000;

type StoredSnapshot = {
  version: number;
  payload: unknown;
  computedAt: string;
  dirty: boolean;
};

async function readPostgresSnapshot(
  db: Database,
  key: string,
): Promise<StoredSnapshot | null> {
  try {
    const [row] = await repositoryQueries(db)
      .select({
        version: observabilitySnapshot.version,
        payload: observabilitySnapshot.payload,
        computedAt: observabilitySnapshot.computedAt,
        dirty: observabilitySnapshot.dirty,
      })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, key))
      .limit(1);
    if (!row) return null;
    return {
      version: row.version,
      payload: row.payload,
      computedAt: row.computedAt.toISOString(),
      dirty: row.dirty,
    };
  } catch (error) {
    log.warn("Postgres observability snapshot read failed", { key, error });
    return null;
  }
}

async function writePostgresSnapshot(
  db: Database,
  key: string,
  version: number,
  payload: unknown,
  computedAt: Date,
): Promise<void> {
  try {
    await repositoryQueries(db)
      .insert(observabilitySnapshot)
      .values({
        key,
        version,
        payload,
        computedAt,
        dirty: false,
      })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        setWhere: lte(observabilitySnapshot.computedAt, computedAt),
        set: {
          version,
          payload,
          computedAt,
          dirty: false,
        },
      });
  } catch (error) {
    log.warn("Postgres observability snapshot write failed", { key, error });
  }
}

export async function readWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh = false,
  preferSnapshot = false,
  db?: Database,
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const serveNightSnapshot = nightMode && !(preferSnapshot && forceRefresh);
  const port = getDatabaseFreshnessPort();

  // Prefer the durable Postgres ObservabilitySnapshot table when db is supplied;
  // fall back to DatabaseFreshnessDO for compatibility and during cold starts.
  let snapshot: StoredSnapshot | null = db
    ? await readPostgresSnapshot(db, key)
    : null;
  if (!snapshot && port) {
    const doSnap = await port.readObservabilitySnapshot(key);
    if (doSnap) {
      snapshot = {
        version: doSnap.version,
        payload: doSnap.payload,
        computedAt: doSnap.computedAt,
        dirty: Boolean(doSnap.dirty),
      };
    }
  }

  const version = 1;
  let cached: T | null = null;
  const stale =
    !!snapshot &&
    (snapshot.dirty ||
      !(now.getTime() - Date.parse(snapshot.computedAt) < 300_000));
  if (
    snapshot?.version === version &&
    (serveNightSnapshot || (!forceRefresh && (preferSnapshot || !stale)))
  ) {
    try {
      const raw =
        typeof snapshot.payload === "string"
          ? JSON.parse(snapshot.payload)
          : snapshot.payload;
      cached = schema.parse(raw);
    } catch {
      // SILENT: A damaged snapshot is a cache miss. Night reads still avoid Postgres.
    }
  }
  const flags = {
    nightMode,
    quietHoursActive: nightMode,
    quietHoursUntil: until?.toISOString() ?? null,
  };
  const persistSnapshot = async (data: T, computedDate: Date) => {
    const computedAt = computedDate.toISOString();
    const writes: Promise<void>[] = [];
    if (db)
      writes.push(writePostgresSnapshot(db, key, version, data, computedDate));
    if (port) {
      writes.push(
        port
          .writeObservabilitySnapshot(
            key,
            version,
            JSON.stringify(data),
            computedAt,
          )
          .catch((error: unknown) => {
            log.warn("Observability DO snapshot write failed", { key, error });
          }),
      );
    }
    await Promise.all(writes);
  };

  if (serveNightSnapshot || cached !== null) {
    const backoffUntil = failedUntil.get(key) ?? 0;
    if (
      preferSnapshot &&
      !nightMode &&
      stale &&
      cached !== null &&
      (db || port) &&
      !refreshing.has(key) &&
      now.getTime() >= backoffUntil
    ) {
      refreshing.add(key);
      await afterResponse(async () => {
        try {
          const data = schema.parse(await compute());
          failedUntil.delete(key);
          await persistSnapshot(data, now);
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
        ...(cached !== null && stale ? { stale: true } : {}),
        computedAt: cached === null ? null : snapshot!.computedAt,
        fromCache: true,
      },
    };
  }
  // Parse strips fields outside the snapshot schema before they are stored.
  const data = schema.parse(await compute());
  failedUntil.delete(key);
  // An older, slower scan cannot supersede a more recent result.
  const computedDate = now;
  const computedAt = computedDate.toISOString();
  // The response does not wait on the snapshot write.
  if (db || port)
    await afterResponse(async () => {
      try {
        await persistSnapshot(data, computedDate);
      } catch (error) {
        log.warn("Observability snapshot write failed", { key, error });
      }
    });
  return { data, meta: { ...flags, computedAt, fromCache: false } };
}
