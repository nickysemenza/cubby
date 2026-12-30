import { eq, lte } from "drizzle-orm";
import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { afterResponse } from "~/server/cf-env";
import { boundedStaleDb, db as strongDb } from "~/server/db";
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

/**
 * Snapshot reads and writes must never use the bounded-stale cached pool:
 * `cubby_cached_read` is read-only (breaking snapshot upserts) and its 60s
 * query cache can return a stale Postgres row that masks a fresher DO copy.
 */
function strongSnapshotDb(db: Database): Database {
  return db === boundedStaleDb ? strongDb : db;
}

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
): Promise<StoredSnapshot | null> {
  try {
    const doSnap = await port.readObservabilitySnapshot(key);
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

export async function readWithNightSnapshot<T>(
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh = false,
  preferSnapshot = false,
  db?: Database,
  options?: { readonly nightForceRefresh?: boolean },
) {
  const now = new Date();
  const until = quietHoursEnd(now);
  const nightMode = until !== null;
  const serveNightSnapshot =
    nightMode &&
    !(preferSnapshot && forceRefresh && (options?.nightForceRefresh ?? true));
  const port = getDatabaseFreshnessPort();
  const snapshotDb = db ? strongSnapshotDb(db) : undefined;

  // Read durable Postgres and DatabaseFreshnessDO copies in parallel and keep
  // the fresher computedAt so a stale Postgres row never masks a newer DO copy.
  const [pgSnap, doSnap] = await Promise.all([
    snapshotDb ? readPostgresSnapshot(snapshotDb, key) : Promise.resolve(null),
    port ? readDoSnapshot(port, key) : Promise.resolve(null),
  ]);
  const version = 1;
  let cached: { data: T; computedAt: string; stale: boolean } | null = null;
  for (const snapshot of snapshotsByFreshness(pgSnap, doSnap)) {
    const stale =
      snapshot.dirty ||
      !(now.getTime() - parseComputedAtMs(snapshot.computedAt) < 300_000);
    if (
      snapshot.version !== version ||
      (!serveNightSnapshot && (forceRefresh || (!preferSnapshot && stale)))
    )
      continue;
    try {
      const raw =
        typeof snapshot.payload === "string"
          ? JSON.parse(snapshot.payload)
          : snapshot.payload;
      const data = schema.parse(raw);
      if (data === null) continue;
      cached = { data, computedAt: snapshot.computedAt, stale };
      break;
    } catch (error) {
      log.warn("Observability snapshot failed schema parse", { key, error });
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
      preferSnapshot &&
      !nightMode &&
      cached?.stale &&
      (snapshotDb || port) &&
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
      data: cached?.data ?? null,
      meta: {
        ...flags,
        ...(cached?.stale ? { stale: true } : {}),
        computedAt: cached?.computedAt ?? null,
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
  if (snapshotDb || port)
    await afterResponse(async () => {
      try {
        await persistSnapshot(data, computedDate);
      } catch (error) {
        log.warn("Observability snapshot write failed", { key, error });
      }
    });
  return { data, meta: { ...flags, computedAt, fromCache: false } };
}
