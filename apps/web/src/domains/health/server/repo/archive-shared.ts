import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { arrayElement } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { healthReading, healthReadingTombstone } from "~/server/db/schema";

export const UUID_QUERY_CHUNK_SIZE = 2_000;
export const SLEEP_ANALYSIS = "HKCategoryTypeIdentifierSleepAnalysis";
export const HEART_RATE = "HKQuantityTypeIdentifierHeartRate";

interface HealthStreamLockOptions {
  memberId: LedgerPartyId;
  type: string;
  memberMode?: "shared" | "exclusive";
  /**
   * When true, `SLEEP_ANALYSIS` and `HEART_RATE` both lock the canonical pair
   * `[SLEEP_ANALYSIS, HEART_RATE]` in that order to prevent deadlocks between
   * sleep and heart-rate writers that cross-read each other for `sleepingHrBpm`.
   */
  pairSleepAndHeartRate?: boolean;
  /**
   * Optional per-object `"health-archive-object"` exclusive lock acquired LAST
   * (after `"health-member"` and `"health-type"`).
   */
  archiveObjectKey?: string;
}

function resolveHealthTypeLockKeys(
  memberId: LedgerPartyId,
  type: string,
  pairSleepAndHeartRate: boolean,
): string[] {
  if (
    pairSleepAndHeartRate &&
    (type === SLEEP_ANALYSIS || type === HEART_RATE)
  ) {
    return [`${memberId}/${SLEEP_ANALYSIS}`, `${memberId}/${HEART_RATE}`];
  }
  return [`${memberId}/${type}`];
}

/**
 * Acquire `"health-type"` exclusive advisory transaction lock(s) for a member
 * and stream type in canonical order. Callers must already hold the enclosing
 * `"health-member"` advisory lock in the active transaction.
 */
export async function acquireHealthTypeLocks(
  txClient: Pick<RepositoryQueryClient, "execute">,
  memberId: LedgerPartyId,
  type: string,
  options?: { pairSleepAndHeartRate?: boolean },
): Promise<void> {
  const keys = resolveHealthTypeLockKeys(
    memberId,
    type,
    options?.pairSleepAndHeartRate ?? false,
  );
  for (const key of keys) {
    await advisoryXactLock(txClient, "health-type", key);
  }
}

/**
 * Open a transaction and acquire Health stream advisory locks in strict
 * deadlock-free order:
 * 1. `"health-member"` (`shared` by default, or `exclusive` when requested)
 * 2. `"health-type"` exclusive lock(s) (canonical `[SLEEP_ANALYSIS, HEART_RATE]`
 *    pair when `pairSleepAndHeartRate` is true and `type` is either of them)
 * 3. `"health-archive-object"` exclusive lock if `archiveObjectKey` is provided.
 */
export function withHealthStreamLocks<T>(
  db: Database,
  locks: HealthStreamLockOptions,
  fn: (tx: Database, txClient: ReturnType<typeof getDb>) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (tx) => {
    const txClient = getDb(tx);
    await advisoryXactLock(
      txClient,
      "health-member",
      locks.memberId,
      locks.memberMode ?? "shared",
    );
    await acquireHealthTypeLocks(txClient, locks.memberId, locks.type, {
      pairSleepAndHeartRate: locks.pairSleepAndHeartRate,
    });
    if (locks.archiveObjectKey !== undefined) {
      await advisoryXactLock(
        txClient,
        "health-archive-object",
        locks.archiveObjectKey,
      );
    }
    return fn(tx, txClient);
  });
}

/**
 * Load `HealthReadingTombstone` entries for `uuids` in bounded chunks,
 * returning a map keyed by lowercase-normalized UUID -> `activeMonthKey`.
 */
export async function loadTombstonesForUuids(
  client: ReturnType<typeof getDb>,
  streamId: number,
  uuids: readonly string[],
): Promise<Map<string, string | null>> {
  const tombstoneByUuid = new Map<string, string | null>();
  if (uuids.length === 0) return tombstoneByUuid;
  for (let i = 0; i < uuids.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = uuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const rows = await client
      .select({
        uuid: healthReadingTombstone.uuid,
        activeMonthKey: healthReadingTombstone.activeMonthKey,
      })
      .from(healthReadingTombstone)
      .where(
        and(
          eq(healthReadingTombstone.streamId, streamId),
          inArray(healthReadingTombstone.uuid, chunk),
        ),
      );
    for (const row of rows) {
      tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
    }
  }
  return tombstoneByUuid;
}

/**
 * Load hot `HealthReading` presence (separating legacy `start IS NULL`
 * tombstones) and `HealthReadingTombstone` state for `uuids` in bounded chunks.
 */
export async function loadHotAndTombstoneState(
  client: ReturnType<typeof getDb>,
  streamId: number,
  uuids: readonly string[],
): Promise<{
  hotSet: Set<string>;
  hotLegacyTombstones: Set<string>;
  tombstoneByUuid: Map<string, string | null>;
}> {
  const hotSet = new Set<string>();
  const hotLegacyTombstones = new Set<string>();
  const tombstoneByUuid = new Map<string, string | null>();
  if (uuids.length === 0) {
    return { hotSet, hotLegacyTombstones, tombstoneByUuid };
  }
  for (let i = 0; i < uuids.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = uuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const [hotRows, chunkTombstones] = await Promise.all([
      client
        .select({ uuid: healthReading.uuid, start: healthReading.start })
        .from(healthReading)
        .where(
          and(
            eq(healthReading.streamId, streamId),
            inArray(healthReading.uuid, chunk),
          ),
        ),
      loadTombstonesForUuids(client, streamId, chunk),
    ]);
    for (const row of hotRows) {
      const uuid = row.uuid.toLowerCase();
      hotSet.add(uuid);
      if (row.start === null) hotLegacyTombstones.add(uuid);
    }
    for (const [uuid, activeMonthKey] of chunkTombstones) {
      tombstoneByUuid.set(uuid, activeMonthKey);
    }
  }
  return { hotSet, hotLegacyTombstones, tombstoneByUuid };
}

/**
 * Load all stream tombstones and hot shadow UUIDs (`start IS NULL` or within
 * `[rangeStart, rangeEnd)`) for dual-source cold/hot snapshot reads.
 */
export async function loadMonthTombstonesAndHotShadow(
  client: ReturnType<typeof getDb>,
  streamId: number,
  rangeStart: Date,
  rangeEnd: Date,
): Promise<{
  tombstoneByUuid: Map<string, string | null>;
  hotShadowSet: Set<string>;
}> {
  const [tombstoneRows, hotOverrides] = await Promise.all([
    client
      .select({
        uuid: healthReadingTombstone.uuid,
        activeMonthKey: healthReadingTombstone.activeMonthKey,
      })
      .from(healthReadingTombstone)
      .where(eq(healthReadingTombstone.streamId, streamId)),
    client
      .select({ uuid: healthReading.uuid })
      .from(healthReading)
      .where(
        and(
          eq(healthReading.streamId, streamId),
          or(
            isNull(healthReading.start),
            and(
              gte(healthReading.start, rangeStart),
              lt(healthReading.start, rangeEnd),
            ),
          ),
        ),
      ),
  ]);
  const tombstoneByUuid = new Map<string, string | null>();
  for (const row of tombstoneRows) {
    tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
  }
  const hotShadowSet = new Set<string>();
  for (const row of hotOverrides) {
    hotShadowSet.add(row.uuid.toLowerCase());
  }
  return { tombstoneByUuid, hotShadowSet };
}

/**
 * Format an ordered Postgres array literal for parallel `unnest(...)` batches,
 * preserving `NULL` positions and UTC timestamp strings without trailing `Z`.
 */
export function orderedArrayLiteral(
  values: readonly (string | number | Date | null | undefined)[],
): string {
  return `{${values
    .map((v) =>
      v === null || v === undefined
        ? "NULL"
        : arrayElement(
            v instanceof Date ? v.toISOString().replace("Z", "") : String(v),
          ),
    )
    .join(",")}}`;
}

/**
 * Return true when an archived sample from `monthKey` is live (neither shadowed
 * by a hot `HealthReading` row nor permanently deleted / moved to another month
 * in `HealthReadingTombstone`).
 */
export function isLiveSampleSurvivor(
  uuid: string,
  monthKey: string,
  hotSet: ReadonlySet<string>,
  tombstoneByUuid: ReadonlyMap<string, string | null>,
): boolean {
  const key = uuid.toLowerCase();
  if (hotSet.has(key)) return false;
  const activeMonth = tombstoneByUuid.get(key);
  if (activeMonth === undefined) return true;
  return activeMonth === monthKey;
}
