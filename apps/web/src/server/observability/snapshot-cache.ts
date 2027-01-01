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
/**
 * Refreshes running in this isolate. Workers cancels work after a response at
 * 30 seconds without running its cleanup, so a reservation also expires.
 */
const refreshing = new Map<string, { expiresAt: number }>();
const REFRESH_RESERVATION_MS = 60_000;
const refreshedAt = new Map<string, number>();
const isRefreshing = (key: string) =>
  (refreshing.get(key)?.expiresAt ?? 0) > Date.now();
const failedUntil = new Map<string, number>();
const REFRESH_FAILURE_BACKOFF_MS = 60_000;
const LIVE_SNAPSHOT_MIN_WRITE_INTERVAL_MS = 60_000;
const SNAPSHOT_VERSION = 1;

type StoredSnapshot = {
  version: number;
  payload: unknown;
  computedAt: string;
  dirty: boolean;
};

function parseComputedAtMs(computedAt: string): number {
  const ms = Date.parse(computedAt);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function snapshotsByFreshness(
  pgSnap: StoredSnapshot | null,
  doSnap: StoredSnapshot | null,
): StoredSnapshot[] {
  if (!pgSnap || !doSnap)
    return [pgSnap, doSnap].filter((item) => item !== null);
  const pgMs = parseComputedAtMs(pgSnap.computedAt);
  const doMs = parseComputedAtMs(doSnap.computedAt);
  if (doMs > pgMs) return [doSnap, pgSnap];
  if (pgMs > doMs) return [pgSnap, doSnap];
  // Carry invalidations from either store when both copies cover the same time.
  const dirty = pgSnap.dirty || doSnap.dirty;
  return [
    { ...pgSnap, dirty },
    { ...doSnap, dirty },
  ];
}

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

async function readDoSnapshot(
  port: NonNullable<ReturnType<typeof getDatabaseFreshnessPort>>,
  key: string,
  readOnly?: boolean,
): Promise<StoredSnapshot | null> {
  try {
    const doSnap = await port.readObservabilitySnapshot(key, readOnly);
    if (!doSnap) return null;
    return {
      version: doSnap.version,
      payload: doSnap.payload,
      computedAt: doSnap.computedAt,
      dirty: Boolean(doSnap.dirty),
    };
  } catch (error) {
    log.warn("Observability DO snapshot read failed", { key, error });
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

/** Starts, or queues, a refresh that runs after the response. */
export type ScheduleRefresh = (run: () => Promise<void>) => Promise<void>;

export async function readWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh = false,
  preferSnapshot = false,
  db?: Database,
  options?: {
    readonly nightForceRefresh?: boolean;
    /** Lets a caller reading many snapshots bound their refreshes together. */
    readonly scheduleRefresh?: ScheduleRefresh;
    /** A failed forced refresh serves the last good copy instead of throwing. */
    readonly keepLastGood?: boolean;
    /** Compute stale or missing daytime data without refreshing either store. */
    readonly readOnly?: boolean;
  },
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const serveNightSnapshot =
    nightMode &&
    !(preferSnapshot && forceRefresh && (options?.nightForceRefresh ?? false));
  const port = getDatabaseFreshnessPort();
  const snapshotDb = db;

  // Read durable Postgres and DatabaseFreshnessDO copies in parallel during
  // daytime and keep the fresher computedAt so a stale Postgres row never masks
  // a newer DO copy. Quiet-hours reads never wake Postgres.
  const [pgSnap, doSnap] = await Promise.all([
    snapshotDb && !serveNightSnapshot
      ? readPostgresSnapshot(snapshotDb, key)
      : Promise.resolve(null),
    port ? readDoSnapshot(port, key, options?.readOnly) : Promise.resolve(null),
  ]);
  const version = 1;
  const readCached = (acceptsStale: boolean) => {
    for (const snapshot of snapshotsByFreshness(pgSnap, doSnap)) {
      const stale =
        snapshot.dirty ||
        !(now.getTime() - parseComputedAtMs(snapshot.computedAt) < 300_000);
      if (snapshot.version !== version || (stale && !acceptsStale)) continue;
      try {
        const raw =
          typeof snapshot.payload === "string"
            ? JSON.parse(snapshot.payload)
            : snapshot.payload;
        const data = schema.parse(raw);
        if (data === null) continue;
        return { data, computedAt: snapshot.computedAt, stale };
      } catch (error) {
        log.warn("Observability snapshot failed schema parse", { key, error });
      }
    }
    return null;
  };
  const cached =
    forceRefresh && !serveNightSnapshot
      ? null
      : readCached(
          serveNightSnapshot || (preferSnapshot && !options?.readOnly),
        );
  const flags = {
    nightMode,
    quietHoursActive: nightMode,
    quietHoursUntil: until?.toISOString() ?? null,
  };
  const persistSnapshot = async (data: T, computedDate: Date) => {
    const computedAt = computedDate.toISOString();
    const writes: Promise<void>[] = [];
    if (snapshotDb)
      writes.push(
        writePostgresSnapshot(snapshotDb, key, version, data, computedDate),
      );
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
      !options?.readOnly &&
      preferSnapshot &&
      !nightMode &&
      cached?.stale &&
      (snapshotDb || port) &&
      !isRefreshing(key) &&
      now.getTime() >= backoffUntil
    ) {
      const scheduleRefresh = options?.scheduleRefresh ?? afterResponse;
      await scheduleRefresh(async () => {
        // A queued refresh may start after another visit already did this one.
        if (
          isRefreshing(key) ||
          (refreshedAt.get(key) ?? 0) > now.getTime() ||
          Date.now() < (failedUntil.get(key) ?? 0)
        )
          return;
        const reservation = { expiresAt: Date.now() + REFRESH_RESERVATION_MS };
        refreshing.set(key, reservation);
        try {
          const data = schema.parse(await compute());
          failedUntil.delete(key);
          await persistSnapshot(data, now);
          refreshedAt.set(key, Date.now());
        } catch (error) {
          failedUntil.set(key, Date.now() + REFRESH_FAILURE_BACKOFF_MS);
          log.warn("Observability snapshot refresh failed", { key, error });
        } finally {
          if (refreshing.get(key) === reservation) refreshing.delete(key);
        }
      });
    }
    return {
      data: cached?.data ?? null,
      meta: {
        ...flags,
        ...(cached?.stale ? { stale: true } : {}),
        computedAt: cached?.computedAt ?? null,
        fromCache: true,
      },
    };
  }
  let data: T;
  try {
    // Parse strips fields outside the snapshot schema before they are stored.
    data = schema.parse(await compute());
  } catch (error) {
    const lastGood =
      (forceRefresh || options?.readOnly) && options?.keepLastGood
        ? readCached(true)
        : null;
    if (!lastGood) throw error;
    log.warn("Observability snapshot refresh failed", { key, error });
    return {
      data: lastGood.data,
      meta: {
        ...flags,
        stale: true,
        computedAt: lastGood.computedAt,
        fromCache: true,
      },
    };
  }
  // An older, slower scan cannot supersede a more recent result.
  const computedDate = now;
  const computedAt = computedDate.toISOString();
  const meta = { ...flags, computedAt, fromCache: false };
  if (options?.readOnly) return { data, meta };
  failedUntil.delete(key);
  // The response does not wait on the snapshot write.
  if (snapshotDb || port)
    await afterResponse(async () => {
      try {
        await persistSnapshot(data, computedDate);
        refreshedAt.set(key, Date.now());
      } catch (error) {
        log.warn("Observability snapshot write failed", { key, error });
      }
    });
  return { data, meta };
}

/**
 * Compute live by day and serve the retained Durable Object snapshot only
 * during quiet hours. Daytime writes to the Durable Object are throttled so
 * frequent polls skip redundant writes while the retained copy is recent.
 */
export async function readLiveWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  options?: {
    readonly minWriteIntervalMs?: number;
    readonly readOnly?: boolean;
  },
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const port = getDatabaseFreshnessPort();
  const flags = {
    nightMode,
    quietHoursActive: nightMode,
    quietHoursUntil: until?.toISOString() ?? null,
  };

  if (nightMode) {
    const doSnap = port
      ? await readDoSnapshot(port, key, options?.readOnly)
      : null;
    let cached: { data: T; computedAt: string; stale: boolean } | null = null;
    if (doSnap && doSnap.version === SNAPSHOT_VERSION) {
      const stale =
        doSnap.dirty ||
        !(now.getTime() - parseComputedAtMs(doSnap.computedAt) < 300_000);
      try {
        const raw =
          typeof doSnap.payload === "string"
            ? JSON.parse(doSnap.payload)
            : doSnap.payload;
        const data = schema.parse(raw);
        if (data !== null) {
          cached = { data, computedAt: doSnap.computedAt, stale };
        }
      } catch (error) {
        log.warn("Observability snapshot failed schema parse", { key, error });
      }
    }
    return {
      data: cached?.data ?? null,
      meta: {
        ...flags,
        ...(cached?.stale ? { stale: true } : {}),
        computedAt: cached?.computedAt ?? null,
        fromCache: true,
      },
    };
  }

  const data = schema.parse(await compute());
  const computedAt = now.toISOString();
  if (port && !options?.readOnly) {
    const minInterval =
      options?.minWriteIntervalMs ?? LIVE_SNAPSHOT_MIN_WRITE_INTERVAL_MS;
    await afterResponse(async () => {
      try {
        const existing = await readDoSnapshot(port, key);
        const recent =
          existing !== null &&
          existing.version === SNAPSHOT_VERSION &&
          !existing.dirty &&
          now.getTime() - parseComputedAtMs(existing.computedAt) < minInterval;
        if (recent) return;
        await port.writeObservabilitySnapshot(
          key,
          SNAPSHOT_VERSION,
          JSON.stringify(data),
          computedAt,
        );
      } catch (error) {
        log.warn("Observability DO snapshot write failed", { key, error });
      }
    });
  }
  return { data, meta: { ...flags, computedAt, fromCache: false } };
}

/**
 * Unconditionally update a retained Durable Object snapshot after a committed
 * mutation (such as Run now at night, when Postgres is already awake).
 */
export async function writeNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  data: T,
  computedDate: Date = new Date(),
): Promise<void> {
  const port = getDatabaseFreshnessPort();
  if (!port) return;
  try {
    const parsed = schema.parse(data);
    await port.writeObservabilitySnapshot(
      key,
      SNAPSHOT_VERSION,
      JSON.stringify(parsed),
      computedDate.toISOString(),
    );
  } catch (error) {
    log.warn("Observability DO snapshot write failed", { key, error });
  }
}
