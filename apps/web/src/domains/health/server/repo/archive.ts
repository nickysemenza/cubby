import type { R2Bucket } from "@cloudflare/workers-types";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  HealthBatch,
  HealthPart,
  HealthProgress,
} from "@cubby/schemas/health";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  LedgerPartyId,
  LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  min,
  or,
  notExists,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { aggregateSleepByWakeDate } from "~/domains/plot/sleep-aggregation";
import { lbToKg } from "~/lib/body-weight";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { getArchiveBucket } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { arrayElement, textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDaySql,
  householdDayRangeConditions,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  device,
  deviceInstall,
  coachingCheckIn,
  coachingDailyState,
  coachingDiaryDay,
  coachingReplayState,
  healthArchiveDeletion,
  healthArchiveFailure,
  healthArchiveSegment,
  healthConnection as connection,
  healthCoverage as coverage,
  healthDay,
  healthOrigin as origin,
  healthReading as reading,
  healthReadingLocator,
  healthReadingPart as part,
  healthReadingTombstone,
  healthStream as stream,
  ledgerParty,
  type HealthDaySleep,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { isDirectMember } from "~/server/lib/member-actor";
import { createLogger } from "~/server/observability/log";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { joinDetail, originHash, splitDetail } from "./detail-codec";
import {
  UUID_QUERY_CHUNK_SIZE,
  computeDateExtrema,
  drainPendingHealthArchiveDeletions,
  ensureHealthOrigins,
  findCandidateLiveSegmentsForUuids,
  monthKeyBounds,
  readArchiveSegmentRecords,
  recomputeCoverageBounds,
  streamArchiveSegmentRecords,
  utcMonthKey,
  type ArchivedHealthSample,
} from "./health-archive-r2";

const log = createLogger("health-archive");

function denied(): never {
  throw createAppError(
    "HOUSEHOLD_MEMBER_REQUIRED",
    "This action requires an authorized Health connection.",
  );
}
export async function requireHealthAccess(
  db: Database,
  actor: ActorContext,
  memberId: LedgerPartyId,
  purpose: "read" | "history",
) {
  const owner = await currentMemberLedgerParty(db, actor);
  if (!owner || (purpose === "history" && owner.id !== memberId)) denied();
  assertHealthReader(actor);
}

function assertHealthReader(actor: ActorContext) {
  if (!isDirectMember(actor)) denied();
}
export async function archiveMember(
  context: AuthenticatedOperationContext,
  member?: LedgerPartyShortcode,
) {
  const { db, actorContext: actor } = context;
  const owner = await currentMemberLedgerParty(db, actor);
  if (!owner) denied();
  assertHealthReader(actor);
  if (member && member !== owner.shortcode) {
    const [target] = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.shortcode, member),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      );
    if (!target) denied();
    return { id: target.id, shortcode: member, owner: false };
  }
  return { id: owner.id, shortcode: owner.shortcode, owner: true };
}

// Connection changes take the member's health lock exclusively. Uploads share
// it, so a disconnect or erase still waits for in-flight pages, while pages for
// different types commit in parallel. The lock is advisory, never the
// LedgerParty row, so health pages never queue mail admission or member edits.
async function ownerWrite<T>(
  context: AuthenticatedOperationContext,
  run: (db: Database, id: LedgerPartyId) => Promise<T>,
  lock: "update" | "share" = "update",
) {
  const actor = context.actorContext;
  if (!isDirectMember(actor)) denied();
  return withTransactionDatabase(context.db, async (db) => {
    const [owner] = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.userId, actor.userId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      );
    if (!owner) denied();
    await advisoryXactLock(
      getDb(db),
      "health-member",
      owner.id,
      lock === "share" ? "shared" : "exclusive",
    );
    // Re-check liveness under the advisory lock so an erase, disconnect, or
    // soft-delete that committed while we waited refuses this write.
    const [verified] = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.id, owner.id),
          eq(ledgerParty.userId, actor.userId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      );
    if (!verified) denied();
    return run(db, verified.id);
  });
}
async function checkInstall(
  db: Database,
  actor: ActorContext,
  id: LedgerPartyId,
) {
  if (!actor.deviceId || !actor.deviceInstallId) denied();
  const [owned] = await getDb(db)
    .select({ id: deviceInstall.id })
    .from(deviceInstall)
    .innerJoin(device, eq(deviceInstall.deviceId, device.id))
    .where(
      and(
        eq(deviceInstall.id, actor.deviceInstallId),
        eq(device.id, actor.deviceId),
        eq(device.ledgerPartyId, id),
        eq(device.platform, "ios"),
        notDeleted(deviceInstall),
        notDeleted(device),
      ),
    )
    .for("share");
  if (!owned) denied();
  return owned.id;
}
const memberStreams = (db: Database, id: LedgerPartyId) =>
  getDb(db)
    .select({ id: stream.id })
    .from(stream)
    .where(eq(stream.memberId, id));
// A partial upload must never be assembled from bytes left by an older connection.
async function discardStagedParts(db: Database, id: LedgerPartyId) {
  const client = getDb(db);
  await client.delete(part).where(
    and(
      inArray(part.streamId, memberStreams(db, id)),
      notExists(
        client
          .select({ uuid: reading.uuid })
          .from(reading)
          .where(
            and(
              eq(reading.streamId, part.streamId),
              eq(reading.uuid, part.uuid),
              isNotNull(reading.start),
            ),
          ),
      ),
    ),
  );
}
// The caller holds this member and type's advisory lock, so ids are never created twice.
async function ensureStream(
  db: Database,
  memberId: LedgerPartyId,
  type: string,
) {
  const client = getDb(db);
  const [known] = await client
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.memberId, memberId), eq(stream.type, type)));
  if (known) return known.id;
  const [created] = await client
    .insert(stream)
    .values({
      memberId,
      type,
      daysRolledUp: true,
      rollupVersion: CURRENT_HEALTH_ROLLUP_VERSION,
    })
    .returning({ id: stream.id });
  return created!.id;
}
export function connectHealth(
  context: AuthenticatedOperationContext,
  input: { types: string[]; generation: string },
) {
  return ownerWrite(context, async (db, memberId) => {
    const actor = context.actorContext;
    const types = [...new Set(input.types)];
    const installId = await checkInstall(db, actor, memberId);
    const client = getDb(db);
    const [prior] = await client
      .select()
      .from(connection)
      .where(
        and(
          eq(connection.memberId, memberId),
          eq(connection.generation, input.generation),
        ),
      );
    if (prior) {
      if (
        prior.revokedAt ||
        prior.installId !== installId ||
        prior.userId !== actor.userId ||
        types.some((type) => !prior.types.includes(type))
      )
        denied();
      // A newer iPhone build can drop a type without restarting the import.
      if (types.length < prior.types.length) {
        const checks =
          prior.checks?.filter((check) => types.includes(check.type)) ?? null;
        const run =
          prior.run &&
          prior.run.active.every((type) => types.includes(type)) &&
          (!prior.run.next || types.includes(prior.run.next))
            ? prior.run
            : null;
        await client
          .update(connection)
          .set({
            types,
            checks,
            run,
            reportedAt: checks?.length || run ? prior.reportedAt : null,
          })
          .where(
            and(
              eq(connection.memberId, memberId),
              eq(connection.generation, input.generation),
            ),
          );
        await client
          .delete(coverage)
          .where(
            and(
              eq(coverage.memberId, memberId),
              eq(coverage.count, 0),
              notInArray(coverage.type, types),
            ),
          );
      }
      return;
    }
    await client
      .update(connection)
      .set({ revokedAt: new Date(), types: [], checks: null, run: null })
      .where(
        and(eq(connection.memberId, memberId), isNull(connection.revokedAt)),
      );
    await discardStagedParts(db, memberId);
    await client.insert(connection).values({
      memberId,
      userId: actor.userId,
      installId,
      generation: input.generation,
      types,
    });
    await client
      .update(coverage)
      .set({ complete: false })
      .where(eq(coverage.memberId, memberId));
  });
}
async function invalidateCoachingReplay(
  db: Database,
  memberId: LedgerPartyId,
  earliestDate?: string,
) {
  const client = getDb(db);
  // Advance the tuple revision while ownerWrite holds this member's advisory lock.
  await client
    .update(ledgerParty)
    .set({ updatedAt: sql`${ledgerParty.updatedAt}` })
    .where(eq(ledgerParty.id, memberId));
  await client
    .delete(coachingDailyState)
    .where(
      earliestDate
        ? and(
            eq(coachingDailyState.memberId, memberId),
            gte(coachingDailyState.date, earliestDate),
          )
        : eq(coachingDailyState.memberId, memberId),
    );
  await client
    .insert(coachingReplayState)
    .values({
      memberId,
      algorithmVersion: "",
      earliestDirtyDate: earliestDate ?? "0001-01-01",
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: coachingReplayState.memberId,
      set: {
        earliestDirtyDate: earliestDate
          ? sql`CASE WHEN ${coachingReplayState.earliestDirtyDate} IS NULL THEN ${earliestDate} ELSE LEAST(${coachingReplayState.earliestDirtyDate}, ${earliestDate}) END`
          : "0001-01-01",
        updatedAt: sql`GREATEST(clock_timestamp(), ${coachingReplayState.updatedAt} + interval '1 microsecond')`,
      },
    });
}

// Keep the member's decision and accepted budget, but remove observations and
// free-text calculations that could reconstruct an erased weigh-in.
async function forgetWeightEvidence(
  db: Database,
  memberId: LedgerPartyId,
  from?: string,
) {
  const client = getDb(db);
  await client
    .update(coachingCheckIn)
    .set({
      proposal: sql`${coachingCheckIn.proposal} || '{"trendWeightKg":null,"trendWeightStartKg":null,"weightVelocityKgPerWeek":null,"expenditureKcal":null,"expenditureUncertaintyKcal":null,"weighInDays14":0,"explanationSteps":[]}'::jsonb`,
    })
    .where(
      and(
        eq(coachingCheckIn.memberId, memberId),
        from ? gte(coachingCheckIn.checkInDate, from) : undefined,
      ),
    );
}

export async function disconnectHealth(
  context: AuthenticatedOperationContext,
  erase: boolean,
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  await ownerWrite(context, async (db, id) => {
    const client = getDb(db);
    await client
      .update(connection)
      .set({ revokedAt: new Date(), types: [], checks: null, run: null })
      .where(activeConnection(id));
    if (!erase) {
      await discardStagedParts(db, id);
      return;
    }
    await forgetWeightEvidence(db, id);
    await invalidateCoachingReplay(db, id);
    await client
      .delete(coachingDiaryDay)
      .where(eq(coachingDiaryDay.memberId, id));
    const streams = memberStreams(db, id);
    // Enqueue ALL non-erased segments (including supersededAt IS NOT NULL whose
    // R2 deletion hasn't drained yet) into HealthArchiveDeletion.
    const segmentRows = await client
      .select({ objectKey: healthArchiveSegment.objectKey })
      .from(healthArchiveSegment)
      .where(
        and(
          inArray(healthArchiveSegment.streamId, streams),
          isNull(healthArchiveSegment.erasedAt),
        ),
      );
    if (segmentRows.length > 0) {
      await client
        .insert(healthArchiveDeletion)
        .values(
          segmentRows.map((row) => ({
            objectKey: row.objectKey,
            memberId: id,
          })),
        )
        .onConflictDoNothing();
    }
    // Always drain any pending outbox deletions for this member after commit,
    // even when segmentRows is empty (retries after prior R2 errors or crashes).
    await runAfterCommit(db, async (committedDb) => {
      await drainPendingHealthArchiveDeletions(committedDb, bucket, {
        memberId: id,
      });
    });
    await client
      .delete(healthArchiveFailure)
      .where(inArray(healthArchiveFailure.streamId, streams));
    await client
      .delete(healthReadingTombstone)
      .where(inArray(healthReadingTombstone.streamId, streams));
    await client
      .delete(healthReadingLocator)
      .where(inArray(healthReadingLocator.streamId, streams));
    await client
      .delete(healthArchiveSegment)
      .where(inArray(healthArchiveSegment.streamId, streams));
    await client.delete(part).where(inArray(part.streamId, streams));
    await client.delete(reading).where(inArray(reading.streamId, streams));
    await client.delete(healthDay).where(inArray(healthDay.streamId, streams));
    await client.delete(origin).where(inArray(origin.streamId, streams));
    await client.delete(stream).where(eq(stream.memberId, id));
    await client.delete(coverage).where(eq(coverage.memberId, id));
  });
}
const orderedArrayLiteral = (
  values: readonly (string | number | Date | null | undefined)[],
) =>
  `{${values
    .map((v) =>
      v === null || v === undefined
        ? "NULL"
        : arrayElement(
            v instanceof Date ? v.toISOString().replace("Z", "") : String(v),
          ),
    )
    .join(",")}}`;

const SLEEP_ANALYSIS = "HKCategoryTypeIdentifierSleepAnalysis";
const HEART_RATE = "HKQuantityTypeIdentifierHeartRate";
const ACTIVITY_SUMMARY_MIN_DATE = new Date("2014-01-01T00:00:00.000Z");

const isRollupStreamType = (type: string) =>
  type.startsWith(QUANTITY_PREFIX) ||
  type === ACTIVITY_SUMMARY ||
  type === SLEEP_ANALYSIS;

function addAffectedSleepWakeDates(
  target: Set<string>,
  start: Date,
  end: Date | null,
) {
  const startDay = householdLocalDate(start);
  const endDay = householdLocalDate(end && end > start ? end : start);
  const from = shiftPlainDate(startDay, -1);
  const to = shiftPlainDate(endDay, 1);
  let day = from;
  // Cap pathological multi-week intervals while covering every real sleep span.
  for (let steps = 0; day <= to && steps < 60; steps++) {
    target.add(day);
    day = shiftPlainDate(day, 1);
  }
}

const COLD_DELETE_INLINE_SCAN_MAX_SEGMENTS = 12;
const COLD_DELETE_INLINE_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const RECONCILE_TOMBSTONE_BATCH_SIZE = 5_000;
const FOREGROUND_PROBE_CONCURRENCY = 4;

/**
 * Run a read-only metadata+hot snapshot inside a single `REPEATABLE READ READ ONLY`
 * transaction so callers can exit Postgres before performing any R2 `bucket.get` I/O
 * without risking concurrent archival+pruning dropping a month between queries.
 * When already inside an enclosing transaction (e.g. `uploadHealth` holding stream
 * advisory locks), reuses the caller's transaction directly.
 */
async function withRepeatableReadSnapshot<T>(
  db: Database,
  fn: (snapshotDb: Database) => Promise<T>,
): Promise<T> {
  if (boundTransaction(db)) {
    return fn(db);
  }
  return withTransactionDatabase(db, async (txDb) => {
    await getDb(txDb).execute(
      sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
    );
    return fn(txDb);
  });
}

/**
 * Load authoritative cold-archived samples for a stream from live
 * `HealthArchiveSegment`s (`supersededAt IS NULL AND erasedAt IS NULL`)
 * matching `segmentWindowCondition`, filtering out samples that do not match
 * `sampleFilter`, are shadowed by hot `HealthReading` rows, or are masked by
 * `HealthReadingTombstone` (`activeMonthKey IS NULL` or moved to another month).
 * Returns `[]` with zero R2 I/O whenever no live segments overlap the window.
 */
async function loadColdArchivedSamples(
  db: Database,
  streamId: number,
  segmentWindowCondition: SQL,
  sampleFilter: (sample: ArchivedHealthSample) => boolean,
  bucket: R2Bucket | undefined,
): Promise<ArchivedHealthSample[]> {
  const client = getDb(db);
  const segments = await client
    .select({
      monthKey: healthArchiveSegment.monthKey,
      objectKey: healthArchiveSegment.objectKey,
    })
    .from(healthArchiveSegment)
    .where(
      and(
        eq(healthArchiveSegment.streamId, streamId),
        isNull(healthArchiveSegment.erasedAt),
        isNull(healthArchiveSegment.supersededAt),
        segmentWindowCondition,
      ),
    )
    .orderBy(desc(healthArchiveSegment.monthKey));
  if (segments.length === 0) return [];
  if (!bucket) {
    throw new Error(
      `ARCHIVE_BUCKET is required to rehydrate ${segments.length} cold archived segment(s) for stream ${streamId}.`,
    );
  }

  const candidates: Array<{ monthKey: string; sample: ArchivedHealthSample }> =
    [];
  for (const seg of segments) {
    const records = await readArchiveSegmentRecords(bucket, seg.objectKey);
    if (!records) {
      throw new Error(
        `Archive object ${seg.objectKey} missing from R2 while rehydrating HealthDay.`,
      );
    }
    for (const rec of records) {
      if (!sampleFilter(rec)) continue;
      candidates.push({
        monthKey: seg.monthKey,
        sample: { ...rec, uuid: rec.uuid.toLowerCase() },
      });
    }
  }
  if (candidates.length === 0) return [];

  const uniqueUuids = [...new Set(candidates.map((c) => c.sample.uuid))];
  const hotSet = new Set<string>();
  const tombstoneByUuid = new Map<string, string | null>();
  for (let i = 0; i < uniqueUuids.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = uniqueUuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const [hotRows, tombstoneRows] = await Promise.all([
      client
        .select({ uuid: reading.uuid })
        .from(reading)
        .where(
          and(eq(reading.streamId, streamId), inArray(reading.uuid, chunk)),
        ),
      client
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
        ),
    ]);
    for (const row of hotRows) hotSet.add(row.uuid.toLowerCase());
    for (const row of tombstoneRows) {
      tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
    }
  }

  const loaded: ArchivedHealthSample[] = [];
  const seen = new Set<string>();
  for (const { monthKey, sample } of candidates) {
    if (seen.has(sample.uuid) || hotSet.has(sample.uuid)) continue;
    if (tombstoneByUuid.has(sample.uuid)) {
      const activeMonth = tombstoneByUuid.get(sample.uuid);
      if (activeMonth === null || activeMonth !== monthKey) continue;
    }
    seen.add(sample.uuid);
    loaded.push(sample);
  }
  return loaded;
}

async function upsertSleepHealthDays(
  db: Database,
  memberId: LedgerPartyId,
  streamId: number,
  window: { dates: ReadonlySet<string> } | { from: string; to: string },
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  const client = getDb(db);
  const targetDates = "dates" in window ? [...window.dates].sort() : null;
  const from = "from" in window ? window.from : targetDates?.[0];
  const to = "to" in window ? window.to : targetDates?.at(-1);
  if (!from || !to) return;

  const queryStartDate = householdDateTime(shiftPlainDate(from, -2));
  const queryEndDate = householdDateTime(shiftPlainDate(to, 2));
  const queryStart = queryStartDate.toISOString();
  const queryEnd = queryEndDate.toISOString();
  const [rows, coldSamples] = await Promise.all([
    client
      .select({
        start: reading.start,
        end: reading.end,
        label: reading.label,
      })
      .from(reading)
      .where(
        and(
          eq(reading.streamId, streamId),
          isNotNull(reading.label),
          isNotNull(reading.start),
          isNotNull(reading.end),
          lte(reading.start, reading.end),
          sql`tsrange(${reading.start}, ${reading.end}, '[]') && tsrange((${queryStart}::timestamptz AT TIME ZONE 'UTC'), (${queryEnd}::timestamptz AT TIME ZONE 'UTC'), '[)')`,
        ),
      ),
    loadColdArchivedSamples(
      db,
      streamId,
      and(
        lt(healthArchiveSegment.minStart, queryEndDate),
        gte(healthArchiveSegment.maxEnd, queryStartDate),
      )!,
      (sample) => {
        if (sample.label === null) return false;
        const sMs = Date.parse(sample.start);
        const eMs = Date.parse(sample.end);
        return (
          sMs <= eMs &&
          sMs < queryEndDate.getTime() &&
          eMs >= queryStartDate.getTime()
        );
      },
      bucket,
    ),
  ]);

  const samples = [
    ...rows.flatMap((r) =>
      r.start && r.end ? [{ start: r.start, end: r.end, label: r.label }] : [],
    ),
    ...coldSamples.flatMap((s) =>
      s.label !== null
        ? [{ start: new Date(s.start), end: new Date(s.end), label: s.label }]
        : [],
    ),
  ];
  const aggregated = aggregateSleepByWakeDate(samples, {
    dateFrom: from,
    dateTo: to,
  });

  const targetDateSet = targetDates ? new Set(targetDates) : null;
  const nights = [...aggregated.values()].filter(
    (night) => !targetDateSet || targetDateSet.has(night.wakeDate),
  );

  const hrByDay =
    nights.length > 0
      ? await readSleepingHeartRate(
          db,
          memberId,
          nights.flatMap(({ wakeDate, asleepIntervals }) =>
            asleepIntervals.map((interval) => ({ wakeDate, ...interval })),
          ),
          bucket,
        )
      : new Map<string, number>();

  const now = new Date();
  if (nights.length > 0) {
    const values = nights.map((night) => {
      const sleep: HealthDaySleep = {
        asleepDeep: night.stages.asleepDeep,
        asleepCore: night.stages.asleepCore,
        asleepREM: night.stages.asleepREM,
        asleepUnspecified: night.stages.asleepUnspecified,
        awake: night.stages.awake,
        totalAsleepHours: night.totalAsleepHours,
        asleepIntervals: night.asleepIntervals.map((iv) => ({
          start: iv.start.toISOString(),
          end: iv.end.toISOString(),
        })),
        sleepingHrBpm: hrByDay.get(night.wakeDate) ?? null,
      };
      return {
        streamId,
        date: night.wakeDate,
        sum: night.totalAsleepHours,
        min: night.totalAsleepHours,
        max: night.totalAsleepHours,
        count: night.asleepIntervals.length,
        stages: { sleep },
        updatedAt: now,
      };
    });
    await client
      .insert(healthDay)
      .values(values)
      .onConflictDoUpdate({
        target: [healthDay.streamId, healthDay.date],
        set: {
          sum: sql`excluded.sum`,
          min: sql`excluded.min`,
          max: sql`excluded.max`,
          count: sql`excluded.count`,
          stages: sql`excluded.stages`,
          updatedAt: sql`excluded."updatedAt"`,
        },
      });
  }

  const present = new Set(nights.map((n) => n.wakeDate));
  if (targetDates) {
    const empty = targetDates.filter((date) => !present.has(date));
    if (empty.length > 0) {
      await client
        .delete(healthDay)
        .where(
          and(eq(healthDay.streamId, streamId), inArray(healthDay.date, empty)),
        );
    }
  } else {
    const existing = await client
      .select({ date: healthDay.date })
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, streamId),
          gte(healthDay.date, from),
          lte(healthDay.date, to),
        ),
      );
    const stale = existing
      .map((r) => r.date)
      .filter((date) => !present.has(date));
    if (stale.length > 0) {
      await client
        .delete(healthDay)
        .where(
          and(eq(healthDay.streamId, streamId), inArray(healthDay.date, stale)),
        );
    }
  }
}

async function refreshSleepingHrForHealthDays(
  db: Database,
  memberId: LedgerPartyId,
  affectedHrDates: ReadonlySet<string>,
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  if (affectedHrDates.size === 0) return;
  const client = getDb(db);
  // Caller (`uploadHealth`) already holds both SLEEP_ANALYSIS and HEART_RATE
  // locks in canonical order before calling here.
  const [sleepStream] = await client
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.memberId, memberId), eq(stream.type, SLEEP_ANALYSIS)))
    .limit(1);
  if (!sleepStream) return;

  const candidateWakeDates = new Set<string>();
  for (const day of affectedHrDates) {
    candidateWakeDates.add(shiftPlainDate(day, -1));
    candidateWakeDates.add(day);
    candidateWakeDates.add(shiftPlainDate(day, 1));
  }
  const wakeDateList = [...candidateWakeDates].sort();

  const lockedRows = await client
    .select({ date: healthDay.date, stages: healthDay.stages })
    .from(healthDay)
    .where(
      and(
        eq(healthDay.streamId, sleepStream.id),
        inArray(healthDay.date, wakeDateList),
      ),
    );
  const sleepRows = lockedRows.flatMap((row) =>
    row.stages?.sleep
      ? [{ date: row.date, stages: row.stages, sleep: row.stages.sleep }]
      : [],
  );
  if (sleepRows.length === 0) return;

  const intervals = sleepRows.flatMap(({ date, sleep }) =>
    sleep.asleepIntervals.map((iv) => ({
      wakeDate: date,
      start: new Date(iv.start),
      end: new Date(iv.end),
    })),
  );
  const hrByDay = await readSleepingHeartRate(db, memberId, intervals, bucket);
  const now = new Date();
  for (const row of sleepRows) {
    const nextHr = hrByDay.get(row.date) ?? null;
    if (nextHr === (row.sleep.sleepingHrBpm ?? null)) continue;
    await client
      .update(healthDay)
      .set({
        stages: {
          ...row.stages,
          sleep: {
            ...row.sleep,
            sleepingHrBpm: nextHr,
          },
        },
        updatedAt: now,
      })
      .where(
        and(
          eq(healthDay.streamId, sleepStream.id),
          eq(healthDay.date, row.date),
        ),
      );
  }
}

/**
 * Recompute `"HealthDay"` rows for one stream, either for a specific set of
 * affected household dates (upload path), a bounded `[from, to]` date range
 * (chunked background backfill).
 */
async function upsertHealthDays(
  db: Database,
  memberId: LedgerPartyId,
  streamId: number,
  type: string,
  window: { dates: ReadonlySet<string> } | { from: string; to: string },
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  if (!isRollupStreamType(type)) return;
  if (type === SLEEP_ANALYSIS) {
    await upsertSleepHealthDays(db, memberId, streamId, window, bucket);
    return;
  }
  const client = getDb(db);
  const name = type.startsWith(QUANTITY_PREFIX)
    ? type.slice(QUANTITY_PREFIX.length)
    : type;
  const keepSource = cumulative.test(name) || prefersInBody.test(name);
  const isBodyMass = type === "HKQuantityTypeIdentifierBodyMass";
  const dates = "dates" in window ? [...window.dates].sort() : null;
  const from = "from" in window ? window.from : dates?.[0];
  const to = "to" in window ? window.to : dates?.at(-1);
  if (!from || !to) return;

  const utcFrom = householdDateTime(from);
  const utcTo =
    to < "9999-12-31" ? householdDateTime(shiftPlainDate(to, 1)) : undefined;
  const dateSet = dates ? new Set(dates) : null;
  const coldSamples = await loadColdArchivedSamples(
    db,
    streamId,
    and(
      gte(healthArchiveSegment.maxStart, utcFrom),
      utcTo ? lt(healthArchiveSegment.minStart, utcTo) : undefined,
    )!,
    (sample) => {
      if (sample.value === null) return false;
      const startMs = Date.parse(sample.start);
      if (startMs < utcFrom.getTime()) return false;
      if (utcTo && startMs >= utcTo.getTime()) return false;
      const d = householdLocalDate(new Date(startMs));
      return dateSet ? dateSet.has(d) : d >= from && d <= to;
    },
    bucket,
  );
  const validCold = coldSamples;

  const day = sql`to_char(${householdDaySql(reading.start)}, 'YYYY-MM-DD')`;
  const requestedDays = dates
    ? sql`${day} = ANY(${textArrayParam(dates)})`
    : sql`${day} BETWEEN ${from} AND ${to}`;
  const rangeFilter = sql`AND ${and(
    ...householdDayRangeConditions(reading.start, from, to),
  )} AND ${requestedDays}`;
  const coldUnion =
    validCold.length > 0
      ? sql`
      UNION ALL
      SELECT
        to_char(${householdDaySql(sql`c.start`)}, 'YYYY-MM-DD') AS day,
        c.start AS start,
        c.uuid AS uuid,
        c.value AS value,
        c.unit AS unit,
        c.source AS source
      FROM unnest(
        ${orderedArrayLiteral(validCold.map((s) => new Date(s.start)))}::timestamp[],
        ${orderedArrayLiteral(validCold.map((s) => s.uuid))}::uuid[],
        ${orderedArrayLiteral(validCold.map((s) => s.value))}::double precision[],
        ${orderedArrayLiteral(validCold.map((s) => s.unit))}::text[],
        ${orderedArrayLiteral(validCold.map((s) => s.source))}::text[]
      ) AS c(start, uuid, value, unit, source)`
      : sql``;

  const upserted = await client.execute<{ date: string }>(sql`
    WITH base AS (
      SELECT
        to_char(${householdDaySql(reading.start)}, 'YYYY-MM-DD') AS day,
        ${reading.start} AS start,
        ${reading.uuid} AS uuid,
        ${reading.value} AS value,
        ${origin.unit} AS unit,
        ${origin.source} AS source
      FROM ${reading}
      JOIN ${origin} ON ${origin.id} = ${reading.originId}
      WHERE ${reading.streamId} = ${streamId}
        AND ${reading.start} IS NOT NULL
        AND ${reading.value} IS NOT NULL
        ${rangeFilter}
      ${coldUnion}
    ),
    by_source AS (
      SELECT
        day,
        ${keepSource ? sql`source` : sql`''::text`} AS source,
        unit,
        sum(value) AS sum,
        count(*)::int AS count
      FROM base
      GROUP BY 1, 2, 3
    ),
    source_agg AS (
      SELECT
        day,
        jsonb_agg(
          jsonb_build_object('source', source, 'unit', unit, 'sum', sum, 'count', count)
          ORDER BY sum DESC, unit ASC NULLS LAST, source ASC
        ) AS by_source_unit
      FROM by_source
      GROUP BY day
    ),
    day_totals AS (
      SELECT
        day,
        sum(value) AS sum,
        min(value) AS min,
        max(value) AS max,
        count(*)::int AS count
      FROM base
      GROUP BY day
    ),
    preferred_weight AS (
      SELECT DISTINCT ON (day)
        day,
        value AS weight_kg
      FROM base
      WHERE ${isBodyMass} AND unit = 'kg' AND value > 0
      ORDER BY day, (lower(source) LIKE '%inbody%') DESC, start ASC, uuid ASC
    )
    INSERT INTO "HealthDay" ("streamId", date, sum, min, max, count, stages, "updatedAt")
    SELECT
      ${streamId},
      t.day,
      t.sum,
      t.min,
      t.max,
      t.count,
      jsonb_strip_nulls(jsonb_build_object(
        'bySourceUnit', s.by_source_unit,
        'preferredWeightKg', pw.weight_kg
      )),
      now()
    FROM day_totals t
    JOIN source_agg s ON s.day = t.day
    LEFT JOIN preferred_weight pw ON pw.day = t.day
    ON CONFLICT ("streamId", date) DO UPDATE SET
      sum = excluded.sum,
      min = excluded.min,
      max = excluded.max,
      count = excluded.count,
      stages = excluded.stages,
      "updatedAt" = excluded."updatedAt"
    RETURNING date
  `);

  if (dates) {
    const present = new Set(upserted.rows.map((row) => row.date));
    const empty = dates.filter((date) => !present.has(date));
    if (empty.length > 0) {
      await client
        .delete(healthDay)
        .where(
          and(eq(healthDay.streamId, streamId), inArray(healthDay.date, empty)),
        );
    }
  }
}

const HEALTH_DAY_BACKFILL_CHUNK_DAYS = 90;

/**
 * Background backfill for legacy `"HealthStream"` rows with `daysRolledUp = false`
 * or `rollupVersion < CURRENT_HEALTH_ROLLUP_VERSION`. Processes one stream per
 * call in bounded 90-day chunks under the per-stream advisory lock so concurrent
 * `uploadHealth` batches remain linearizable without blocking HTTP reads.
 */
export async function backfillPendingHealthDays(
  db: Database,
  bucket: R2Bucket | undefined = getArchiveBucket(),
): Promise<{ processedStreams: number; more: boolean }> {
  const client = getDb(db);
  const pending = await client
    .select({
      id: stream.id,
      memberId: stream.memberId,
      type: stream.type,
    })
    .from(stream)
    .where(
      or(
        eq(stream.daysRolledUp, false),
        lt(stream.rollupVersion, CURRENT_HEALTH_ROLLUP_VERSION),
      ),
    )
    .orderBy(asc(stream.id))
    .limit(2);

  const target = pending[0];
  if (!target) return { processedStreams: 0, more: false };

  const isSleep = target.type === SLEEP_ANALYSIS;
  const readStreamRangeBounds = async (
    queryClient: ReturnType<typeof getDb>,
  ): Promise<{ minStart: Date | null; maxBound: Date | null }> => {
    const [[hotMin], [hotMax], [coldBounds]] = await Promise.all([
      queryClient
        .select({ start: reading.start })
        .from(reading)
        .where(
          and(
            eq(reading.streamId, target.id),
            isNotNull(reading.start),
            isSleep
              ? and(
                  isNotNull(reading.end),
                  isNotNull(reading.label),
                  lte(reading.start, reading.end),
                )
              : isNotNull(reading.value),
          ),
        )
        .orderBy(asc(reading.start))
        .limit(1),
      queryClient
        .select({ start: reading.start, end: reading.end })
        .from(reading)
        .where(
          and(
            eq(reading.streamId, target.id),
            isNotNull(reading.start),
            isSleep
              ? and(
                  isNotNull(reading.end),
                  isNotNull(reading.label),
                  lte(reading.start, reading.end),
                )
              : isNotNull(reading.value),
          ),
        )
        .orderBy(desc(reading.start))
        .limit(1),
      queryClient
        .select({
          minStart: min(healthArchiveSegment.minStart),
          maxBound: isSleep
            ? max(healthArchiveSegment.maxEnd)
            : max(healthArchiveSegment.maxStart),
        })
        .from(healthArchiveSegment)
        .where(
          and(
            eq(healthArchiveSegment.streamId, target.id),
            isNull(healthArchiveSegment.erasedAt),
            isNull(healthArchiveSegment.supersededAt),
          ),
        ),
    ]);

    const starts = [hotMin?.start, coldBounds?.minStart].filter(
      (d): d is Date => d != null,
    );
    const ends = [
      isSleep ? (hotMax?.end ?? hotMax?.start) : hotMax?.start,
      coldBounds?.maxBound,
    ].filter((d): d is Date => d != null);
    return {
      minStart:
        starts.length > 0
          ? new Date(Math.min(...starts.map((d) => d.getTime())))
          : null,
      maxBound:
        ends.length > 0
          ? new Date(Math.max(...ends.map((d) => d.getTime())))
          : null,
    };
  };

  const finishCoverageBounds = async (tx: Database) => {
    const txClient = getDb(tx);
    const [existingCov] = await txClient
      .select({
        count: coverage.count,
        earliest: coverage.earliest,
        latest: coverage.latest,
      })
      .from(coverage)
      .where(
        and(
          eq(coverage.memberId, target.memberId),
          eq(coverage.type, target.type),
        ),
      )
      .limit(1);
    if (
      existingCov &&
      existingCov.count > 0 &&
      (!existingCov.earliest || !existingCov.latest)
    ) {
      const bounds = await recomputeCoverageBounds(
        tx,
        target.id,
        target.type,
        bucket,
      );
      await txClient
        .update(coverage)
        .set(bounds)
        .where(
          and(
            eq(coverage.memberId, target.memberId),
            eq(coverage.type, target.type),
          ),
        );
    }
  };

  if (!isRollupStreamType(target.type)) {
    return withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(
        txClient,
        "health-member",
        target.memberId,
        "shared",
      );
      await advisoryXactLock(
        txClient,
        "health-type",
        `${target.memberId}/${target.type}`,
      );
      const completed = await txClient
        .update(stream)
        .set({
          daysRolledUp: true,
          rollupVersion: CURRENT_HEALTH_ROLLUP_VERSION,
        })
        .where(
          and(
            eq(stream.id, target.id),
            or(
              eq(stream.daysRolledUp, false),
              lt(stream.rollupVersion, CURRENT_HEALTH_ROLLUP_VERSION),
            ),
          ),
        )
        .returning({ id: stream.id });
      await finishCoverageBounds(tx);
      return { processedStreams: completed.length, more: pending.length > 1 };
    });
  }

  const { minStart, maxBound } = await readStreamRangeBounds(client);

  if (!minStart || !maxBound) {
    const result = await withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(
        txClient,
        "health-member",
        target.memberId,
        "shared",
      );
      if (target.type === SLEEP_ANALYSIS || target.type === HEART_RATE) {
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${SLEEP_ANALYSIS}`,
        );
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${HEART_RATE}`,
        );
      } else {
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${target.type}`,
        );
      }
      const recheckedBounds = await readStreamRangeBounds(txClient);
      if (recheckedBounds.minStart) return { processedStreams: 0, more: true };
      const completed = await txClient
        .update(stream)
        .set({
          daysRolledUp: true,
          rollupVersion: CURRENT_HEALTH_ROLLUP_VERSION,
        })
        .where(
          and(
            eq(stream.id, target.id),
            or(
              eq(stream.daysRolledUp, false),
              lt(stream.rollupVersion, CURRENT_HEALTH_ROLLUP_VERSION),
            ),
          ),
        )
        .returning({ id: stream.id });
      await finishCoverageBounds(tx);
      return { processedStreams: completed.length, more: pending.length > 1 };
    });
    return result;
  }

  let chunkStart = isSleep
    ? shiftPlainDate(householdLocalDate(minStart), -1)
    : householdLocalDate(minStart);
  const maxDate = isSleep
    ? shiftPlainDate(householdLocalDate(maxBound), 1)
    : householdLocalDate(maxBound);
  while (chunkStart <= maxDate) {
    const candidateEnd = shiftPlainDate(
      chunkStart,
      HEALTH_DAY_BACKFILL_CHUNK_DAYS - 1,
    );
    const chunkEnd = candidateEnd < maxDate ? candidateEnd : maxDate;
    const isFinalChunk = chunkEnd >= maxDate;
    const stillPending = await withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(
        txClient,
        "health-member",
        target.memberId,
        "shared",
      );
      if (target.type === SLEEP_ANALYSIS || target.type === HEART_RATE) {
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${SLEEP_ANALYSIS}`,
        );
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${HEART_RATE}`,
        );
      } else {
        await advisoryXactLock(
          txClient,
          "health-type",
          `${target.memberId}/${target.type}`,
        );
      }
      const [rechecked] = await txClient
        .select({
          daysRolledUp: stream.daysRolledUp,
          rollupVersion: stream.rollupVersion,
        })
        .from(stream)
        .where(eq(stream.id, target.id))
        .limit(1);
      if (
        !rechecked ||
        (rechecked.daysRolledUp &&
          rechecked.rollupVersion >= CURRENT_HEALTH_ROLLUP_VERSION)
      )
        return false;
      await upsertHealthDays(
        tx,
        target.memberId,
        target.id,
        target.type,
        {
          from: chunkStart,
          to: chunkEnd,
        },
        bucket,
      );
      if (isFinalChunk) {
        await txClient
          .update(stream)
          .set({
            daysRolledUp: true,
            rollupVersion: CURRENT_HEALTH_ROLLUP_VERSION,
          })
          .where(eq(stream.id, target.id));
        await finishCoverageBounds(tx);
      }
      return true;
    });
    if (!stillPending) return { processedStreams: 0, more: pending.length > 1 };
    chunkStart = shiftPlainDate(chunkEnd, 1);
  }

  return { processedStreams: 1, more: pending.length > 1 };
}

async function lookupStreamRollupState(
  db: Database,
  memberId: LedgerPartyId,
  type: string,
): Promise<{ id: number; daysRolledUp: boolean } | null> {
  const [found] = await getDb(db)
    .select({
      id: stream.id,
      daysRolledUp: sql<boolean>`(${stream.daysRolledUp} AND ${stream.rollupVersion} >= ${CURRENT_HEALTH_ROLLUP_VERSION})`,
    })
    .from(stream)
    .where(and(eq(stream.memberId, memberId), eq(stream.type, type)))
    .limit(1);
  return found ?? null;
}

async function stageHealthPart(
  db: Database,
  streamId: number,
  input: HealthPart,
) {
  const client = getDb(db);
  const normalizedUuid = input.uuid.toLowerCase();
  const [[existing], [tombstone]] = await Promise.all([
    client
      .select({ uuid: reading.uuid })
      .from(reading)
      .where(
        and(eq(reading.streamId, streamId), eq(reading.uuid, normalizedUuid)),
      ),
    client
      .select({ uuid: healthReadingTombstone.uuid })
      .from(healthReadingTombstone)
      .where(
        and(
          eq(healthReadingTombstone.streamId, streamId),
          eq(healthReadingTombstone.uuid, normalizedUuid),
          isNull(healthReadingTombstone.activeMonthKey),
        ),
      ),
  ]);
  if (existing || tombstone) return;
  if (input.index === 0)
    await client
      .delete(part)
      .where(and(eq(part.streamId, streamId), eq(part.uuid, normalizedUuid)));
  await client
    .insert(part)
    .values({
      streamId,
      uuid: normalizedUuid,
      index: input.index,
      data: input.data,
    })
    .onConflictDoUpdate({
      target: [part.streamId, part.uuid, part.index],
      set: { data: input.data },
    });
}

async function applyHealthDeletions(
  db: Database,
  streamId: number,
  deletedIds: readonly string[],
  recordAffected: (start: Date, end: Date | null) => void,
  removedDates: string[],
  bucket: R2Bucket | undefined,
) {
  const client = getDb(db);
  const priorHot: Array<{
    uuid: string;
    start: Date | null;
    end: Date | null;
  }> = [];
  const existingTombstones: Array<{
    uuid: string;
    activeMonthKey: string | null;
  }> = [];

  for (let i = 0; i < deletedIds.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = deletedIds.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const [hotChunk, tombstoneChunk] = await Promise.all([
      client
        .select({
          uuid: reading.uuid,
          start: reading.start,
          end: reading.end,
        })
        .from(reading)
        .where(
          and(eq(reading.streamId, streamId), inArray(reading.uuid, chunk)),
        ),
      client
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
        ),
    ]);
    for (const row of hotChunk) priorHot.push(row);
    for (const row of tombstoneChunk) existingTombstones.push(row);
  }

  let delta = 0;
  let movedOrDeleted = false;
  const resolvedHot = new Set<string>();
  for (const row of priorHot) {
    const uuid = row.uuid.toLowerCase();
    resolvedHot.add(uuid);
    if (row.start) {
      delta--;
      movedOrDeleted = true;
      recordAffected(row.start, row.end);
      removedDates.push(householdLocalDate(row.start));
    }
  }
  const alreadyTombstoned = new Set<string>();
  const movedActiveMonthByUuid = new Map<string, string>();
  for (const row of existingTombstones) {
    const uuid = row.uuid.toLowerCase();
    if (row.activeMonthKey === null) alreadyTombstoned.add(uuid);
    else movedActiveMonthByUuid.set(uuid, row.activeMonthKey);
  }

  // Remove any matching hot HealthReading / HealthReadingPart rows in bounded chunks.
  for (let i = 0; i < deletedIds.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = deletedIds.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    await client
      .delete(reading)
      .where(and(eq(reading.streamId, streamId), inArray(reading.uuid, chunk)));
    await client
      .delete(part)
      .where(and(eq(part.streamId, streamId), inArray(part.uuid, chunk)));
  }

  // For deleted UUIDs that were NOT in hot HealthReading (and not already
  // permanently tombstoned), probe live R2 segments via Postgres Bloom filters.
  // Bound inline R2 reads to <= 12 matched segments and <= 8 MiB matched bytes;
  // any deleted UUID whose cold presence could not be resolved inline persists
  // `reconciledAt = NULL` so `reconcilePendingHealthTombstones` finishes it durably.
  const unresolvedColdIds = new Set(
    deletedIds.filter(
      (uuid) => !resolvedHot.has(uuid) && !alreadyTombstoned.has(uuid),
    ),
  );
  const unreconciledColdIds = new Set<string>();

  if (unresolvedColdIds.size > 0) {
    const matchedSegments = await findCandidateLiveSegmentsForUuids(
      db,
      streamId,
      [...unresolvedColdIds],
    );
    if (matchedSegments.length > 0) {
      const matchedBytes = matchedSegments.reduce(
        (sum, seg) => sum + seg.byteSize,
        0,
      );
      if (
        !bucket ||
        matchedSegments.length > COLD_DELETE_INLINE_SCAN_MAX_SEGMENTS ||
        matchedBytes > COLD_DELETE_INLINE_SCAN_MAX_BYTES
      ) {
        for (const uuid of unresolvedColdIds) unreconciledColdIds.add(uuid);
      } else {
        let inlineScanComplete = true;
        for (const seg of matchedSegments) {
          if (unresolvedColdIds.size === 0) break;
          let records: ArchivedHealthSample[] | null;
          try {
            records = await readArchiveSegmentRecords(bucket, seg.objectKey);
          } catch {
            // SILENT: R2 error defers reconciliation via reconciledAt = NULL below.
            inlineScanComplete = false;
            break;
          }
          if (!records) {
            inlineScanComplete = false;
            break;
          }
          for (const rec of records) {
            const uuid = rec.uuid.toLowerCase();
            if (!unresolvedColdIds.has(uuid)) continue;
            const activeMonth = movedActiveMonthByUuid.get(uuid);
            if (activeMonth && activeMonth !== seg.monthKey) continue;
            unresolvedColdIds.delete(uuid);
            delta--;
            movedOrDeleted = true;
            const startDate = new Date(rec.start);
            const endDate = new Date(rec.end);
            recordAffected(startDate, endDate);
            removedDates.push(householdLocalDate(startDate));
          }
        }
        if (!inlineScanComplete) {
          for (const uuid of unresolvedColdIds) unreconciledColdIds.add(uuid);
        }
      }
    }
  }

  // Upsert durable delete tombstones (`activeMonthKey = NULL`):
  // - Already permanently tombstoned UUIDs keep their existing `reconciledAt`
  //   (never clobbering a pending `reconciledAt IS NULL`).
  // - Inline-resolved deletions get `reconciledAt = now()`.
  // - Unresolved cold deletions get `reconciledAt = NULL` for background catch-up.
  const reconciledNewIds = deletedIds.filter(
    (uuid) => !alreadyTombstoned.has(uuid) && !unreconciledColdIds.has(uuid),
  );
  const unreconciledNewIds = [...unreconciledColdIds];

  for (let i = 0; i < reconciledNewIds.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = reconciledNewIds.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    await client.execute(sql`
      INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt", "reconciledAt")
      SELECT ${streamId}, u.uuid, NULL, now(), now()
      FROM unnest(${uuidArrayParam(chunk)}) AS u(uuid)
      ON CONFLICT ("streamId", uuid) DO UPDATE SET
        "activeMonthKey" = NULL,
        "updatedAt" = now(),
        "reconciledAt" = now()
    `);
  }
  for (let i = 0; i < unreconciledNewIds.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = unreconciledNewIds.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    await client.execute(sql`
      INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt", "reconciledAt")
      SELECT ${streamId}, u.uuid, NULL, now(), NULL
      FROM unnest(${uuidArrayParam(chunk)}) AS u(uuid)
      ON CONFLICT ("streamId", uuid) DO UPDATE SET
        "activeMonthKey" = NULL,
        "updatedAt" = now(),
        "reconciledAt" = NULL
    `);
  }

  return { delta, movedOrDeleted };
}

/**
 * Reconcile cold delete tombstones whose inline R2 scan was deferred
 * (`HealthReadingTombstone.reconciledAt IS NULL`). Scans every Bloom-matched
 * live segment under canonical stream locks, decrements `HealthCoverage.count`
 * at most once per deleted UUID, refreshes every affected date across all
 * matching segment copies, recomputes authoritative coverage extrema, and
 * stamps `reconciledAt = now()`. Per-stream failures are isolated so one
 * damaged stream cannot starve healthy streams or trigger an infinite loop.
 */
export async function reconcilePendingHealthTombstones(
  db: Database,
  bucket: R2Bucket | undefined = getArchiveBucket(),
  options: { maxStreams?: number } = {},
): Promise<{
  reconciledStreams: number;
  reconciledTombstones: number;
  failedStreams: number;
  more: boolean;
}> {
  if (!bucket) {
    return {
      reconciledStreams: 0,
      reconciledTombstones: 0,
      failedStreams: 0,
      more: false,
    };
  }
  const maxStreams = Math.max(1, options.maxStreams ?? 6);
  const pageSize = Math.max(maxStreams * 4, 24);
  const maxScannedStreams = Math.max(maxStreams * 16, 200);
  const client = getDb(db);
  const attemptedStreamIds = new Set<number>();
  let reconciledStreams = 0;
  let reconciledTombstones = 0;
  let failedStreams = 0;
  let anyStreamHasMore = false;
  let hasUnvisitedPendingStreams = false;
  let cursorOldest: Date | null = null;
  let cursorStreamId = 0;

  while (
    reconciledStreams < maxStreams &&
    attemptedStreamIds.size < maxScannedStreams
  ) {
    const remainingBudget = maxScannedStreams - attemptedStreamIds.size;
    const fetchLimit = Math.min(pageSize, remainingBudget) + 1;
    const pendingStreams: {
      rows: Array<{
        streamId: number;
        memberId: LedgerPartyId;
        type: string;
        oldestUpdatedAt: Date | string;
      }>;
    } = await client.execute<{
      streamId: number;
      memberId: LedgerPartyId;
      type: string;
      oldestUpdatedAt: Date | string;
    }>(sql`
      WITH per_stream AS (
        SELECT
          s.id AS "streamId",
          s."memberId",
          s.type,
          MIN(t."updatedAt") AS "oldestUpdatedAt"
        FROM "HealthReadingTombstone" t
        JOIN "HealthStream" s ON s.id = t."streamId"
        WHERE t."reconciledAt" IS NULL
          AND t."activeMonthKey" IS NULL
        GROUP BY s.id, s."memberId", s.type
      )
      SELECT "streamId", "memberId", type, "oldestUpdatedAt"
      FROM per_stream
      WHERE ${
        cursorOldest === null
          ? sql`TRUE`
          : sql`("oldestUpdatedAt" > ${cursorOldest} OR ("oldestUpdatedAt" = ${cursorOldest} AND "streamId" > ${cursorStreamId}))`
      }
      ORDER BY "oldestUpdatedAt" ASC, "streamId" ASC
      LIMIT ${fetchLimit}
    `);

    if (pendingStreams.rows.length === 0) break;
    const hasMoreInPageQuery = pendingStreams.rows.length > fetchLimit - 1;
    const pageRows = pendingStreams.rows.slice(0, fetchLimit - 1);

    let processedInPage = 0;
    for (const target of pageRows) {
      if (reconciledStreams >= maxStreams) {
        hasUnvisitedPendingStreams = true;
        break;
      }
      processedInPage++;
      const streamId = Number(target.streamId);
      cursorOldest =
        target.oldestUpdatedAt instanceof Date
          ? target.oldestUpdatedAt
          : new Date(target.oldestUpdatedAt);
      cursorStreamId = streamId;
      if (attemptedStreamIds.has(streamId)) continue;
      attemptedStreamIds.add(streamId);
      try {
        const result = await withTransactionDatabase(db, async (tx) => {
          const txClient = getDb(tx);
          await advisoryXactLock(
            txClient,
            "health-member",
            target.memberId,
            target.type === "HKQuantityTypeIdentifierBodyMass"
              ? "exclusive"
              : "shared",
          );
          if (target.type === SLEEP_ANALYSIS || target.type === HEART_RATE) {
            await advisoryXactLock(
              txClient,
              "health-type",
              `${target.memberId}/${SLEEP_ANALYSIS}`,
            );
            await advisoryXactLock(
              txClient,
              "health-type",
              `${target.memberId}/${HEART_RATE}`,
            );
          } else {
            await advisoryXactLock(
              txClient,
              "health-type",
              `${target.memberId}/${target.type}`,
            );
          }

          const [stillExists] = await txClient
            .select({ id: stream.id })
            .from(stream)
            .where(eq(stream.id, streamId))
            .limit(1);
          if (!stillExists) {
            return { count: 0, streamHasMore: false };
          }

          const unreconciledRows = await txClient
            .select({ uuid: healthReadingTombstone.uuid })
            .from(healthReadingTombstone)
            .where(
              and(
                eq(healthReadingTombstone.streamId, streamId),
                isNull(healthReadingTombstone.reconciledAt),
                isNull(healthReadingTombstone.activeMonthKey),
              ),
            )
            .orderBy(asc(healthReadingTombstone.updatedAt))
            .limit(RECONCILE_TOMBSTONE_BATCH_SIZE + 1);
          if (unreconciledRows.length === 0) {
            return { count: 0, streamHasMore: false };
          }

          const streamHasMore =
            unreconciledRows.length > RECONCILE_TOMBSTONE_BATCH_SIZE;
          const uuids = unreconciledRows
            .slice(0, RECONCILE_TOMBSTONE_BATCH_SIZE)
            .map((r) => r.uuid.toLowerCase());
          const pendingSet = new Set(uuids);

          const matchedSegments = await findCandidateLiveSegmentsForUuids(
            tx,
            streamId,
            uuids,
          );

          const isSleep = target.type === SLEEP_ANALYSIS;
          const affectedDates = new Set<string>();
          const removedDates: string[] = [];
          const recordAffected = (rowStart: Date, rowEnd: Date | null) => {
            if (isSleep)
              addAffectedSleepWakeDates(affectedDates, rowStart, rowEnd);
            else affectedDates.add(householdLocalDate(rowStart));
          };

          // Scan EVERY Bloom-matched live segment so moved samples present in
          // multiple uncompacted months refresh ALL affected dates, while
          // decrementing HealthCoverage.count at most once per deleted UUID.
          const countedUuids = new Set<string>();
          let delta = 0;
          for (const seg of matchedSegments) {
            const found = await streamArchiveSegmentRecords(
              bucket,
              seg.objectKey,
              (rec) => {
                const uuid = rec.uuid.toLowerCase();
                if (!pendingSet.has(uuid)) return;
                if (!countedUuids.has(uuid)) {
                  countedUuids.add(uuid);
                  delta--;
                }
                const startDate = new Date(rec.start);
                const endDate = new Date(rec.end);
                recordAffected(startDate, endDate);
                removedDates.push(householdLocalDate(startDate));
              },
            );
            if (!found) {
              throw new Error(
                `Archive object ${seg.objectKey} missing from R2 while reconciling tombstones for stream ${streamId}.`,
              );
            }
          }

          if (delta < 0) {
            const [existingCov] = await txClient
              .select({
                count: coverage.count,
                earliest: coverage.earliest,
                latest: coverage.latest,
              })
              .from(coverage)
              .where(
                and(
                  eq(coverage.memberId, target.memberId),
                  eq(coverage.type, target.type),
                ),
              )
              .limit(1);
            if (existingCov) {
              const nextCount = Math.max(0, existingCov.count + delta);
              const bounds =
                nextCount <= 0
                  ? { earliest: null, latest: null }
                  : await recomputeCoverageBounds(
                      tx,
                      streamId,
                      target.type,
                      bucket,
                    );
              await txClient
                .update(coverage)
                .set({
                  count: nextCount,
                  earliest: bounds.earliest,
                  latest: bounds.latest,
                  checkedAt: new Date(),
                })
                .where(
                  and(
                    eq(coverage.memberId, target.memberId),
                    eq(coverage.type, target.type),
                  ),
                );
            }

            if (affectedDates.size > 0) {
              await upsertHealthDays(
                tx,
                target.memberId,
                streamId,
                target.type,
                { dates: affectedDates },
                bucket,
              );
              if (target.type === HEART_RATE) {
                await refreshSleepingHrForHealthDays(
                  tx,
                  target.memberId,
                  affectedDates,
                  bucket,
                );
              }
            }
            if (
              target.type === "HKQuantityTypeIdentifierBodyMass" &&
              removedDates.length > 0
            ) {
              removedDates.sort();
              if (removedDates[0]) {
                await forgetWeightEvidence(
                  tx,
                  target.memberId,
                  removedDates[0],
                );
              }
              const earliestAffected = [...affectedDates].sort()[0];
              await invalidateCoachingReplay(
                tx,
                target.memberId,
                earliestAffected,
              );
            }
          }

          const reconciledAt = new Date();
          for (let i = 0; i < uuids.length; i += UUID_QUERY_CHUNK_SIZE) {
            const chunk = uuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
            await txClient
              .update(healthReadingTombstone)
              .set({ reconciledAt })
              .where(
                and(
                  eq(healthReadingTombstone.streamId, streamId),
                  inArray(healthReadingTombstone.uuid, chunk),
                  isNull(healthReadingTombstone.reconciledAt),
                ),
              );
          }

          return { count: uuids.length, streamHasMore };
        });

        if (result.count > 0) {
          reconciledStreams++;
          reconciledTombstones += result.count;
        }
        if (result.streamHasMore) anyStreamHasMore = true;
      } catch (error) {
        // SILENT: per-stream reconciliation failure is isolated, logged, and
        // rotated to the back of the queue via updatedAt so healthy streams
        // behind damaged ones are never starved.
        failedStreams++;
        log.error("Failed to reconcile pending health tombstones for stream", {
          streamId,
          memberId: target.memberId,
          type: target.type,
          error,
        });
        await client
          .update(healthReadingTombstone)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(healthReadingTombstone.streamId, streamId),
              isNull(healthReadingTombstone.reconciledAt),
              isNull(healthReadingTombstone.activeMonthKey),
            ),
          )
          .catch(() => {
            // SILENT: best-effort queue rotation on failed stream.
          });
      }
    }

    if (processedInPage < pageRows.length || hasMoreInPageQuery) {
      if (
        reconciledStreams >= maxStreams ||
        attemptedStreamIds.size >= maxScannedStreams
      ) {
        hasUnvisitedPendingStreams = true;
        break;
      }
    } else {
      break;
    }
  }

  // Suppress immediate requeue when no stream made progress so permanently
  // damaged streams never spin in an infinite queue loop (failed streams have
  // already rotated to the back via updatedAt for the next scheduled tick).
  const more =
    anyStreamHasMore || (hasUnvisitedPendingStreams && reconciledStreams > 0);

  return { reconciledStreams, reconciledTombstones, failedStreams, more };
}

async function updateHealthCoverage(
  db: Database,
  memberId: LedgerPartyId,
  streamId: number,
  type: string,
  options: {
    complete: boolean;
    delta: number;
    movedOrDeleted: boolean;
    batchMinStart: Date | null;
    batchMaxStart: Date | null;
    bucket: R2Bucket | undefined;
  },
) {
  const client = getDb(db);
  const [existingCov] = await client
    .select({
      count: coverage.count,
      earliest: coverage.earliest,
      latest: coverage.latest,
    })
    .from(coverage)
    .where(and(eq(coverage.memberId, memberId), eq(coverage.type, type)))
    .limit(1);
  const nextCount = (existingCov?.count ?? 0) + options.delta;
  let nextEarliest: Date | null;
  let nextLatest: Date | null;
  if (nextCount <= 0) {
    nextEarliest = null;
    nextLatest = null;
  } else if (
    options.movedOrDeleted ||
    (existingCov &&
      existingCov.count > 0 &&
      (!existingCov.earliest || !existingCov.latest))
  ) {
    const bounds = await recomputeCoverageBounds(
      db,
      streamId,
      type,
      options.bucket,
    );
    nextEarliest = bounds.earliest;
    nextLatest = bounds.latest;
  } else {
    const minExtrema = computeDateExtrema(
      [existingCov?.earliest, options.batchMinStart].filter(
        (d): d is Date => d instanceof Date,
      ),
    );
    const maxExtrema = computeDateExtrema(
      [existingCov?.latest, options.batchMaxStart].filter(
        (d): d is Date => d instanceof Date,
      ),
    );
    nextEarliest = minExtrema.min;
    nextLatest = maxExtrema.max;
  }
  const status = {
    checkedAt: new Date(),
    complete: options.complete,
    earliest: nextEarliest,
    latest: nextLatest,
  };
  await client
    .insert(coverage)
    .values({ memberId, type, ...status, count: options.delta })
    .onConflictDoUpdate({
      target: [coverage.memberId, coverage.type],
      set: { ...status, count: sql`${coverage.count} + ${options.delta}` },
    });
}

async function loadUploadCandidateContext(
  db: Database,
  streamId: number,
  candidateSampleUuids: readonly string[],
  bucket: R2Bucket | undefined,
) {
  const client = getDb(db);
  const tombstonedUuids = new Set<string>();
  const existingMoveMonthByUuid = new Map<string, string>();
  const liveSegmentByMonth = new Map<
    string,
    { id: string; objectKey: string }
  >();
  const priorByUuid = new Map<string, { start: Date; end: Date | null }>();
  const coldPriorByUuid = new Map<
    string,
    { monthKey: string; start: Date; end: Date; parts: number }
  >();

  if (candidateSampleUuids.length === 0) {
    return {
      tombstonedUuids,
      existingMoveMonthByUuid,
      liveSegmentByMonth,
      priorByUuid,
      coldPriorByUuid,
    };
  }

  const liveSegments = await client
    .select({
      id: healthArchiveSegment.id,
      monthKey: healthArchiveSegment.monthKey,
      objectKey: healthArchiveSegment.objectKey,
    })
    .from(healthArchiveSegment)
    .where(
      and(
        eq(healthArchiveSegment.streamId, streamId),
        isNull(healthArchiveSegment.erasedAt),
        isNull(healthArchiveSegment.supersededAt),
      ),
    );
  for (const seg of liveSegments) {
    liveSegmentByMonth.set(seg.monthKey, {
      id: seg.id,
      objectKey: seg.objectKey,
    });
  }

  for (let i = 0; i < candidateSampleUuids.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = candidateSampleUuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const [tombstoneRows, priorRows] = await Promise.all([
      client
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
        ),
      client
        .select({
          uuid: reading.uuid,
          start: reading.start,
          end: reading.end,
        })
        .from(reading)
        .where(
          and(eq(reading.streamId, streamId), inArray(reading.uuid, chunk)),
        ),
    ]);
    for (const row of tombstoneRows) {
      const uuid = row.uuid.toLowerCase();
      if (row.activeMonthKey === null) tombstonedUuids.add(uuid);
      else existingMoveMonthByUuid.set(uuid, row.activeMonthKey);
    }
    for (const prior of priorRows) {
      if (prior.start) {
        priorByUuid.set(prior.uuid.toLowerCase(), {
          start: prior.start,
          end: prior.end,
        });
      }
    }
  }

  // Probe ALL live segments of the stream (both same-month and other months)
  // via Postgres-evaluated per-segment UUID Bloom filters so cross-month moves
  // (including into the current hot month) get exact prior membership, while
  // brand-new uploads match 0 segments and perform zero R2 I/O. Never silently
  // skip prior membership checks when bucket or a matched R2 object is missing.
  if (liveSegmentByMonth.size > 0) {
    const coldProbeUuids = candidateSampleUuids.filter(
      (uuid) => !tombstonedUuids.has(uuid) && !priorByUuid.has(uuid),
    );
    if (coldProbeUuids.length > 0) {
      if (!bucket) {
        throw new Error(
          `ARCHIVE_BUCKET is required to verify cold prior membership for archived health stream ${streamId}.`,
        );
      }
      const coldProbeSet = new Set(coldProbeUuids);
      const matchedSegments = await findCandidateLiveSegmentsForUuids(
        db,
        streamId,
        coldProbeUuids,
      );
      // Stream-scan matched segments with bounded concurrency (never rejecting
      // valid multi-month historical replays that Apple HealthKit cannot split).
      for (
        let i = 0;
        i < matchedSegments.length && coldProbeSet.size > 0;
        i += FOREGROUND_PROBE_CONCURRENCY
      ) {
        const wave = matchedSegments.slice(i, i + FOREGROUND_PROBE_CONCURRENCY);
        await Promise.all(
          wave.map(async (seg) => {
            if (coldProbeSet.size === 0) return;
            const found = await streamArchiveSegmentRecords(
              bucket,
              seg.objectKey,
              (rec) => {
                const uuid = rec.uuid.toLowerCase();
                if (!coldProbeSet.has(uuid)) return;
                const activeMonth = existingMoveMonthByUuid.get(uuid);
                if (activeMonth !== undefined && activeMonth !== seg.monthKey) {
                  return;
                }
                coldProbeSet.delete(uuid);
                coldPriorByUuid.set(uuid, {
                  monthKey: seg.monthKey,
                  start: new Date(rec.start),
                  end: new Date(rec.end),
                  parts: rec.parts,
                });
              },
            );
            if (!found) {
              throw new Error(
                `Archive object ${seg.objectKey} missing from R2 while probing prior membership for stream ${streamId}.`,
              );
            }
          }),
        );
      }
    }
  }

  return {
    tombstonedUuids,
    existingMoveMonthByUuid,
    liveSegmentByMonth,
    priorByUuid,
    coldPriorByUuid,
  };
}

async function upsertCrossMonthMoveTombstones(
  db: Database,
  streamId: number,
  movedTombstones: ReadonlyArray<{ uuid: string; activeMonthKey: string }>,
) {
  if (movedTombstones.length === 0) return;
  for (let i = 0; i < movedTombstones.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = movedTombstones.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    await getDb(db).execute(sql`
      INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt", "reconciledAt")
      SELECT ${streamId}, u.uuid, u."activeMonthKey", now(), now()
      FROM unnest(
        ${orderedArrayLiteral(chunk.map((m) => m.uuid))}::uuid[],
        ${orderedArrayLiteral(chunk.map((m) => m.activeMonthKey))}::text[]
      ) AS u(uuid, "activeMonthKey")
      ON CONFLICT ("streamId", uuid) DO UPDATE SET
        "activeMonthKey" = excluded."activeMonthKey",
        "updatedAt" = now(),
        "reconciledAt" = now()
      WHERE "HealthReadingTombstone"."activeMonthKey" IS NOT NULL
    `);
  }
}

function shouldRecordActiveMonthTombstone(input: {
  uuid: string;
  incomingStart: Date;
  hotPrior: { start: Date; end: Date | null } | undefined;
  coldPrior:
    | { monthKey: string; start: Date; end: Date; parts: number }
    | undefined;
  existingMoveMonthByUuid: ReadonlyMap<string, string>;
  liveSegmentByMonth: ReadonlyMap<string, { id: string; objectKey: string }>;
}): string | null {
  const newMonthKey = utcMonthKey(input.incomingStart);
  const prevHotMonth = input.hotPrior
    ? utcMonthKey(input.hotPrior.start)
    : null;
  const prevMovedMonth = input.existingMoveMonthByUuid.get(input.uuid);
  const movedHotFromArchivedMonth =
    prevHotMonth !== null &&
    prevHotMonth !== newMonthKey &&
    input.liveSegmentByMonth.has(prevHotMonth);
  const movedColdFromArchivedMonth =
    input.coldPrior !== undefined && input.coldPrior.monthKey !== newMonthKey;
  const movedAgain =
    prevMovedMonth !== undefined && prevMovedMonth !== newMonthKey;
  return movedHotFromArchivedMonth || movedColdFromArchivedMonth || movedAgain
    ? newMonthKey
    : null;
}

async function assertMultipartUploadComplete(
  db: Database,
  streamId: number,
  upsertedRows: ReadonlyArray<{ uuid: string; parts: number }>,
) {
  const segmented = upsertedRows.filter((row) => row.parts > 0);
  if (segmented.length === 0) return;
  const sumsByUuid = new Map<
    string,
    { uuid: string; n: number; last: number | null }
  >();
  for (let i = 0; i < segmented.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = segmented.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const sums = await getDb(db)
      .select({ uuid: part.uuid, n: count(), last: max(part.index) })
      .from(part)
      .where(
        and(
          eq(part.streamId, streamId),
          inArray(
            part.uuid,
            chunk.map((row) => row.uuid),
          ),
        ),
      )
      .groupBy(part.uuid);
    for (const sum of sums) sumsByUuid.set(sum.uuid, sum);
  }
  if (
    segmented.some((row) => {
      const sum = sumsByUuid.get(row.uuid);
      return sum?.n !== row.parts || sum.last !== row.parts - 1;
    })
  ) {
    throw createAppError(
      "HEALTH_UPLOAD_INVALID",
      "Incomplete Health sample. Retry all parts.",
    );
  }
}

export function uploadHealth(
  context: AuthenticatedOperationContext,
  input: HealthBatch | HealthPart | HealthProgress,
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  return ownerWrite(
    context,
    async (db, memberId) => {
      const actor = context.actorContext;
      const installId = await checkInstall(db, actor, memberId);
      const client = getDb(db);
      const [active] = await client
        .select()
        .from(connection)
        .where(
          and(
            eq(connection.memberId, memberId),
            eq(connection.installId, installId),
            eq(connection.userId, actor.userId),
            eq(connection.generation, input.generation),
            isNull(connection.revokedAt),
          ),
        );
      if (!active) denied();
      if ("checks" in input) {
        if (
          input.checks.some((check) => !active.types.includes(check.type)) ||
          input.run?.active.some((type) => !active.types.includes(type)) ||
          (input.run?.next && !active.types.includes(input.run.next))
        )
          denied();
        await client
          .update(connection)
          .set({
            checks: input.checks,
            reportedAt: new Date(),
            // Builds without run reporting clear any run an earlier build left.
            run: input.run ?? null,
          })
          .where(
            and(
              eq(connection.memberId, memberId),
              eq(connection.generation, input.generation),
            ),
          );
        return;
      }
      const { type } = input;
      if (!active.types.includes(type)) denied();
      if (type === SLEEP_ANALYSIS || type === HEART_RATE) {
        // Canonical lock order across sleep and heart-rate uploads prevents
        // deadlocks AND guarantees concurrent first-time uploads never miss
        // each other when computing sleepingHrBpm.
        await advisoryXactLock(
          client,
          "health-type",
          `${memberId}/${SLEEP_ANALYSIS}`,
        );
        await advisoryXactLock(
          client,
          "health-type",
          `${memberId}/${HEART_RATE}`,
        );
      } else {
        // Coverage counts are read-modify-write per type.
        await advisoryXactLock(client, "health-type", `${memberId}/${type}`);
      }
      const streamId = await ensureStream(db, memberId, type);
      const parts = eq(part.streamId, streamId);
      if ("data" in input) {
        await stageHealthPart(db, streamId, input);
        return;
      }
      const deleted = new Set(input.deleted.map((id) => id.toLowerCase()));
      const isSleep = type === SLEEP_ANALYSIS;
      const affectedDates = new Set<string>();
      const removedDates: string[] = [];
      const recordAffected = (rowStart: Date, rowEnd: Date | null) => {
        if (isSleep) addAffectedSleepWakeDates(affectedDates, rowStart, rowEnd);
        else affectedDates.add(householdLocalDate(rowStart));
      };
      let delta = 0;
      let movedOrDeleted = false;
      if (deleted.size > 0) {
        const delResult = await applyHealthDeletions(
          db,
          streamId,
          [...deleted],
          recordAffected,
          removedDates,
          bucket,
        );
        delta += delResult.delta;
        movedOrDeleted = delResult.movedOrDeleted;
      }
      const byUuid = new Map(
        input.samples.map((row) => [row.uuid.toLowerCase(), row]),
      );
      const candidateSampleUuids = [...byUuid.keys()].filter(
        (uuid) => !deleted.has(uuid),
      );
      const {
        tombstonedUuids,
        existingMoveMonthByUuid,
        liveSegmentByMonth,
        priorByUuid,
        coldPriorByUuid,
      } = await loadUploadCandidateContext(
        db,
        streamId,
        candidateSampleUuids,
        bucket,
      );

      const skippedColdMultipartUuids: string[] = [];
      const rows = [...byUuid]
        .filter(([uuid]) => !deleted.has(uuid) && !tombstonedUuids.has(uuid))
        .flatMap(
          ([uuid, { detail, start, end, source, unit, label, ...row }]) => {
            const time = { start: new Date(start), end: new Date(end) };
            if (time.end < time.start || row.parts > 0 !== (detail === null))
              throw createAppError(
                "HEALTH_UPLOAD_INVALID",
                "Invalid Health sample envelope.",
              );
            // Multipart samples are immutable once archived: treat cold replays
            // in the same month idempotently without re-inserting HealthReading,
            // requiring staged HealthReadingPart rows, or double-counting coverage.
            const coldPrior = coldPriorByUuid.get(uuid);
            if (
              row.parts > 0 &&
              coldPrior &&
              coldPrior.monthKey === utcMonthKey(time.start)
            ) {
              skippedColdMultipartUuids.push(uuid);
              return [];
            }
            const { envelope, ...stored } =
              detail === null
                ? { envelope: "{}", flags: 0, extra: null }
                : splitDetail({ ...time, value: row.value }, detail);
            const from = { source, unit, envelope };
            return [
              {
                origin: from,
                hash: originHash(from),
                row: {
                  ...row,
                  uuid,
                  ...time,
                  ...stored,
                  label,
                  streamId,
                },
              },
            ];
          },
        );
      for (
        let i = 0;
        i < skippedColdMultipartUuids.length;
        i += UUID_QUERY_CHUNK_SIZE
      ) {
        const chunk = skippedColdMultipartUuids.slice(
          i,
          i + UUID_QUERY_CHUNK_SIZE,
        );
        await client.delete(part).where(and(parts, inArray(part.uuid, chunk)));
      }
      let changedSamples = 0;
      let batchMinStart: Date | null = null;
      let batchMaxStart: Date | null = null;
      const ignoreBefore =
        type === ACTIVITY_SUMMARY ? ACTIVITY_SUMMARY_MIN_DATE : null;
      if (rows.length) {
        const origins = await ensureHealthOrigins(
          db,
          streamId,
          new Map(rows.map((entry) => [entry.hash, entry.origin])),
        );
        // Single-statement unnest upsert avoids a separate full-row read and skips
        // unchanged rows (`IS DISTINCT FROM`). `xmax = 0` identifies net-new inserts.
        const upserted = await client.execute<{
          uuid: string;
          parts: number;
          inserted: boolean;
        }>(sql`
          INSERT INTO "HealthReading" (
            "streamId", uuid, start, "end", value, "originId", parts, flags, label, extra
          )
          SELECT
            ${streamId}, u.uuid, u.start, u."end", u.value, u."originId",
            u.parts, u.flags, u.label, u.extra
          FROM unnest(
            ${orderedArrayLiteral(rows.map((e) => e.row.uuid))}::uuid[],
            ${orderedArrayLiteral(rows.map((e) => e.row.start))}::timestamp[],
            ${orderedArrayLiteral(rows.map((e) => e.row.end))}::timestamp[],
            ${orderedArrayLiteral(rows.map((e) => e.row.value))}::double precision[],
            ${orderedArrayLiteral(rows.map((e) => origins.get(e.hash)!))}::integer[],
            ${orderedArrayLiteral(rows.map((e) => e.row.parts))}::smallint[],
            ${orderedArrayLiteral(rows.map((e) => e.row.flags))}::smallint[],
            ${orderedArrayLiteral(rows.map((e) => e.row.label))}::text[],
            ${orderedArrayLiteral(rows.map((e) => e.row.extra))}::text[]
          ) AS u(uuid, start, "end", value, "originId", parts, flags, label, extra)
          ON CONFLICT ("streamId", uuid) DO UPDATE SET
            start = excluded.start,
            "end" = excluded."end",
            value = excluded.value,
            "originId" = excluded."originId",
            flags = excluded.flags,
            label = excluded.label,
            extra = excluded.extra
          WHERE "HealthReading".start IS NOT NULL
            AND "HealthReading".parts = 0
            AND excluded.parts = 0
            AND (
              "HealthReading".label, "HealthReading".extra, "HealthReading".flags,
              "HealthReading".value, "HealthReading"."originId",
              "HealthReading".start, "HealthReading"."end"
            ) IS DISTINCT FROM (
              excluded.label, excluded.extra, excluded.flags,
              excluded.value, excluded."originId",
              excluded.start, excluded."end"
            )
          RETURNING uuid::text AS uuid, parts, (xmax = 0) AS inserted
        `);
        changedSamples = upserted.rows.length;
        const incomingByUuid = new Map(
          rows.map(({ row }) => [row.uuid, { start: row.start, end: row.end }]),
        );
        const movedTombstones: Array<{ uuid: string; activeMonthKey: string }> =
          [];
        for (const row of upserted.rows) {
          const uuid = row.uuid.toLowerCase();
          const coldPrior = coldPriorByUuid.get(uuid);
          if (row.inserted && !coldPrior) delta++;
          const hotPrior = priorByUuid.get(uuid);
          const prior = hotPrior ?? coldPrior;
          const incoming = incomingByUuid.get(uuid);
          if (prior) {
            recordAffected(prior.start, prior.end);
            if (
              incoming &&
              prior.start.getTime() !== incoming.start.getTime()
            ) {
              movedOrDeleted = true;
            }
          }
          if (incoming) {
            recordAffected(incoming.start, incoming.end);
            if (!ignoreBefore || incoming.start >= ignoreBefore) {
              if (!batchMinStart || incoming.start < batchMinStart)
                batchMinStart = incoming.start;
              if (!batchMaxStart || incoming.start > batchMaxStart)
                batchMaxStart = incoming.start;
            }
            const activeMonthKey = shouldRecordActiveMonthTombstone({
              uuid,
              incomingStart: incoming.start,
              hotPrior,
              coldPrior,
              existingMoveMonthByUuid,
              liveSegmentByMonth,
            });
            if (activeMonthKey) {
              movedTombstones.push({ uuid, activeMonthKey });
            }
          }
        }
        await upsertCrossMonthMoveTombstones(db, streamId, movedTombstones);
        await assertMultipartUploadComplete(db, streamId, upserted.rows);
      }
      if (affectedDates.size > 0) {
        await upsertHealthDays(
          db,
          memberId,
          streamId,
          type,
          {
            dates: affectedDates,
          },
          bucket,
        );
        if (type === HEART_RATE) {
          await refreshSleepingHrForHealthDays(
            db,
            memberId,
            affectedDates,
            bucket,
          );
        }
      }
      if (
        type === "HKQuantityTypeIdentifierBodyMass" &&
        (removedDates.length > 0 || changedSamples > 0)
      ) {
        removedDates.sort();
        if (removedDates[0])
          await forgetWeightEvidence(db, memberId, removedDates[0]);
        const earliestAffected = [...affectedDates].sort()[0];
        await invalidateCoachingReplay(db, memberId, earliestAffected);
      }
      await updateHealthCoverage(db, memberId, streamId, type, {
        complete: input.complete,
        delta,
        movedOrDeleted,
        batchMinStart,
        batchMaxStart,
        bucket,
      });
    },
    // Weigh-ins advance the member row's revision, which needs the exclusive lock.
    "type" in input && input.type === "HKQuantityTypeIdentifierBodyMass"
      ? "update"
      : "share",
  );
}

const activeConnection = (memberId: LedgerPartyId) =>
  and(eq(connection.memberId, memberId), isNull(connection.revokedAt));

export async function isHealthConnected(
  db: Database,
  memberId: LedgerPartyId,
): Promise<boolean> {
  const rows = await getDb(db)
    .select({ memberId: connection.memberId })
    .from(connection)
    .where(activeConnection(memberId))
    .limit(1);
  return rows.length > 0;
}

export async function healthStatus(
  context: AuthenticatedOperationContext,
  member?: LedgerPartyShortcode,
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  if (!isDirectMember(context.actorContext)) denied();
  const target = await archiveMember(context, member);
  const client = getDb(context.db);
  const me = target.owner;
  const [active] = await client
    .select()
    .from(connection)
    .where(activeConnection(target.id));
  const members = await client
    .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)))
    .orderBy(ledgerParty.name);
  const rows = await client
    .select({
      streamId: stream.id,
      type: coverage.type,
      checkedAt: coverage.checkedAt,
      complete: coverage.complete,
      count: coverage.count,
      earliest: coverage.earliest,
      latest: coverage.latest,
    })
    .from(coverage)
    .leftJoin(
      stream,
      and(
        eq(stream.memberId, coverage.memberId),
        eq(stream.type, coverage.type),
      ),
    )
    .where(eq(coverage.memberId, target.id))
    .orderBy(coverage.type);

  const resolvedCoverage = await Promise.all(
    rows.map(async (row) => {
      let earliest = row.count <= 0 ? null : row.earliest;
      let latest = row.count <= 0 ? null : row.latest;
      if (
        row.count > 0 &&
        row.streamId !== null &&
        (earliest === null || latest === null)
      ) {
        const bounds = await recomputeCoverageBounds(
          context.db,
          row.streamId,
          row.type,
          bucket,
        );
        earliest = earliest ?? bounds.earliest;
        latest = latest ?? bounds.latest;
      }
      return {
        type: row.type,
        checkedAt: row.checkedAt.toISOString(),
        complete: row.complete,
        count: row.count,
        earliest: earliest?.toISOString() ?? null,
        latest: latest?.toISOString() ?? null,
      };
    }),
  );

  return {
    member: target.shortcode,
    members: members.map((row) => ({
      id: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
    })),
    owner: target.owner,
    connected: !!active,
    generation:
      me &&
      active &&
      active.userId === context.actorContext.userId &&
      active.installId === context.actorContext.deviceInstallId
        ? active.generation
        : null,
    types: active?.types ?? [],
    checks: active?.checks ?? [],
    run: active?.run ?? null,
    reportedAt: active?.reportedAt?.toISOString() ?? null,
    coverage: resolvedCoverage,
  };
}
interface HealthPageInput {
  type: string;
  from?: string;
  before?: string;
  limit: number;
  cursor?: string;
}

interface BrowseSampleRow {
  uuid: string;
  start: string;
  end: string;
  source: string;
  label: string | null;
  value: number | null;
  unit: string | null;
  parts: number;
}

function compareBrowseRowsDesc(a: BrowseSampleRow, b: BrowseSampleRow): number {
  if (a.start !== b.start) return a.start > b.start ? -1 : 1;
  if (a.uuid !== b.uuid) return a.uuid > b.uuid ? -1 : 1;
  return 0;
}

function matchesArchivedFilter(
  sample: ArchivedHealthSample,
  options: {
    overlap: boolean;
    fromMs: number | undefined;
    beforeMs: number | undefined;
    labelSet: ReadonlySet<string> | undefined;
    cursor: { start: string; uuid: string } | undefined;
  },
): boolean {
  const startMs = Date.parse(sample.start);
  const endMs = Date.parse(sample.end);
  if (options.overlap) {
    if (!(startMs < endMs)) return false;
    if (options.fromMs !== undefined && !(endMs > options.fromMs)) return false;
    if (options.beforeMs !== undefined && !(startMs < options.beforeMs))
      return false;
    if (
      options.labelSet &&
      (!sample.label || !options.labelSet.has(sample.label))
    )
      return false;
  } else {
    if (options.fromMs !== undefined && startMs < options.fromMs) return false;
    if (options.beforeMs !== undefined && startMs >= options.beforeMs)
      return false;
  }
  if (options.cursor) {
    const uuid = sample.uuid.toLowerCase();
    if (sample.start > options.cursor.start) return false;
    if (sample.start === options.cursor.start && uuid >= options.cursor.uuid)
      return false;
  }
  return true;
}

export function browseHealth(
  db: Database,
  id: LedgerPartyId,
  input: HealthPageInput,
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  return readHealthPage(
    db,
    id,
    input,
    and(
      input.from ? gte(reading.start, new Date(input.from)) : undefined,
      input.before ? lt(reading.start, new Date(input.before)) : undefined,
    ),
    { overlap: false, bucket },
  );
}

async function readHealthPage(
  db: Database,
  id: LedgerPartyId,
  input: HealthPageInput,
  range: SQL | undefined,
  options: {
    overlap: boolean;
    labels?: readonly string[];
    bucket: R2Bucket | undefined;
  },
) {
  const [date, uuid] = input.cursor?.split("/") ?? [];
  const cursor =
    date && uuid ? { start: date, uuid: uuid.toLowerCase() } : undefined;
  const fromDate = input.from ? new Date(input.from) : undefined;
  const beforeDate = input.before ? new Date(input.before) : undefined;

  // Read stream metadata, hot rows, live segment manifests, tombstones, and
  // any hot shadow UUIDs in a single REPEATABLE READ READ ONLY transaction,
  // then exit the DB transaction BEFORE performing any R2 `bucket.get` calls
  // so no DB connection is held during R2 I/O and concurrent archival+pruning
  // can never drop a month between queries.
  const snapshot = await withRepeatableReadSnapshot(db, async (txDb) => {
    const client = getDb(txDb);
    const [streamRow] = await client
      .select({ id: stream.id })
      .from(stream)
      .where(and(eq(stream.memberId, id), eq(stream.type, input.type)))
      .limit(1);
    if (!streamRow) return null;

    const hotRows = await client
      .select({
        uuid: reading.uuid,
        start: reading.start,
        end: reading.end,
        source: origin.source,
        label: reading.label,
        value: reading.value,
        unit: origin.unit,
        parts: reading.parts,
      })
      .from(reading)
      .innerJoin(origin, eq(origin.id, reading.originId))
      .where(
        and(
          eq(reading.streamId, streamRow.id),
          isNotNull(reading.start),
          range,
          cursor ? lte(reading.start, new Date(cursor.start)) : undefined,
          cursor
            ? or(
                lt(reading.start, new Date(cursor.start)),
                and(
                  eq(reading.start, new Date(cursor.start)),
                  lt(reading.uuid, cursor.uuid),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(reading.start), desc(reading.uuid))
      .limit(input.limit + 1);

    const matchingSegments = options.bucket
      ? await client
          .select({
            id: healthArchiveSegment.id,
            monthKey: healthArchiveSegment.monthKey,
            objectKey: healthArchiveSegment.objectKey,
            minStart: healthArchiveSegment.minStart,
          })
          .from(healthArchiveSegment)
          .where(
            and(
              eq(healthArchiveSegment.streamId, streamRow.id),
              isNull(healthArchiveSegment.erasedAt),
              isNull(healthArchiveSegment.supersededAt),
              options.overlap
                ? fromDate
                  ? gt(healthArchiveSegment.maxEnd, fromDate)
                  : undefined
                : fromDate
                  ? gte(healthArchiveSegment.maxStart, fromDate)
                  : undefined,
              beforeDate
                ? lt(healthArchiveSegment.minStart, beforeDate)
                : undefined,
              cursor
                ? lte(healthArchiveSegment.minStart, new Date(cursor.start))
                : undefined,
            ),
          )
          .orderBy(desc(healthArchiveSegment.monthKey))
      : [];

    const tombstoneByUuid = new Map<string, string | null>();
    const hotShadowSet = new Set<string>();
    if (matchingSegments.length > 0 && options.bucket) {
      const archivedRangeStart = monthKeyBounds(
        matchingSegments[matchingSegments.length - 1]!.monthKey,
      ).monthStart;
      const archivedRangeEnd = monthKeyBounds(
        matchingSegments[0]!.monthKey,
      ).nextMonthStart;

      const [tombstoneRows, hotOverrides] = await Promise.all([
        client
          .select({
            uuid: healthReadingTombstone.uuid,
            activeMonthKey: healthReadingTombstone.activeMonthKey,
          })
          .from(healthReadingTombstone)
          .where(eq(healthReadingTombstone.streamId, streamRow.id)),
        client
          .select({ uuid: reading.uuid })
          .from(reading)
          .where(
            and(
              eq(reading.streamId, streamRow.id),
              or(
                isNull(reading.start),
                and(
                  gte(reading.start, archivedRangeStart),
                  lt(reading.start, archivedRangeEnd),
                ),
              ),
            ),
          ),
      ]);
      for (const row of tombstoneRows) {
        tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
      }
      for (const row of hotOverrides) {
        hotShadowSet.add(row.uuid.toLowerCase());
      }
    }

    return {
      hotRows,
      matchingSegments,
      tombstoneByUuid,
      hotShadowSet,
    };
  });

  if (!snapshot) {
    return { nextCursor: null, samples: [] };
  }

  const { hotRows, matchingSegments, tombstoneByUuid, hotShadowSet } = snapshot;

  if (matchingSegments.length === 0 || !options.bucket) {
    const last = hotRows[input.limit - 1];
    return {
      nextCursor:
        hotRows.length > input.limit && last?.start
          ? `${last.start.toISOString()}/${last.uuid}`
          : null,
      samples: hotRows.slice(0, input.limit).map((row) => ({
        ...row,
        start: row.start!.toISOString(),
        end: row.end!.toISOString(),
      })),
    };
  }

  // Dual-source merge outside the DB transaction: hot HealthReading rows and
  // HealthReadingTombstone from the consistent snapshot always take precedence
  // over immutable R2 segments (at most one live segment per stream-month).
  const byUuid = new Map<string, BrowseSampleRow>();
  for (const row of hotRows) {
    const normalizedUuid = row.uuid.toLowerCase();
    byUuid.set(normalizedUuid, {
      uuid: normalizedUuid,
      start: row.start!.toISOString(),
      end: row.end!.toISOString(),
      source: row.source,
      label: row.label,
      value: row.value,
      unit: row.unit,
      parts: row.parts,
    });
  }

  const filterOpts = {
    overlap: options.overlap,
    fromMs: fromDate?.getTime(),
    beforeMs: beforeDate?.getTime(),
    labelSet: options.labels?.length ? new Set(options.labels) : undefined,
    cursor,
  };

  for (const seg of matchingSegments) {
    const records = await readArchiveSegmentRecords(
      options.bucket,
      seg.objectKey,
    );
    if (!records) continue;

    for (const rec of records) {
      const normalizedUuid = rec.uuid.toLowerCase();
      if (byUuid.has(normalizedUuid) || hotShadowSet.has(normalizedUuid)) {
        continue;
      }
      if (tombstoneByUuid.has(normalizedUuid)) {
        const activeMonth = tombstoneByUuid.get(normalizedUuid);
        if (activeMonth === null || activeMonth !== seg.monthKey) continue;
      }
      if (!matchesArchivedFilter(rec, filterOpts)) continue;
      byUuid.set(normalizedUuid, {
        uuid: normalizedUuid,
        start: rec.start,
        end: rec.end,
        source: rec.source,
        label: rec.label,
        value: rec.value,
        unit: rec.unit,
        parts: rec.parts,
      });
    }

    // Segments are strictly partitioned by start monthKey DESC; once we have
    // limit + 1 records at or after this month's start, older months cannot win.
    const monthStartIso = monthKeyBounds(seg.monthKey).monthStart.toISOString();
    let countAtOrAfterMonth = 0;
    for (const row of byUuid.values()) {
      if (row.start >= monthStartIso) countAtOrAfterMonth++;
    }
    if (countAtOrAfterMonth >= input.limit + 1) break;
  }

  const merged = [...byUuid.values()].sort(compareBrowseRowsDesc);
  const page = merged.slice(0, input.limit);
  const last = page[input.limit - 1];
  return {
    nextCursor:
      merged.length > input.limit && last ? `${last.start}/${last.uuid}` : null,
    samples: page,
  };
}

/**
 * Browse health readings whose `[start, end)` interval overlaps `[from, before)`.
 * Matches sleep wake-window aggregation semantics: positive-duration intervals
 * with `end > from` and `start < before`, optionally scoped to specific stage
 * labels. Keeps `browseHealth` start-bounded semantics untouched for other callers.
 */
export async function browseOverlappingHealth(
  db: Database,
  id: LedgerPartyId,
  input: HealthPageInput & { labels?: readonly string[] },
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  const fromDate = input.from ? new Date(input.from) : undefined;
  const beforeDate = input.before ? new Date(input.before) : undefined;
  if (fromDate && beforeDate && fromDate >= beforeDate) {
    return { nextCursor: null, samples: [] };
  }
  const labels = input.labels?.length ? [...new Set(input.labels)] : undefined;
  const useGistRange = Boolean(fromDate && beforeDate && labels);
  return readHealthPage(
    db,
    id,
    input,
    and(
      isNotNull(reading.end),
      lt(reading.start, reading.end),
      fromDate ? gt(reading.end, fromDate) : undefined,
      beforeDate ? lt(reading.start, beforeDate) : undefined,
      labels
        ? and(isNotNull(reading.label), inArray(reading.label, labels))
        : undefined,
      useGistRange
        ? and(
            lte(reading.start, reading.end),
            sql`tsrange(${reading.start}, ${reading.end}, '[]') && tsrange((${fromDate!.toISOString()}::timestamptz AT TIME ZONE 'UTC'), (${beforeDate!.toISOString()}::timestamptz AT TIME ZONE 'UTC'), '[)')`,
          )
        : undefined,
    ),
    { overlap: true, labels, bucket },
  );
}

export async function healthDetail(
  db: Database,
  id: LedgerPartyId,
  input: { type: string; uuid: string; index: number },
  bucket: R2Bucket | undefined = getArchiveBucket(),
) {
  const targetUuid = input.uuid.toLowerCase();
  const snapshot = await withRepeatableReadSnapshot(db, async (txDb) => {
    const client = getDb(txDb);
    const [streamRow] = await client
      .select({ id: stream.id })
      .from(stream)
      .where(and(eq(stream.memberId, id), eq(stream.type, input.type)))
      .limit(1);
    if (!streamRow) return { kind: "denied" as const };

    const [row] = await client
      .select({
        start: reading.start,
        end: reading.end,
        value: reading.value,
        parts: reading.parts,
        flags: reading.flags,
        extra: reading.extra,
        envelope: origin.envelope,
        data: part.data,
      })
      .from(reading)
      .leftJoin(origin, eq(origin.id, reading.originId))
      .leftJoin(
        part,
        and(
          eq(part.streamId, reading.streamId),
          eq(part.uuid, reading.uuid),
          eq(part.index, input.index),
        ),
      )
      .where(
        and(eq(reading.streamId, streamRow.id), eq(reading.uuid, targetUuid)),
      );

    if (row) {
      return { kind: "hot" as const, row };
    }

    const [tombstone] = await client
      .select({ activeMonthKey: healthReadingTombstone.activeMonthKey })
      .from(healthReadingTombstone)
      .where(
        and(
          eq(healthReadingTombstone.streamId, streamRow.id),
          eq(healthReadingTombstone.uuid, targetUuid),
        ),
      )
      .limit(1);
    if ((tombstone && tombstone.activeMonthKey === null) || !bucket) {
      return { kind: "denied" as const };
    }

    const matchedSegments = await findCandidateLiveSegmentsForUuids(
      txDb,
      streamRow.id,
      [targetUuid],
    );
    const segmentsToScan = tombstone?.activeMonthKey
      ? matchedSegments.filter(
          (seg) => seg.monthKey === tombstone.activeMonthKey,
        )
      : matchedSegments;
    return { kind: "cold" as const, segmentsToScan };
  });

  if (snapshot.kind === "denied") denied();
  if (snapshot.kind === "hot") {
    const { row } = snapshot;
    // Hot table row exists (either live or tombstone with start = NULL).
    if (!row.start || !row.end || input.index >= Math.max(1, row.parts))
      denied();
    return {
      data: row.parts
        ? (row.data ?? denied())
        : joinDetail({
            ...row,
            start: row.start,
            end: row.end,
            envelope: row.envelope ?? "{}",
          }),
      parts: Math.max(1, row.parts),
    };
  }

  let archived: ArchivedHealthSample | undefined;
  for (const seg of snapshot.segmentsToScan) {
    const records = await readArchiveSegmentRecords(bucket, seg.objectKey);
    const match = records?.find((r) => r.uuid.toLowerCase() === targetUuid);
    if (match) {
      archived = match;
      break;
    }
  }
  if (!archived || input.index >= Math.max(1, archived.parts)) denied();

  return {
    data: archived.parts
      ? (archived.partPayloads?.[input.index] ?? denied())
      : joinDetail({
          start: new Date(archived.start),
          end: new Date(archived.end),
          value: archived.value,
          flags: archived.flags,
          extra: archived.extra,
          envelope: archived.envelope,
        }),
    parts: Math.max(1, archived.parts),
  };
}

function readHealthDayStages(
  db: Database,
  streamId: number,
  from: string,
  to: string,
) {
  return getDb(db)
    .select({ date: healthDay.date, stages: healthDay.stages })
    .from(healthDay)
    .where(
      and(
        eq(healthDay.streamId, streamId),
        gte(healthDay.date, from),
        lte(healthDay.date, to),
      ),
    )
    .orderBy(asc(healthDay.date));
}

export async function getHealthWeights(
  db: Database,
  memberId: LedgerPartyId,
  from: string,
  to: string,
) {
  const found = await lookupStreamRollupState(
    db,
    memberId,
    "HKQuantityTypeIdentifierBodyMass",
  );
  const weights = new Map<string, number>();
  if (!found) return weights;
  if (found.daysRolledUp) {
    const rows = await readHealthDayStages(db, found.id, from, to);
    for (const row of rows) {
      const kg = row.stages?.preferredWeightKg;
      if (kg != null && kg > 0) weights.set(row.date, kg);
    }
    return weights;
  }

  // Legacy un-rolled stream fallback: range-scoped direct read (never blocks HTTP
  // requests with a full-stream backfill; background catch-up rolls up the stream).
  const dayExpr = sql`to_char(${householdDaySql(reading.start)}, 'YYYY-MM-DD')`;
  const res = await getDb(db).execute<{ day: string; weight_kg: number }>(sql`
    SELECT DISTINCT ON (day)
      ${dayExpr} AS day,
      ${reading.value} AS weight_kg
    FROM ${reading}
    JOIN ${origin} ON ${origin.id} = ${reading.originId}
    WHERE ${reading.streamId} = ${found.id}
      AND ${reading.start} IS NOT NULL
      AND ${reading.value} IS NOT NULL
      AND ${origin.unit} = 'kg'
      AND ${reading.value} > 0
      AND ${and(...householdDayRangeConditions(reading.start, from, to))}
      AND ${dayExpr} >= ${from}
      AND ${dayExpr} <= ${to}
    ORDER BY day, (lower(${origin.source}) LIKE '%inbody%') DESC, ${reading.start} ASC, ${reading.uuid} ASC
  `);
  for (const row of res.rows) {
    const kg = Number(row.weight_kg);
    if (Number.isFinite(kg) && kg > 0) weights.set(row.day, kg);
  }
  return weights;
}

// Additive readings can overlap across devices. Keep one source total per day
// rather than adding a watch, phone and mirrored feed together.
const cumulative =
  /^(?:ActiveEnergyBurned|BasalEnergyBurned|StepCount|FlightsClimbed|Distance.*|Dietary.*|AppleExerciseTime|AppleStandTime|AppleMoveTime|SwimmingStrokeCount|PushCount|TimeInDaylight)$/;
const prefersInBody =
  /^(?:BodyMass|BodyMassIndex|BodyFatPercentage|LeanBodyMass)$/;
const QUANTITY_PREFIX = "HKQuantityTypeIdentifier";
const ACTIVITY_SUMMARY = "HKActivitySummaryTypeIdentifier";

function quantityNormalizer(name: string) {
  switch (name) {
    case "StepCount":
      return { unit: "count", normalize: Math.round };
    case "ActiveEnergyBurned":
    case "BasalEnergyBurned":
    case "DietaryEnergyConsumed":
    case ACTIVITY_SUMMARY:
      return {
        unit: "kcal",
        normalize: (value: number, unit: string | null) =>
          unit?.toLowerCase() === "kj"
            ? value / 4.184
            : unit === "cal"
              ? value / 1000
              : value,
      };
    case "HeartRateVariabilitySDNN":
    case "HeartRateVariabilityRMSSD":
      return {
        unit: "ms",
        normalize: (value: number, unit: string | null) =>
          unit?.toLowerCase() === "s" ? value * 1000 : value,
      };
    case "AppleExerciseTime":
    case "AppleStandTime":
    case "AppleMoveTime":
      return {
        unit: "min",
        normalize: (value: number, unit: string | null) =>
          unit?.toLowerCase() === "s"
            ? value / 60
            : unit?.toLowerCase() === "hr"
              ? value * 60
              : value,
      };
    case "RestingHeartRate":
      return { unit: "count/min", normalize: (value: number) => value };
    case "BodyFatPercentage":
      return {
        unit: "%",
        normalize: (value: number) => (value <= 1 ? value * 100 : value),
      };
    case "BodyMassIndex":
      return { unit: "count", normalize: (value: number) => value };
    case "LeanBodyMass":
      return {
        unit: "kg",
        normalize: (value: number, unit: string | null) =>
          unit?.toLowerCase() === "lb" ? lbToKg(value) : value,
      };
    default:
      return undefined;
  }
}

type DailyQuantityRow = {
  day: string;
  unit: string | null;
  source: string;
  sum: number;
  count: number;
};

/** Read household days from the materialized `"HealthDay"` rollup and normalize
 * compatible source units before combining them. Cumulative streams keep the highest source per day. */
export async function readDailyHealthQuantity(
  db: Database,
  memberId: LedgerPartyId,
  type: string,
  dateFrom: string,
  dateTo: string,
  resolveStream: (
    load: () => ReturnType<typeof lookupStreamRollupState>,
  ) => ReturnType<typeof lookupStreamRollupState> = (load) => load(),
) {
  const name = type.startsWith(QUANTITY_PREFIX)
    ? type.slice(QUANTITY_PREFIX.length)
    : type;
  const sum = cumulative.test(name);
  const preferInBody = prefersInBody.test(name);
  const normalizer = quantityNormalizer(name);
  const found = await resolveStream(() =>
    lookupStreamRollupState(db, memberId, type),
  );
  if (!found)
    return { byDay: new Map<string, number>(), unit: null, cumulative: sum };

  let flatRows: DailyQuantityRow[];

  if (found.daysRolledUp) {
    const dayRows = await readHealthDayStages(db, found.id, dateFrom, dateTo);
    flatRows = dayRows.flatMap((row) =>
      (row.stages?.bySourceUnit ?? []).map((entry) => ({
        ...entry,
        day: row.date,
      })),
    );
  } else {
    // Legacy un-rolled stream fallback: range-scoped direct read off request path.
    const dayExpr = sql`to_char(${householdDaySql(reading.start)}, 'YYYY-MM-DD')`;
    const res = await getDb(db).execute<DailyQuantityRow>(sql`
      SELECT
        ${dayExpr} AS day,
        ${origin.unit} AS unit,
        ${sum || preferInBody ? sql`${origin.source}` : sql`''::text`} AS source,
        sum(${reading.value})::double precision AS sum,
        count(*)::int AS count
      FROM ${reading}
      JOIN ${origin} ON ${origin.id} = ${reading.originId}
      WHERE ${reading.streamId} = ${found.id}
        AND ${reading.start} IS NOT NULL
        AND ${reading.value} IS NOT NULL
        AND ${and(...householdDayRangeConditions(reading.start, dateFrom, dateTo))}
        AND ${dayExpr} >= ${dateFrom}
        AND ${dayExpr} <= ${dateTo}
      GROUP BY 1, 2, 3
      ORDER BY 1 ASC, 4 DESC, 2 ASC NULLS LAST, 3 ASC
    `);
    flatRows = res.rows.map((row) => ({
      day: row.day,
      unit: row.unit,
      source: row.source,
      sum: Number(row.sum),
      count: Number(row.count),
    }));
  }

  // For streams with no known conversion, use a single unit as the archive did.
  const unit = flatRows.length
    ? (normalizer?.unit ?? flatRows.at(-1)!.unit)
    : null;
  const totals = new Map<string, Map<string, { sum: number; count: number }>>();
  for (const row of flatRows) {
    if (!normalizer && row.unit !== unit) continue;
    const value = sum ? row.sum : row.sum / row.count;
    const normalized = normalizer?.normalize(value, row.unit) ?? value;
    if (!Number.isFinite(normalized)) continue;
    let sources = totals.get(row.day);
    if (!sources) {
      sources = new Map();
      totals.set(row.day, sources);
    }
    const source = sources.get(row.source) ?? { sum: 0, count: 0 };
    source.sum += sum ? normalized : normalized * row.count;
    source.count += row.count;
    sources.set(row.source, source);
  }
  const byDay = new Map<string, number>();
  for (const [day, sources] of totals) {
    const entries = [...sources.entries()];
    if (sum) {
      byDay.set(day, Math.max(...entries.map(([, source]) => source.sum)));
    } else if (preferInBody) {
      const inBody = entries.filter(([sourceName]) =>
        sourceName.toLowerCase().includes("inbody"),
      );
      const chosen = inBody.length > 0 ? inBody : entries;
      const totalSum = chosen.reduce((acc, [, source]) => acc + source.sum, 0);
      const totalCount = chosen.reduce(
        (acc, [, source]) => acc + source.count,
        0,
      );
      if (totalCount > 0) byDay.set(day, totalSum / totalCount);
    } else {
      const first = entries[0]![1];
      byDay.set(day, first.sum / first.count);
    }
  }
  return { byDay, unit, cumulative: sum };
}

/**
 * Average heart rate per wake date over the given asleep intervals. Readings are
 * averaged in 5-minute steps first, so overlapping devices with different
 * sampling rates carry equal time. Dates without readings are omitted.
 */
export async function readSleepingHeartRate(
  db: Database,
  memberId: LedgerPartyId,
  asleep: ReadonlyArray<{ wakeDate: string; start: Date; end: Date }>,
  bucket: R2Bucket | undefined = getArchiveBucket(),
): Promise<Map<string, number>> {
  if (asleep.length === 0) return new Map();

  const asleepJson = JSON.stringify(asleep);
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = Number.NEGATIVE_INFINITY;
  for (const interval of asleep) {
    const s = interval.start.getTime();
    const e = interval.end.getTime();
    if (s < minStartMs) minStartMs = s;
    if (e > maxEndMs) maxEndMs = e;
  }

  const snapshot = await withRepeatableReadSnapshot(db, async (txDb) => {
    const client = getDb(txDb);
    const [hrStream] = await client
      .select({ id: stream.id })
      .from(stream)
      .where(and(eq(stream.memberId, memberId), eq(stream.type, HEART_RATE)))
      .limit(1);
    if (!hrStream) return { kind: "empty" as const };

    const matchingSegments = await client
      .select({
        monthKey: healthArchiveSegment.monthKey,
        objectKey: healthArchiveSegment.objectKey,
      })
      .from(healthArchiveSegment)
      .where(
        and(
          eq(healthArchiveSegment.streamId, hrStream.id),
          isNull(healthArchiveSegment.erasedAt),
          isNull(healthArchiveSegment.supersededAt),
          gte(healthArchiveSegment.maxStart, new Date(minStartMs)),
          lt(healthArchiveSegment.minStart, new Date(maxEndMs)),
        ),
      )
      .orderBy(desc(healthArchiveSegment.monthKey));

    if (matchingSegments.length === 0) {
      const res = await client.execute<{ day: string; bpm: number }>(sql`
        WITH source_steps AS (
          SELECT
            asleep."wakeDate" AS day,
            date_bin('5 minutes', sample.start, TIMESTAMP '2000-01-01') AS step,
            sample.source,
            avg(sample.value) AS bpm
          FROM jsonb_to_recordset(${asleepJson}::jsonb)
            AS asleep("wakeDate" text, "start" timestamptz, "end" timestamptz)
          CROSS JOIN LATERAL (
            SELECT ${reading.start} AS start, ${reading.value} AS value, ${origin.source} AS source
            FROM ${reading}
            JOIN ${origin} ON ${origin.id} = ${reading.originId}
            WHERE ${reading.streamId} = ${hrStream.id}
              AND ${reading.start} >= asleep."start" AT TIME ZONE 'UTC'
              AND ${reading.start} < asleep."end" AT TIME ZONE 'UTC'
              AND ${reading.value} > 0
            -- Keeps one HealthReading_time probe per interval. Flattened, the range
            -- join is planned as a scan of every reading.
            OFFSET 0
          ) sample
          GROUP BY 1, 2, 3
        ), steps AS (
          SELECT day, step, avg(bpm) AS bpm
          FROM source_steps
          GROUP BY day, step
        )
        SELECT day, avg(bpm)::double precision AS bpm
        FROM steps
        GROUP BY day
      `);
      return {
        kind: "hot-only" as const,
        result: new Map(res.rows.map((row) => [row.day, Number(row.bpm)])),
      };
    }

    if (!bucket) {
      throw new Error(
        `ARCHIVE_BUCKET is required to rehydrate ${matchingSegments.length} cold archived segment(s) for stream ${hrStream.id}.`,
      );
    }

    const archivedRangeStart = monthKeyBounds(
      matchingSegments[matchingSegments.length - 1]!.monthKey,
    ).monthStart;
    const archivedRangeEnd = monthKeyBounds(
      matchingSegments[0]!.monthKey,
    ).nextMonthStart;

    const [hotSamplesRes, tombstoneRows, hotOverrides] = await Promise.all([
      client.execute<{
        day: string;
        uuid: string;
        start: Date | string;
        value: number;
        source: string;
      }>(sql`
        SELECT
          asleep."wakeDate" AS day,
          sample.uuid::text AS uuid,
          sample.start AS start,
          sample.value::double precision AS value,
          sample.source AS source
        FROM jsonb_to_recordset(${asleepJson}::jsonb)
          AS asleep("wakeDate" text, "start" timestamptz, "end" timestamptz)
        CROSS JOIN LATERAL (
          SELECT ${reading.uuid} AS uuid, ${reading.start} AS start, ${reading.value} AS value, ${origin.source} AS source
          FROM ${reading}
          JOIN ${origin} ON ${origin.id} = ${reading.originId}
          WHERE ${reading.streamId} = ${hrStream.id}
            AND ${reading.start} >= asleep."start" AT TIME ZONE 'UTC'
            AND ${reading.start} < asleep."end" AT TIME ZONE 'UTC'
            AND ${reading.value} > 0
          OFFSET 0
        ) sample
      `),
      client
        .select({
          uuid: healthReadingTombstone.uuid,
          activeMonthKey: healthReadingTombstone.activeMonthKey,
        })
        .from(healthReadingTombstone)
        .where(eq(healthReadingTombstone.streamId, hrStream.id)),
      client
        .select({ uuid: reading.uuid })
        .from(reading)
        .where(
          and(
            eq(reading.streamId, hrStream.id),
            or(
              isNull(reading.start),
              and(
                gte(reading.start, archivedRangeStart),
                lt(reading.start, archivedRangeEnd),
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
    for (const row of hotSamplesRes.rows) {
      hotShadowSet.add(row.uuid.toLowerCase());
    }

    return {
      kind: "hybrid" as const,
      matchingSegments,
      hotSamples: hotSamplesRes.rows.map((row) => ({
        day: row.day,
        startMs:
          row.start instanceof Date
            ? row.start.getTime()
            : Date.parse(`${String(row.start).replace(" ", "T")}Z`),
        value: Number(row.value),
        source: row.source,
      })),
      tombstoneByUuid,
      hotShadowSet,
    };
  });

  if (snapshot.kind === "empty") return new Map();
  if (snapshot.kind === "hot-only") return snapshot.result;

  // Outside the DB transaction: read matched R2 segments and merge with the
  // snapshot's hot HR samples into 5-minute source steps.
  const asleepRanges = asleep.map((interval) => ({
    wakeDate: interval.wakeDate,
    startMs: interval.start.getTime(),
    endMs: interval.end.getTime(),
  }));

  const STEP_MS = 5 * 60_000;
  // day -> step -> source -> { sum, count }
  const byDay = new Map<
    string,
    Map<number, Map<string, { sum: number; count: number }>>
  >();

  const addReading = (
    day: string,
    startMs: number,
    source: string,
    value: number,
  ) => {
    const step = Math.floor(startMs / STEP_MS) * STEP_MS;
    let steps = byDay.get(day);
    if (!steps) {
      steps = new Map();
      byDay.set(day, steps);
    }
    let sources = steps.get(step);
    if (!sources) {
      sources = new Map();
      steps.set(step, sources);
    }
    const agg = sources.get(source);
    if (agg) {
      agg.sum += value;
      agg.count += 1;
    } else {
      sources.set(source, { sum: value, count: 1 });
    }
  };

  for (const row of snapshot.hotSamples) {
    addReading(row.day, row.startMs, row.source, row.value);
  }

  const seenColdUuids = new Set<string>();
  for (const seg of snapshot.matchingSegments) {
    const records = await readArchiveSegmentRecords(bucket, seg.objectKey);
    if (!records) {
      throw new Error(
        `Archive object ${seg.objectKey} missing from R2 while reading sleeping heart rate.`,
      );
    }
    for (const rec of records) {
      if (rec.value === null || rec.value <= 0) continue;
      const uuid = rec.uuid.toLowerCase();
      if (seenColdUuids.has(uuid) || snapshot.hotShadowSet.has(uuid)) continue;
      if (snapshot.tombstoneByUuid.has(uuid)) {
        const activeMonth = snapshot.tombstoneByUuid.get(uuid);
        if (activeMonth === null || activeMonth !== seg.monthKey) continue;
      }
      const sMs = Date.parse(rec.start);
      if (sMs < minStartMs || sMs >= maxEndMs) continue;
      let matched = false;
      for (const iv of asleepRanges) {
        if (sMs >= iv.startMs && sMs < iv.endMs) {
          addReading(iv.wakeDate, sMs, rec.source, rec.value);
          matched = true;
        }
      }
      if (matched) seenColdUuids.add(uuid);
    }
  }

  const result = new Map<string, number>();
  for (const [day, steps] of byDay) {
    let dayStepSum = 0;
    let dayStepCount = 0;
    for (const sources of steps.values()) {
      let sourceAvgSum = 0;
      let sourceCount = 0;
      for (const agg of sources.values()) {
        sourceAvgSum += agg.sum / agg.count;
        sourceCount++;
      }
      if (sourceCount > 0) {
        dayStepSum += sourceAvgSum / sourceCount;
        dayStepCount++;
      }
    }
    if (dayStepCount > 0) {
      result.set(day, dayStepSum / dayStepCount);
    }
  }
  return result;
}

export async function healthSeries(
  db: Database,
  id: LedgerPartyId,
  input: { type: string; days: number },
  today = householdLocalDate(),
) {
  const summary = input.type === ACTIVITY_SUMMARY;
  if (!input.type.startsWith(QUANTITY_PREFIX) && !summary)
    return { points: [], unit: null, label: "" };
  const {
    byDay,
    unit,
    cumulative: sum,
  } = await readDailyHealthQuantity(
    db,
    id,
    input.type,
    shiftPlainDate(today, 1 - input.days),
    today,
  );
  return {
    points: [...byDay].map(([day, value]) => ({ day, value })),
    unit,
    label: summary
      ? "Daily active energy"
      : sum
        ? "Daily total · highest single source per day"
        : "Daily average",
  };
}
