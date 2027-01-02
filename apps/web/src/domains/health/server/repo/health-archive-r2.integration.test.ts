import { randomUUID } from "node:crypto";

import type { R2Bucket, R2PutOptions } from "@cloudflare/workers-types";
import { userId } from "@cubby/schemas/identifiers";
import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDiaryAndWeightEvidenceStart } from "~/domains/coaching/server/repo/diary-evidence";
import { registerDeviceInstall } from "~/domains/device/server/repo/device-participation";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import { runHealthPlotSource } from "~/domains/plot/server/sources/health";
import { buildTimeSpine } from "~/domains/plot/server/spine";
import { aggregateSleepByWakeDate } from "~/domains/plot/sleep-aggregation";
import {
  readSleepSamples,
  recordedYears,
} from "~/domains/year-in-review/server/records.server";
import { setCfEnv } from "~/server/cf-env";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  healthArchiveDeletion,
  healthArchiveFailure,
  healthArchiveSegment,
  healthCoverage,
  healthDay,
  healthOrigin,
  healthReading,
  healthReadingPart,
  healthReadingTombstone,
  healthStream,
} from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  backfillPendingHealthDays,
  browseHealth,
  browseOverlappingHealth,
  connectHealth,
  disconnectHealth,
  healthDetail,
  healthStatus,
  readDailyHealthQuantity,
  readSleepingHeartRate,
  reconcilePendingHealthTombstones,
  uploadHealth,
} from "./archive";
import {
  HEALTH_HOT_RETENTION_DAYS,
  PRE_UPLOAD_RESERVATION_GRACE_MS,
  UUID_BLOOM_K,
  UUID_QUERY_CHUNK_SIZE,
  archiveHealthStreamMonth,
  archivePendingHealthReadings,
  buildUuidBloomFilter,
  computeDateExtrema,
  createMemoryR2Bucket,
  decodeHealthArchiveSegment,
  drainPendingHealthArchiveDeletions,
  encodeHealthArchiveSegment,
  findCandidateLiveSegmentsForUuids,
  syncHealthTombstones,
  utcMonthKey,
  uuidBloomHashes,
  verifyAndRestoreHealthSegment,
  verifyArchiveObject,
  verifyHealthArchiveSegment,
} from "./health-archive-r2";

describe("Health R2 archive, dual-source reads & v2 HealthDay rollups", () => {
  const ctx = withTestDb();
  const MASS = "HKQuantityTypeIdentifierBodyMass";
  const BODY_FAT = "HKQuantityTypeIdentifierBodyFatPercentage";
  const LEAN_MASS = "HKQuantityTypeIdentifierLeanBodyMass";
  const SLEEP = "HKCategoryTypeIdentifierSleepAnalysis";
  const HR = "HKQuantityTypeIdentifierHeartRate";
  const WORKOUT = "HKWorkoutTypeIdentifier";

  async function setupMember(
    types: string[] = [MASS, BODY_FAT, LEAN_MASS, SLEEP, HR, WORKOUT],
  ) {
    const { db, actor } = ctx;
    const member = await createLedgerParty(
      db,
      { name: "Synthetic Health Member", kind: "member", notes: null },
      actor,
    );
    await setMemberLoginParty(db, actor.userId, member.output.id, actor);
    const owner = await currentMemberLedgerParty(db, actor);
    if (!owner) throw new Error("Missing fixture member");
    const install = await registerDeviceInstall(db, {
      installationId: randomUUID(),
      name: "Synthetic Phone",
      platform: "ios",
      appVersion: "1",
      osVersion: "27",
      automaticWork: true,
      ledgerPartyId: owner.id,
    });
    const context = requireActor(
      createTestRequestContext(db, { auth: { userId: actor.userId } }),
    );
    const phone = {
      ...context,
      actorContext: {
        ...actor,
        deviceId: install.deviceId,
        deviceInstallId: install.deviceInstallId,
      },
    };
    const generation = randomUUID();
    await connectHealth(phone, { types, generation });
    return { phone, owner, generation };
  }

  it("writes verified gzipped R2 segments, detects tampering, and restores samples + multipart payloads losslessly", async () => {
    const { phone, owner, generation } = await setupMember([MASS, WORKOUT]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const jan1 = randomUUID();
    const jan2 = randomUUID();
    const feb1 = randomUUID();
    const multipartUuid = randomUUID();
    const deletedUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: jan1,
          start: "2026-01-10T15:00:00.000Z",
          end: "2026-01-10T15:00:00.000Z",
          source: "Synthetic InBody",
          unit: "kg",
          value: 74.2,
          detail: '{"count":1,"sampleType":"HKQuantityTypeIdentifierBodyMass"}',
          parts: 0,
        },
        {
          uuid: jan2,
          start: "2026-01-20T15:00:00.000Z",
          end: "2026-01-20T15:00:00.000Z",
          source: "Synthetic Scale",
          unit: "kg",
          value: 74.8,
          detail:
            '{"note":"synthetic-extra","sampleType":"HKQuantityTypeIdentifierBodyMass"}',
          parts: 0,
        },
        {
          uuid: feb1,
          start: "2026-02-05T15:00:00.000Z",
          end: "2026-02-05T15:00:00.000Z",
          source: "Synthetic Scale",
          unit: "kg",
          value: 73.9,
          detail: '{"count":1}',
          parts: 0,
        },
        {
          uuid: deletedUuid,
          start: "2026-01-15T15:00:00.000Z",
          end: "2026-01-15T15:00:00.000Z",
          source: "Synthetic Scale",
          unit: "kg",
          value: 99.9,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    // Stage and commit a 2-part workout sample.
    await uploadHealth(phone, {
      generation,
      type: WORKOUT,
      uuid: multipartUuid,
      index: 0,
      data: '{"route":[1,2,3],',
    });
    await uploadHealth(phone, {
      generation,
      type: WORKOUT,
      uuid: multipartUuid,
      index: 1,
      data: '"workout":"run"}',
    });
    await uploadHealth(phone, {
      generation,
      type: WORKOUT,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: multipartUuid,
          start: "2026-01-12T16:00:00.000Z",
          end: "2026-01-12T16:45:00.000Z",
          source: "Synthetic Watch",
          unit: null,
          value: null,
          label: "running",
          detail: null,
          parts: 2,
        },
      ],
    });

    // Delete deletedUuid BEFORE archiving to test tombstone preservation.
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      samples: [],
      deleted: [deletedUuid],
    });

    // Archive 1 month at a time via archivePendingHealthReadings.
    const pass1 = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 1,
    });
    expect(pass1.archivedMonths).toBe(1);
    expect(pass1.more).toBe(true);

    const pass2 = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
    });
    expect(pass2.archivedMonths).toBe(2);
    expect(pass2.more).toBe(false);

    const allSegments = [...pass1.segments, ...pass2.segments];
    expect(allSegments).toHaveLength(3);
    for (const seg of allSegments) {
      expect(seg.objectKey).toMatch(
        new RegExp(
          `^health/${owner.id}/${seg.streamId}/${seg.monthKey}/${seg.id}\\.ndjson\\.gz$`,
        ),
      );
      expect(seg.sha256).toMatch(/^[0-9a-f]{64}$/);
      const check = await verifyHealthArchiveSegment(
        ctx.db,
        mem.bucket,
        seg.id,
      );
      expect(check.ok).toBe(true);
      expect(check.errors).toEqual([]);
    }

    // Tampering with R2 bytes is caught by verifyHealthArchiveSegment.
    const massJanSeg = allSegments.find(
      (s) => s.monthKey === "2026-01" && s.sampleCount === 2,
    )!;
    const savedEntry = mem.store.get(massJanSeg.objectKey)!;
    const originalBytes = new Uint8Array(savedEntry.bytes);
    savedEntry.bytes[0] = (savedEntry.bytes[0]! ^ 0xff) & 0xff;
    const tamperedCheck = await verifyHealthArchiveSegment(
      ctx.db,
      mem.bucket,
      massJanSeg.id,
    );
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.errors.some((e) => e.includes("SHA-256"))).toBe(true);
    // Restore untampered bytes.
    savedEntry.bytes.set(originalBytes);

    // Delete jan2 from HealthReading + HealthReadingTombstone after archiving,
    // and wipe hot HealthReading/HealthReadingPart rows to prove lossless restore.
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        samples: [],
        deleted: [jan2],
      },
      mem.bucket,
    );
    await client.delete(healthReadingPart);
    await client.delete(healthReading);

    // Verify dual-source healthDetail reads directly from R2 (including multipart payloads)
    // and honors tombstones (jan2 & deletedUuid).
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: jan1, index: 0 },
        mem.bucket,
      ),
    ).toEqual({
      data: '{"count":1,"sampleType":"HKQuantityTypeIdentifierBodyMass"}',
      parts: 1,
    });
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: WORKOUT, uuid: multipartUuid, index: 0 },
        mem.bucket,
      ),
    ).toEqual({ data: '{"route":[1,2,3],', parts: 2 });
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: WORKOUT, uuid: multipartUuid, index: 1 },
        mem.bucket,
      ),
    ).toEqual({ data: '"workout":"run"}', parts: 2 });
    await expect(
      healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: jan2, index: 0 },
        mem.bucket,
      ),
    ).rejects.toThrow("authorized Health connection");
    await expect(
      healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: deletedUuid, index: 0 },
        mem.bucket,
      ),
    ).rejects.toThrow("authorized Health connection");

    // Restore archived segments back into HealthReading / HealthReadingPart.
    const massRestore = await verifyAndRestoreHealthSegment(
      ctx.db,
      mem.bucket,
      massJanSeg.id,
    );
    expect(massRestore).toMatchObject({
      verified: true,
      totalInSegment: 2,
      restoredSamples: 1, // jan1 restored; jan2 tombstoned in HealthReadingTombstone
      skippedTombstones: 1,
      skippedExisting: 0,
    });
    // Idempotent second restore skips existing row.
    const massRestoreAgain = await verifyAndRestoreHealthSegment(
      ctx.db,
      mem.bucket,
      massJanSeg.id,
    );
    expect(massRestoreAgain).toMatchObject({
      restoredSamples: 0,
      skippedTombstones: 1,
      skippedExisting: 1,
    });

    const workoutSeg = allSegments.find(
      (s) => s.streamId !== massJanSeg.streamId,
    )!;
    const workoutRestore = await verifyAndRestoreHealthSegment(
      ctx.db,
      mem.bucket,
      workoutSeg.id,
    );
    expect(workoutRestore).toMatchObject({
      verified: true,
      totalInSegment: 1,
      restoredSamples: 1,
      restoredParts: 2,
    });

    // Hot table now serves the exact restored multipart payloads even without R2.
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: WORKOUT, uuid: multipartUuid, index: 1 },
        undefined,
      ),
    ).toEqual({ data: '"workout":"run"}', parts: 2 });
  });

  it("merges hot + archived samples in browseHealth and browseOverlappingHealth with late-correction, tombstone, and erasure guarantees", async () => {
    const { phone, owner, generation } = await setupMember([MASS, SLEEP]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const m1 = randomUUID();
    const m2 = randomUUID();
    const m3 = randomUUID();
    const m4HotOnly = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: m1,
          start: "2026-01-05T15:00:00.000Z",
          end: "2026-01-05T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 70,
          detail: '{"v":1}',
          parts: 0,
        },
        {
          uuid: m2,
          start: "2026-01-15T15:00:00.000Z",
          end: "2026-01-15T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 71,
          detail: '{"v":1}',
          parts: 0,
        },
        {
          uuid: m3,
          start: "2026-02-10T15:00:00.000Z",
          end: "2026-02-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 72,
          detail: '{"v":1}',
          parts: 0,
        },
      ],
    });

    // Sleep intervals straddling month/window boundaries.
    const sStraddle = randomUUID();
    const sRem = randomUUID();
    const sAwake = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: SLEEP,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: sStraddle,
          start: "2026-01-31T23:30:00.000Z",
          end: "2026-02-01T02:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepDeep",
          detail: "{}",
          parts: 0,
        },
        {
          uuid: sRem,
          start: "2026-02-01T04:00:00.000Z",
          end: "2026-02-01T06:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepREM",
          detail: "{}",
          parts: 0,
        },
        {
          uuid: sAwake,
          start: "2026-02-01T06:00:00.000Z",
          end: "2026-02-01T06:15:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "awake",
          detail: "{}",
          parts: 0,
        },
      ],
    });

    // Archive all stream-months into R2.
    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 20,
    });
    expect(archived.archivedMonths).toBe(4);
    expect(mem.keys()).toHaveLength(4);

    // Simulate cold archive: remove archived hot rows from HealthReading.
    await client.delete(healthReading);

    // Upload a hot-only newer reading, a late correction for m1 (value & moved date!),
    // and a delete for m2 (plus a stale resend of m2 that must be ignored).
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [m2],
        samples: [
          {
            uuid: m1,
            start: "2026-02-12T15:00:00.000Z",
            end: "2026-02-12T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 70.5,
            detail: '{"v":2}',
            parts: 0,
          },
          {
            uuid: m4HotOnly,
            start: "2026-02-20T15:00:00.000Z",
            end: "2026-02-20T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 73,
            detail: '{"v":1}',
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // Stale device resends deleted m2: tombstone in HealthReadingTombstone blocks it!
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: m2,
            start: "2026-01-15T15:00:00.000Z",
            end: "2026-01-15T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 71,
            detail: '{"v":1}',
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // Dual-source browseHealth paginates seamlessly across hot + R2 segments:
    // Order: m4HotOnly (Feb 20), m1 corrected (Feb 12), m3 archived (Feb 10). m2 absent!
    const page1 = await browseHealth(
      ctx.db,
      owner.id,
      { type: MASS, limit: 2 },
      mem.bucket,
    );
    expect(page1.samples.map((s) => [s.uuid, s.value])).toEqual([
      [m4HotOnly, 73],
      [m1, 70.5],
    ]);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await browseHealth(
      ctx.db,
      owner.id,
      { type: MASS, limit: 2, cursor: page1.nextCursor! },
      mem.bucket,
    );
    expect(page2.samples.map((s) => [s.uuid, s.value])).toEqual([[m3, 72]]);
    expect(page2.nextCursor).toBeNull();

    // Querying January alone must NOT resurrect m1's old January timestamp OR deleted m2!
    const janOnly = await browseHealth(
      ctx.db,
      owner.id,
      {
        type: MASS,
        from: "2026-01-01T00:00:00.000Z",
        before: "2026-02-01T00:00:00.000Z",
        limit: 10,
      },
      mem.bucket,
    );
    expect(janOnly.samples).toEqual([]);

    // Dual-source browseOverlappingHealth reads straddling archived sleep intervals across Jan/Feb!
    const overlap = await browseOverlappingHealth(
      ctx.db,
      owner.id,
      {
        type: SLEEP,
        from: "2026-02-01T00:00:00.000Z",
        before: "2026-02-01T05:00:00.000Z",
        labels: ["asleepDeep", "asleepREM"],
        limit: 10,
      },
      mem.bucket,
    );
    expect(overlap.samples.map((s) => s.uuid)).toEqual([sRem, sStraddle]);

    // Re-archiving modified February creates generation 2.
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const gen2 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2026-02",
    });
    expect(gen2?.segment.generation).toBe(2);
    expect(gen2?.segment.sampleCount).toBe(3); // m4HotOnly, m1 (moved to Feb), m3 (preserved from gen1!)

    // Consent erasure deletes all Postgres health rows AND every R2 object
    // (both live and superseded segments queued for deletion)!
    expect(mem.keys().length).toBeGreaterThanOrEqual(5);
    await disconnectHealth(phone, true, mem.bucket);
    expect(mem.keys()).toEqual([]);
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
    expect(await client.select().from(healthReadingTombstone)).toEqual([]);
    expect(await client.select().from(healthReading)).toEqual([]);
    expect(await client.select().from(healthStream)).toEqual([]);
    expect(await client.select().from(healthDay)).toEqual([]);
    expect(await client.select().from(healthCoverage)).toEqual([]);
  });

  it("maintains v2 HealthDay parity across plot, year-in-review, coaching, sleep/HR updates, and O(1) coverage bounds", async () => {
    const { phone, owner, generation } = await setupMember([
      MASS,
      BODY_FAT,
      LEAN_MASS,
      SLEEP,
      HR,
    ]);
    const client = getDb(ctx.db);
    const viewer = {
      db: ctx.db,
      party: owner.id,
      user: userId.parse(phone.actorContext.userId),
    };

    // 1. Upload body composition (InBody + competing scale) & sleep + HR.
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2026-04-10T15:00:00.000Z",
          end: "2026-04-10T15:00:00.000Z",
          source: "Generic Scale",
          unit: "kg",
          value: 76.0,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2026-04-10T16:00:00.000Z",
          end: "2026-04-10T16:00:00.000Z",
          source: "com.inbody.inbody2014",
          unit: "kg",
          value: 75.0,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: BODY_FAT,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2026-04-10T15:00:00.000Z",
          end: "2026-04-10T15:00:00.000Z",
          source: "Generic Scale",
          unit: "%",
          value: 0.2,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2026-04-10T16:00:00.000Z",
          end: "2026-04-10T16:00:00.000Z",
          source: "com.inbody.inbody2014",
          unit: "%",
          value: 0.16,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: LEAN_MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2026-04-10T16:00:00.000Z",
          end: "2026-04-10T16:00:00.000Z",
          source: "com.inbody.inbody2014",
          unit: "kg",
          value: 63.0,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    // Upload sleep BEFORE HR (wakeDate 2026-04-10: [2026-04-09 18:00 PDT, 2026-04-10 18:00 PDT)).
    const sleepDeepUuid = randomUUID();
    const sleepRemUuid = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: SLEEP,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: sleepDeepUuid,
          start: "2026-04-10T06:00:00.000Z", // 23:00 PDT Apr 9 -> wakeDate 2026-04-10
          end: "2026-04-10T08:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepDeep",
          detail: "{}",
          parts: 0,
        },
        {
          uuid: sleepRemUuid,
          start: "2026-04-10T08:00:00.000Z",
          end: "2026-04-10T10:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepREM",
          detail: "{}",
          parts: 0,
        },
      ],
    });

    // Before HR arrives, sleep HealthDay exists with sleepingHrBpm = null.
    const [sleepStream] = await client
      .select()
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, SLEEP)),
      );
    expect(sleepStream?.daysRolledUp).toBe(true);
    expect(sleepStream?.rollupVersion).toBe(CURRENT_HEALTH_ROLLUP_VERSION);
    const [beforeHrDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-04-10"),
        ),
      );
    expect(beforeHrDay?.stages?.sleep).toMatchObject({
      asleepDeep: 2,
      asleepREM: 2,
      totalAsleepHours: 4,
      sleepingHrBpm: null,
    });

    // Upload HR AFTER sleep -> sleepingHrBpm must automatically populate on sleep HealthDay!
    const hr1 = randomUUID();
    const hr2 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: HR,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: hr1,
          start: "2026-04-10T06:10:00.000Z",
          end: "2026-04-10T06:10:00.000Z",
          source: "Watch",
          unit: "count/min",
          value: 52,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: hr2,
          start: "2026-04-10T08:10:00.000Z",
          end: "2026-04-10T08:10:00.000Z",
          source: "Watch",
          unit: "count/min",
          value: 60,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const [afterHrDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-04-10"),
        ),
      );
    expect(afterHrDay?.stages?.sleep?.sleepingHrBpm).toBe(56);

    // Helper to evaluate all readers (plot, year-in-review, coaching, body fat).
    const readAllMetrics = async () => {
      const range = { dateFrom: "2026-04-09", dateTo: "2026-04-11" };
      const spine = buildTimeSpine(range.dateFrom, range.dateTo, "day");
      const runPlot = (
        metric:
          | "health.sleep_duration"
          | "health.sleep_stages"
          | "health.sleeping_hr"
          | "health.body_fat"
          | "health.lean_body_mass",
      ) =>
        runHealthPlotSource({
          operationContext: phone,
          ...range,
          granularity: "day",
          compare: "none",
          compareRange: null,
          spine,
          compareSpine: null,
          request: {
            metric,
            ...(metric === "health.sleep_stages"
              ? { groupBy: "sleepStage" as const }
              : {}),
          },
          requestId: metric,
          descriptor: PLOT_METRIC_BY_ID.get(metric)!,
          seriesIndex: 0,
          queryCache: new Map(),
        });

      const sleepDuration = await runPlot("health.sleep_duration");
      const sleepStages = await runPlot("health.sleep_stages");
      const sleepingHr = await runPlot("health.sleeping_hr");
      const bodyFat = await runPlot("health.body_fat");
      const leanMass = await runPlot("health.lean_body_mass");
      const years = await recordedYears(viewer, "2026-12-31");
      const yirSleepNights = aggregateSleepByWakeDate(
        await readSleepSamples(viewer, {
          from: "2026-04-01",
          to: "2026-04-30",
        }),
        { dateFrom: "2026-04-01", dateTo: "2026-04-30" },
      );
      const evidenceStart = await getDiaryAndWeightEvidenceStart(
        ctx.db,
        owner.id,
      );
      const bfQty = await readDailyHealthQuantity(
        ctx.db,
        owner.id,
        BODY_FAT,
        "2026-04-09",
        "2026-04-11",
      );
      return {
        sleepDuration: sleepDuration.series[0]?.values,
        sleepStages: sleepStages.series.map((s) => [s.breakdownKey, s.values]),
        sleepingHr: sleepingHr.series[0]?.values,
        bodyFat: bodyFat.series[0]?.values,
        leanMass: leanMass.series[0]?.values,
        years,
        yirSleepHours: [...yirSleepNights].map(([d, n]) => [
          d,
          n.totalAsleepHours,
        ]),
        evidenceStart,
        bfDay: bfQty.byDay.get("2026-04-10"),
      };
    };

    const rolledV2Results = await readAllMetrics();
    expect(rolledV2Results.sleepDuration).toEqual([null, 4, null]);
    expect(rolledV2Results.sleepingHr).toEqual([null, 56, null]);
    expect(rolledV2Results.bfDay).toBeCloseTo(16, 4); // InBody won over 20%
    expect(rolledV2Results.years).toEqual([2026]);
    expect(rolledV2Results.yirSleepHours).toEqual([["2026-04-10", 4]]);
    expect(rolledV2Results.evidenceStart).toBe("2026-04-10");

    // Downgrade all streams to legacy v1 (daysRolledUp = false, rollupVersion = 1)
    // and wipe HealthDay to force HealthReading fallback, then verify 100% numeric parity!
    await client.delete(healthDay);
    await client
      .update(healthStream)
      .set({ daysRolledUp: false, rollupVersion: 1 })
      .where(eq(healthStream.memberId, owner.id));
    // Also null out HealthCoverage bounds to prove backfill repopulates them.
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(eq(healthCoverage.memberId, owner.id));

    const fallbackResults = await readAllMetrics();
    expect(fallbackResults).toEqual(rolledV2Results);

    // Run backfillPendingHealthDays until all streams are back to v2!
    let passes = 0;
    while (passes < 10) {
      passes++;
      const res = await backfillPendingHealthDays(ctx.db);
      if (!res.more) break;
    }
    const streamsAfterBackfill = await client
      .select()
      .from(healthStream)
      .where(eq(healthStream.memberId, owner.id));
    for (const s of streamsAfterBackfill) {
      expect(s.daysRolledUp).toBe(true);
      expect(s.rollupVersion).toBe(CURRENT_HEALTH_ROLLUP_VERSION);
    }

    const backfilledResults = await readAllMetrics();
    expect(backfilledResults).toEqual(fallbackResults);

    // Verify HealthCoverage.earliest & latest were populated and survive even if
    // HealthReading rows are removed (O(1) healthStatus without scanning HealthReading!).
    const covBefore = await client
      .select()
      .from(healthCoverage)
      .where(eq(healthCoverage.memberId, owner.id));
    expect(
      covBefore.every((c) => c.earliest !== null && c.latest !== null),
    ).toBe(true);
    const statusBefore = await healthStatus(phone);

    // Deleting HR reading updates sleepingHrBpm back to 52 on sleep HealthDay.
    await uploadHealth(phone, {
      generation,
      type: HR,
      complete: true,
      samples: [],
      deleted: [hr2],
    });
    const [afterHrDelete] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-04-10"),
        ),
      );
    expect(afterHrDelete?.stages?.sleep?.sleepingHrBpm).toBe(52);

    // Delete raw HealthReading rows and verify healthStatus still returns O(1) bounds!
    await client.delete(healthReading);
    const statusAfter = await healthStatus(phone);
    expect(statusAfter.coverage.find((c) => c.type === MASS)?.earliest).toBe(
      statusBefore.coverage.find((c) => c.type === MASS)?.earliest,
    );
    expect(statusAfter.coverage.find((c) => c.type === SLEEP)?.latest).toBe(
      statusBefore.coverage.find((c) => c.type === SLEEP)?.latest,
    );
    // And rolled-up HealthDay readers still serve identical plot/year-in-review/coaching answers with zero HealthReading rows!
    const zeroHotReadingPlot = await runHealthPlotSource({
      operationContext: phone,
      dateFrom: "2026-04-09",
      dateTo: "2026-04-11",
      granularity: "day",
      compare: "none",
      compareRange: null,
      spine: buildTimeSpine("2026-04-09", "2026-04-11", "day"),
      compareSpine: null,
      request: { metric: "health.sleeping_hr" },
      requestId: "hr-zero-hot",
      descriptor: PLOT_METRIC_BY_ID.get("health.sleeping_hr")!,
      seriesIndex: 0,
      queryCache: new Map(),
    });
    expect(zeroHotReadingPlot.series[0]?.values).toEqual([null, 52, null]);
    expect(await getDiaryAndWeightEvidenceStart(ctx.db, owner.id)).toBe(
      "2026-04-10",
    );
  });

  it("verifies R2 segments before publication, cleans up orphans on failure, locks against concurrent erase, and restores with a single R2 get", async () => {
    const { phone, owner, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const sampleUuid = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: sampleUuid,
          start: "2026-03-10T15:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          source: "Synthetic Scale",
          unit: "kg",
          value: 74.0,
          detail: '{"v":1}',
          parts: 0,
        },
      ],
    });
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );

    // 1. Pre-publication verification failure rolls back without publishing
    //    HealthArchiveSegment or HealthReadingTombstone and deletes the R2 object.
    const corruptingBucket = {
      ...mem.bucket,
      async get(key: string) {
        const original = await mem.bucket.get(key);
        if (!original) return null;
        const corrupted = new Uint8Array(await original.arrayBuffer());
        corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff;
        return {
          ...original,
          body: new Response(corrupted).body as ReadableStream<Uint8Array>,
          arrayBuffer: async () => corrupted.buffer,
        };
      },
    } as typeof mem.bucket;

    await expect(
      archiveHealthStreamMonth(ctx.db, corruptingBucket, {
        streamId: massStream!.id,
        monthKey: "2026-03",
        reservationGraceMs: 0,
      }),
    ).rejects.toThrow("failed verification");
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
    expect(await client.select().from(healthReadingTombstone)).toEqual([]);
    expect(mem.keys()).toEqual([]);

    // 2. Archive cleanly, prune hot rows, and prove verifyAndRestoreHealthSegment
    //    performs only 1 R2 get call (never re-fetches after verification).
    const archived = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2026-03",
    });
    expect(archived?.verification.ok).toBe(true);
    await client.delete(healthReading);

    let getCount = 0;
    const countingBucket = {
      ...mem.bucket,
      async get(key: string) {
        getCount++;
        return mem.bucket.get(key);
      },
    };
    const restored = await verifyAndRestoreHealthSegment(
      ctx.db,
      countingBucket,
      archived!.segment.id,
    );
    expect(restored.restoredSamples).toBe(1);
    expect(getCount).toBe(1);

    // 3. Deterministically prove archiveHealthStreamMonth acquires health-member
    //    shared lock before reading samples and fails cleanly if the stream is
    //    erased while it waits (zero R2 puts, zero orphan objects/rows).
    let archivePromise!: ReturnType<typeof archiveHealthStreamMonth>;
    await withTransactionDatabase(ctx.db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(txClient, "health-member", owner.id, "exclusive");
      // Start archival while we hold the exclusive member lock; it sees
      // initialStream, then blocks waiting on health-member shared lock.
      archivePromise = archiveHealthStreamMonth(ctx.db, mem.bucket, {
        streamId: massStream!.id,
        monthKey: "2026-03",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Erase the stream while holding the exclusive member lock.
      await txClient.delete(healthArchiveSegment);
      await txClient.delete(healthReading);
      await txClient.delete(healthOrigin);
      await txClient
        .delete(healthStream)
        .where(eq(healthStream.id, massStream!.id));
    });
    await expect(archivePromise).rejects.toThrow("erased during archival");
    expect(mem.keys()).toEqual([archived!.segment.objectKey]);
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
    expect(await client.select().from(healthArchiveDeletion)).toEqual([]);
  });

  it("persists durable HealthArchiveDeletion outbox across missing/failing R2 deletes until drained", async () => {
    const { phone, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2026-01-10T15:00:00.000Z",
          end: "2026-01-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2026-02-10T15:00:00.000Z",
          end: "2026-02-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 73,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
    });
    expect(archived.segments).toHaveLength(2);
    const [key1, key2] = mem.keys();
    expect(key1).toBeTruthy();
    expect(key2).toBeTruthy();

    // Erase with missing bucket: Postgres health rows are gone, HealthArchiveDeletion
    // retains both keys with attempts = 1 and lastError recorded.
    await disconnectHealth(phone, true, undefined);
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
    const queuedAfterMissing = await client
      .select()
      .from(healthArchiveDeletion);
    expect(queuedAfterMissing).toHaveLength(2);
    expect(queuedAfterMissing.map((r) => r.objectKey).sort()).toEqual([
      key1,
      key2,
    ]);
    expect(queuedAfterMissing.every((r) => r.attempts === 1)).toBe(true);
    expect(
      queuedAfterMissing.every((r) => r.lastError?.includes("ARCHIVE_BUCKET")),
    ).toBe(true);
    expect(mem.keys()).toEqual([key1, key2]);

    // Simulated partial R2 failure: batch delete throws and key2 individual delete throws.
    const flakyBucket = {
      ...mem.bucket,
      async delete(keys: string | string[]) {
        if (Array.isArray(keys)) {
          throw new Error("Simulated transient R2 batch error");
        }
        if (keys === key2) {
          throw new Error("Simulated R2 key2 error");
        }
        return mem.bucket.delete(keys);
      },
    };
    const partialDrain = await drainPendingHealthArchiveDeletions(
      ctx.db,
      flakyBucket,
    );
    expect(partialDrain).toEqual({
      deletedCount: 1,
      failedCount: 1,
      failedKeys: [key2],
    });
    expect(mem.keys()).toEqual([key2]);
    const queuedAfterPartial = await client
      .select()
      .from(healthArchiveDeletion);
    expect(queuedAfterPartial).toHaveLength(1);
    expect(queuedAfterPartial[0]).toMatchObject({
      objectKey: key2,
      attempts: 2,
      lastError: "Simulated R2 key2 error",
    });

    // Final healthy drain clears the remaining key from R2 and Postgres.
    const finalDrain = await drainPendingHealthArchiveDeletions(
      ctx.db,
      mem.bucket,
    );
    expect(finalDrain).toEqual({
      deletedCount: 1,
      failedCount: 0,
      failedKeys: [],
    });
    expect(mem.keys()).toEqual([]);
    expect(await client.select().from(healthArchiveDeletion)).toEqual([]);
  });

  it("never resurrects gen-1 samples after correction/move, gen-2 archival, and hot pruning", async () => {
    const { phone, owner, generation } = await setupMember([MASS, SLEEP]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const movedUuid = randomUUID();
    const updatedUuid = randomUUID();
    const sleepUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: movedUuid,
          start: "2026-01-10T15:00:00.000Z",
          end: "2026-01-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 70,
          detail: '{"gen":1,"which":"moved"}',
          parts: 0,
        },
        {
          uuid: updatedUuid,
          start: "2026-01-20T15:00:00.000Z",
          end: "2026-01-20T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 71,
          detail: '{"gen":1,"which":"updated"}',
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: SLEEP,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: sleepUuid,
          start: "2026-01-10T06:00:00.000Z",
          end: "2026-01-10T08:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepDeep",
          detail: '{"gen":1}',
          parts: 0,
        },
      ],
    });

    // Archive gen-1 for both streams, then prune hot rows.
    const gen1 = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
    });
    expect(gen1.segments).toHaveLength(2);
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const massJanGen1 = gen1.segments.find(
      (s) => s.streamId === massStream!.id,
    )!;
    await client.delete(healthReading);

    // Correct & move movedUuid into Feb, update updatedUuid in Jan, and change sleep stage.
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: movedUuid,
            start: "2026-02-10T15:00:00.000Z",
            end: "2026-02-10T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 75,
            detail: '{"gen":2,"which":"moved"}',
            parts: 0,
          },
          {
            uuid: updatedUuid,
            start: "2026-01-20T15:00:00.000Z",
            end: "2026-01-20T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 72,
            detail: '{"gen":2,"which":"updated"}',
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    await uploadHealth(
      phone,
      {
        generation,
        type: SLEEP,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: sleepUuid,
            start: "2026-01-10T06:00:00.000Z",
            end: "2026-01-10T09:00:00.000Z",
            source: "Watch",
            unit: null,
            value: null,
            label: "asleepREM",
            detail: '{"gen":2}',
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // Archive gen-2 (Jan mass, Feb mass, Jan sleep) and prune ALL hot rows again!
    const gen2 = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(gen2.archivedMonths).toBe(3);
    expect(await client.select().from(healthReading)).toEqual([]);

    // browseHealth: January must contain ONLY updatedUuid (value 72), never movedUuid (70) or old updatedUuid (71).
    const janBrowse = await browseHealth(
      ctx.db,
      owner.id,
      {
        type: MASS,
        from: "2026-01-01T00:00:00.000Z",
        before: "2026-02-01T00:00:00.000Z",
        limit: 10,
      },
      mem.bucket,
    );
    expect(janBrowse.samples.map((s) => [s.uuid, s.value])).toEqual([
      [updatedUuid, 72],
    ]);

    const fullBrowse = await browseHealth(
      ctx.db,
      owner.id,
      { type: MASS, limit: 10 },
      mem.bucket,
    );
    expect(fullBrowse.samples.map((s) => [s.uuid, s.start, s.value])).toEqual([
      [movedUuid, "2026-02-10T15:00:00.000Z", 75],
      [updatedUuid, "2026-01-20T15:00:00.000Z", 72],
    ]);

    // browseOverlappingHealth: old gen-1 "asleepDeep" must NOT resurrect; gen-2 "asleepREM" must appear.
    const oldStageBrowse = await browseOverlappingHealth(
      ctx.db,
      owner.id,
      {
        type: SLEEP,
        from: "2026-01-10T05:00:00.000Z",
        before: "2026-01-10T10:00:00.000Z",
        labels: ["asleepDeep"],
        limit: 10,
      },
      mem.bucket,
    );
    expect(oldStageBrowse.samples).toEqual([]);
    const newStageBrowse = await browseOverlappingHealth(
      ctx.db,
      owner.id,
      {
        type: SLEEP,
        from: "2026-01-10T05:00:00.000Z",
        before: "2026-01-10T10:00:00.000Z",
        labels: ["asleepREM"],
        limit: 10,
      },
      mem.bucket,
    );
    expect(newStageBrowse.samples.map((s) => s.uuid)).toEqual([sleepUuid]);

    // healthDetail reads authoritative gen-2 payloads only.
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: movedUuid, index: 0 },
        mem.bucket,
      ),
    ).toEqual({ data: '{"gen":2,"which":"moved"}', parts: 1 });
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: updatedUuid, index: 0 },
        mem.bucket,
      ),
    ).toEqual({ data: '{"gen":2,"which":"updated"}', parts: 1 });

    // Restoring old gen-1 must skip all superseded samples and restore nothing.
    const staleRestore = await verifyAndRestoreHealthSegment(
      ctx.db,
      mem.bucket,
      massJanGen1.id,
    );
    expect(staleRestore).toMatchObject({
      verified: true,
      totalInSegment: 2,
      restoredSamples: 0,
      skippedSuperseded: 2,
    });
    expect(await client.select().from(healthReading)).toEqual([]);

    // Re-compacting January must NOT resurrect movedUuid from gen-1.
    const compactedJan = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2026-01",
    });
    expect(compactedJan?.segment.sampleCount).toBe(1);

    // Draining HealthArchiveDeletion removes superseded gen-1 & gen-2 R2 objects
    // while leaving live segments intact!
    const drainedSuperseded = await drainPendingHealthArchiveDeletions(
      ctx.db,
      mem.bucket,
    );
    expect(drainedSuperseded.deletedCount).toBeGreaterThanOrEqual(3);
    expect(mem.store.has(massJanGen1.objectKey)).toBe(false);
    expect(mem.store.has(compactedJan!.segment.objectKey)).toBe(true);
    const [gen1AfterDrain] = await client
      .select({
        supersededAt: healthArchiveSegment.supersededAt,
        erasedAt: healthArchiveSegment.erasedAt,
      })
      .from(healthArchiveSegment)
      .where(eq(healthArchiveSegment.id, massJanGen1.id));
    expect(gen1AfterDrain?.supersededAt).not.toBeNull();
    expect(gen1AfterDrain?.erasedAt).not.toBeNull();
  });

  it("updates HealthCoverage earliest/latest accurately when deleting archived extrema and enforces HKActivitySummaryTypeIdentifier >= 2014-01-01", async () => {
    const ACTIVITY = "HKActivitySummaryTypeIdentifier";
    const { phone, generation } = await setupMember([MASS, ACTIVITY]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const r1 = randomUUID();
    const r2 = randomUUID();
    const r3 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: r1,
          start: "2026-01-05T15:00:00.000Z",
          end: "2026-01-05T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: r2,
          start: "2026-01-15T15:00:00.000Z",
          end: "2026-01-15T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 73,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: r3,
          start: "2026-01-25T15:00:00.000Z",
          end: "2026-01-25T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 72,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const aPre2014 = randomUUID();
    const a1 = randomUUID();
    const a2 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: ACTIVITY,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: aPre2014,
          start: "2010-05-01T15:00:00.000Z",
          end: "2010-05-01T15:00:00.000Z",
          source: "Watch",
          unit: "kcal",
          value: 500,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: a1,
          start: "2026-01-05T15:00:00.000Z",
          end: "2026-01-05T15:00:00.000Z",
          source: "Watch",
          unit: "kcal",
          value: 600,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: a2,
          start: "2026-01-20T15:00:00.000Z",
          end: "2026-01-20T15:00:00.000Z",
          source: "Watch",
          unit: "kcal",
          value: 650,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(await client.select().from(healthReading)).toEqual([]);

    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(eq(healthStream.type, MASS));
    const [activityStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(eq(healthStream.type, ACTIVITY));

    // Delete earliest archived mass reading r1 -> count decrements immediately;
    // compacting the segment updates HealthArchiveSegment minStart so coverage
    // earliest advances to r2.
    await uploadHealth(
      phone,
      { generation, type: MASS, complete: true, samples: [], deleted: [r1] },
      mem.bucket,
    );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2026-01",
      pruneAfterArchive: true,
    });
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(eq(healthCoverage.type, MASS));
    let status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === MASS)).toMatchObject({
      count: 2,
      earliest: "2026-01-15T15:00:00.000Z",
      latest: "2026-01-25T15:00:00.000Z",
    });

    // Delete latest archived mass reading r3 -> compacting updates maxStart to r2.
    await uploadHealth(
      phone,
      { generation, type: MASS, complete: true, samples: [], deleted: [r3] },
      mem.bucket,
    );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2026-01",
      pruneAfterArchive: true,
    });
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(eq(healthCoverage.type, MASS));
    status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === MASS)).toMatchObject({
      count: 1,
      earliest: "2026-01-15T15:00:00.000Z",
      latest: "2026-01-15T15:00:00.000Z",
    });

    // Delete a1 from ACTIVITY -> compacting updates earliest to a2 (never 2010-05-01!).
    await uploadHealth(
      phone,
      {
        generation,
        type: ACTIVITY,
        complete: true,
        samples: [],
        deleted: [a1],
      },
      mem.bucket,
    );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: activityStream!.id,
      monthKey: "2026-01",
      pruneAfterArchive: true,
    });
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(eq(healthCoverage.type, ACTIVITY));
    status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === ACTIVITY)).toMatchObject({
      count: 2,
      earliest: "2026-01-20T15:00:00.000Z",
      latest: "2026-01-20T15:00:00.000Z",
    });
  });

  it("preserves surviving cold archived contributions in HealthDay for quantity, sleep stages, and sleeping HR on late updates", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS, SLEEP, HR]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const step1 = randomUUID();
    const step2 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: step1,
          start: "2026-05-10T16:00:00.000Z",
          end: "2026-05-10T16:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 3000,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: step2,
          start: "2026-05-10T18:00:00.000Z",
          end: "2026-05-10T18:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 2000,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const sleepDeep = randomUUID();
    const sleepRem = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: SLEEP,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: sleepDeep,
          start: "2026-05-10T06:00:00.000Z", // 23:00 PDT May 9 -> wakeDate 2026-05-10
          end: "2026-05-10T08:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepDeep",
          detail: "{}",
          parts: 0,
        },
        {
          uuid: sleepRem,
          start: "2026-05-10T08:00:00.000Z",
          end: "2026-05-10T10:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepREM",
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const hr1 = randomUUID();
    const hr2 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: HR,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: hr1,
          start: "2026-05-10T06:10:00.000Z",
          end: "2026-05-10T06:10:00.000Z",
          source: "Watch",
          unit: "count/min",
          value: 50,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: hr2,
          start: "2026-05-10T08:10:00.000Z",
          end: "2026-05-10T08:10:00.000Z",
          source: "Watch",
          unit: "count/min",
          value: 60,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    // Archive all three streams and prune ALL hot HealthReading rows.
    await archivePendingHealthReadings(ctx.db, mem.bucket, { maxMonths: 10 });
    await client.delete(healthReading);

    // 1. Quantity late upload + delete must preserve surviving archived steps.
    const step3 = randomUUID();
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: step3,
            start: "2026-05-10T20:00:00.000Z",
            end: "2026-05-10T20:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 1000,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    let stepsQty = await readDailyHealthQuantity(
      ctx.db,
      owner.id,
      STEPS,
      "2026-05-10",
      "2026-05-10",
    );
    expect(stepsQty.byDay.get("2026-05-10")).toBe(6000);

    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        samples: [],
        deleted: [step2],
      },
      mem.bucket,
    );
    stepsQty = await readDailyHealthQuantity(
      ctx.db,
      owner.id,
      STEPS,
      "2026-05-10",
      "2026-05-10",
    );
    expect(stepsQty.byDay.get("2026-05-10")).toBe(4000);

    // 2. Sleep late upload must preserve archived sleep stages AND archived sleeping HR.
    const sleepCore = randomUUID();
    await uploadHealth(
      phone,
      {
        generation,
        type: SLEEP,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: sleepCore,
            start: "2026-05-10T10:00:00.000Z",
            end: "2026-05-10T11:00:00.000Z",
            source: "Watch",
            unit: null,
            value: null,
            label: "asleepCore",
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const [sleepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, SLEEP)),
      );
    let [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-05-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep).toMatchObject({
      asleepDeep: 2,
      asleepREM: 2,
      asleepCore: 1,
      totalAsleepHours: 5,
      sleepingHrBpm: 55,
    });

    // 3. HR late upload + delete must preserve surviving archived HR samples in sleepingHrBpm.
    const hr3 = randomUUID();
    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: hr3,
            start: "2026-05-10T09:10:00.000Z",
            end: "2026-05-10T09:10:00.000Z",
            source: "Watch",
            unit: "count/min",
            value: 70,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-05-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep?.sleepingHrBpm).toBe(60);

    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        samples: [],
        deleted: [hr1],
      },
      mem.bucket,
    );
    [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-05-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep?.sleepingHrBpm).toBe(65);
  });

  it("handles cold multipart replay idempotently without missing staged parts or double-counting coverage", async () => {
    const { phone, owner, generation } = await setupMember([WORKOUT]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const liveWorkout = randomUUID();
    const deletedWorkout = randomUUID();

    for (const [uuid, start, end, p0, p1] of [
      [
        liveWorkout,
        "2026-06-10T16:00:00.000Z",
        "2026-06-10T16:45:00.000Z",
        '{"route":[1,2],',
        '"kind":"run"}',
      ],
      [
        deletedWorkout,
        "2026-06-11T16:00:00.000Z",
        "2026-06-11T16:30:00.000Z",
        '{"route":[3,4],',
        '"kind":"bike"}',
      ],
    ] as const) {
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        uuid,
        index: 0,
        data: p0,
      });
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        uuid,
        index: 1,
        data: p1,
      });
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid,
            start,
            end,
            source: "Watch",
            unit: null,
            value: null,
            label: "workout",
            detail: null,
            parts: 2,
          },
        ],
      });
    }

    // Archive, delete deletedWorkout, and prune all hot HealthReading & HealthReadingPart rows.
    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    await uploadHealth(
      phone,
      {
        generation,
        type: WORKOUT,
        complete: true,
        samples: [],
        deleted: [deletedWorkout],
      },
      mem.bucket,
    );
    expect(await client.select().from(healthReading)).toEqual([]);
    expect(await client.select().from(healthReadingPart)).toEqual([]);

    // Replay parts and multipart envelopes for BOTH liveWorkout and deletedWorkout.
    await uploadHealth(
      phone,
      {
        generation,
        type: WORKOUT,
        uuid: liveWorkout,
        index: 0,
        data: '{"route":[1,2],',
      },
      mem.bucket,
    );
    await uploadHealth(
      phone,
      {
        generation,
        type: WORKOUT,
        uuid: liveWorkout,
        index: 1,
        data: '"kind":"run"}',
      },
      mem.bucket,
    );
    await uploadHealth(
      phone,
      {
        generation,
        type: WORKOUT,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: liveWorkout,
            start: "2026-06-10T16:00:00.000Z",
            end: "2026-06-10T16:45:00.000Z",
            source: "Watch",
            unit: null,
            value: null,
            label: "workout",
            detail: null,
            parts: 2,
          },
          {
            uuid: deletedWorkout,
            start: "2026-06-11T16:00:00.000Z",
            end: "2026-06-11T16:30:00.000Z",
            source: "Watch",
            unit: null,
            value: null,
            label: "workout",
            detail: null,
            parts: 2,
          },
        ],
      },
      mem.bucket,
    );

    // Coverage count must remain 1 (no double-count), hot tables remain empty,
    // tombstone blocks deletedWorkout, and R2 detail reads still succeed!
    const status = await healthStatus(phone);
    expect(status.coverage.find((c) => c.type === WORKOUT)?.count).toBe(1);
    expect(await client.select().from(healthReading)).toEqual([]);
    expect(await client.select().from(healthReadingPart)).toEqual([]);
    const tombstones = await client.select().from(healthReadingTombstone);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).toMatchObject({
      uuid: deletedWorkout,
      activeMonthKey: null,
    });
    expect(
      await healthDetail(
        ctx.db,
        owner.id,
        { type: WORKOUT, uuid: liveWorkout, index: 1 },
        mem.bucket,
      ),
    ).toEqual({ data: '"kind":"run"}', parts: 2 });
  });

  it("serializes concurrent first sleep and heart-rate uploads in canonical lock order so sleepingHrBpm is never missed", async () => {
    const { phone, owner, generation } = await setupMember([SLEEP, HR]);
    const client = getDb(ctx.db);

    await Promise.all([
      uploadHealth(phone, {
        generation,
        type: SLEEP,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: randomUUID(),
            start: "2026-07-10T06:00:00.000Z",
            end: "2026-07-10T10:00:00.000Z",
            source: "Watch",
            unit: null,
            value: null,
            label: "asleepCore",
            detail: "{}",
            parts: 0,
          },
        ],
      }),
      uploadHealth(phone, {
        generation,
        type: HR,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: randomUUID(),
            start: "2026-07-10T07:00:00.000Z",
            end: "2026-07-10T07:00:00.000Z",
            source: "Watch",
            unit: "count/min",
            value: 54,
            detail: "{}",
            parts: 0,
          },
        ],
      }),
    ]);

    const [sleepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, SLEEP)),
      );
    const [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2026-07-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep?.sleepingHrBpm).toBe(54);
  });

  it("retains rollback deletion outbox on failed R2 cleanup, drains on repeat erase, preserves null legacy bounds, and backfills cold-only streams", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2025-11-10T15:00:00.000Z",
          end: "2025-11-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 1500,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2026-01-12T15:00:00.000Z",
          end: "2026-01-12T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 2500,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    // 1. Simulate legacy NULL coverage bounds + archive only one month (2026-01):
    // must NOT fabricate incomplete single-month bounds.
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(
        and(
          eq(healthCoverage.memberId, owner.id),
          eq(healthCoverage.type, STEPS),
        ),
      );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2026-01",
    });
    const [covAfterOneMonth] = await client
      .select({
        earliest: healthCoverage.earliest,
        latest: healthCoverage.latest,
      })
      .from(healthCoverage)
      .where(
        and(
          eq(healthCoverage.memberId, owner.id),
          eq(healthCoverage.type, STEPS),
        ),
      );
    expect(covAfterOneMonth).toEqual({ earliest: null, latest: null });
    const statusFull = await healthStatus(phone, undefined, mem.bucket);
    expect(statusFull.coverage.find((c) => c.type === STEPS)).toMatchObject({
      earliest: "2025-11-10T15:00:00.000Z",
      latest: "2026-01-12T15:00:00.000Z",
    });

    // 2. Archive remaining month, prune all hot HealthReading & HealthDay rows,
    // reset daysRolledUp=false, and verify backfillPendingHealthDays rebuilds
    // HealthDay from cold locators + R2 segments!
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-11",
    });
    await client.delete(healthReading);
    await client.delete(healthDay);
    await client
      .update(healthStream)
      .set({ daysRolledUp: false, rollupVersion: 1 })
      .where(eq(healthStream.id, stepStream!.id));

    setCfEnv(fromPartial({ ARCHIVE_BUCKET: mem.bucket }));
    try {
      const bf = await backfillPendingHealthDays(ctx.db);
      expect(bf.processedStreams).toBe(1);
    } finally {
      setCfEnv(undefined);
    }
    const rebuiltDays = await client
      .select({ date: healthDay.date, sum: healthDay.sum })
      .from(healthDay)
      .where(eq(healthDay.streamId, stepStream!.id))
      .orderBy(asc(healthDay.date));
    expect(rebuiltDays).toEqual([
      { date: "2025-11-10", sum: 1500 },
      { date: "2026-01-12", sum: 2500 },
    ]);

    // 3. Failed verification + failed rollback delete keeps durable outbox row;
    // repeat disconnectHealth(erase=true) with zero remaining segments drains it.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: randomUUID(),
            start: "2026-03-10T15:00:00.000Z",
            end: "2026-03-10T15:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 400,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const corruptAndDeleteFailBucket: R2Bucket = fromPartial({
      put: async (key: string, value: ArrayBuffer | ArrayBufferView) => {
        await mem.bucket.put(key, value);
        return null;
      },
      get: async () =>
        fromPartial({
          size: 3,
          arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        }),
      delete: async () => {
        throw new Error("simulated R2 delete outage during rollback");
      },
    });
    await expect(
      archiveHealthStreamMonth(ctx.db, corruptAndDeleteFailBucket, {
        streamId: stepStream!.id,
        monthKey: "2026-03",
        reservationGraceMs: 0,
      }),
    ).rejects.toThrow("failed verification");
    const outboxAfterRollback = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(outboxAfterRollback).toHaveLength(1);
    expect(outboxAfterRollback[0]!.attempts).toBe(1);

    // Erase once without bucket (segments removed, all keys queued in outbox).
    await disconnectHealth(phone, true, undefined);
    const queuedBeforeRepeat = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(queuedBeforeRepeat.length).toBeGreaterThanOrEqual(3);

    // Repeat erase with working bucket even though 0 segments remain -> drains all!
    await disconnectHealth(phone, true, mem.bucket);
    const remainingOutbox = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(remainingOutbox).toEqual([]);
    expect(mem.store.size).toBe(0);
  });

  it("coordinates uploader and drainer via per-object lock so concurrent drain never deletes an active upload before publication", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2026-04-10T15:00:00.000Z",
          end: "2026-04-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 4200,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    // Intercept bucket.put so that AFTER bytes land in R2 (while the upload
    // transaction is still uncommitted and holds health-archive-object), a
    // concurrent drainPendingHealthArchiveDeletions runs with minAgeMs=0.
    let concurrentDrainResult: Awaited<
      ReturnType<typeof drainPendingHealthArchiveDeletions>
    > | null = null;
    const coordinatedBucket: R2Bucket = fromPartial({
      put: async (key: string, value: ArrayBuffer | ArrayBufferView) => {
        const res = await mem.bucket.put(key, value);
        concurrentDrainResult = await drainPendingHealthArchiveDeletions(
          ctx.db,
          mem.bucket,
          { memberId: owner.id, minAgeMs: 0 },
        );
        return res;
      },
      get: (key: string) => mem.bucket.get(key),
      delete: (keys: string | string[]) => mem.bucket.delete(keys),
    });

    const archived = await archiveHealthStreamMonth(ctx.db, coordinatedBucket, {
      streamId: stepStream!.id,
      monthKey: "2026-04",
    });
    expect(archived?.verification.ok).toBe(true);
    // Concurrent drainer skipped the actively uploading object!
    expect(concurrentDrainResult).toEqual({
      deletedCount: 0,
      failedCount: 0,
      failedKeys: [],
    });
    // Published segment's R2 object is intact and verifies cleanly!
    expect(mem.store.has(archived!.segment.objectKey)).toBe(true);
    const verified = await verifyHealthArchiveSegment(
      ctx.db,
      mem.bucket,
      archived!.segment.id,
    );
    expect(verified.ok).toBe(true);
    // Outbox reservation was removed atomically on commit.
    const outboxAfterCommit = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(outboxAfterCommit).toEqual([]);
  });

  it("enforces 60-day hot window, rollup-v2 prune guard, legacy tombstone sync/prune, and zero tombstones for normal live uploads", async () => {
    const { phone, owner, generation } = await setupMember([MASS, WORKOUT]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    expect(HEALTH_HOT_RETENTION_DAYS).toBe(60);

    // Compute dynamic dates guaranteed strictly older than 60d (closed month)
    // and strictly inside the 60d hot window (current UTC month).
    const now = new Date();
    const coldDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 15, 15, 0, 0, 0),
    );
    const hotDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 15, 0, 0, 0),
    );
    const coldMonthKey = utcMonthKey(coldDate);

    const coldMassUuid = randomUUID();
    const hotMassUuid = randomUUID();
    const coldWorkoutUuid = randomUUID();
    const hotWorkoutUuid = randomUUID();
    const legacyTombstoneUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: coldMassUuid,
          start: coldDate.toISOString(),
          end: coldDate.toISOString(),
          source: "Scale",
          unit: "kg",
          value: 74.1,
          detail: '{"window":"cold"}',
          parts: 0,
        },
        {
          uuid: hotMassUuid,
          start: hotDate.toISOString(),
          end: hotDate.toISOString(),
          source: "Scale",
          unit: "kg",
          value: 73.5,
          detail: '{"window":"hot"}',
          parts: 0,
        },
      ],
    });

    for (const [uuid, dt, p0, p1] of [
      [coldWorkoutUuid, coldDate, '{"part":0,', '"window":"cold"}'],
      [hotWorkoutUuid, hotDate, '{"part":0,', '"window":"hot"}'],
    ] as const) {
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        uuid,
        index: 0,
        data: p0,
      });
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        uuid,
        index: 1,
        data: p1,
      });
      await uploadHealth(phone, {
        generation,
        type: WORKOUT,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid,
            start: dt.toISOString(),
            end: new Date(dt.getTime() + 1800_000).toISOString(),
            source: "Watch",
            unit: null,
            value: null,
            label: "running",
            detail: null,
            parts: 2,
          },
        ],
      });
    }

    const [massStream] = await client
      .select()
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const [workoutStream] = await client
      .select()
      .from(healthStream)
      .where(
        and(
          eq(healthStream.memberId, owner.id),
          eq(healthStream.type, WORKOUT),
        ),
      );

    // Seed a legacy `HealthReading` tombstone row (`start = NULL`).
    await client.insert(healthReading).values({
      streamId: massStream!.id,
      uuid: legacyTombstoneUuid,
      start: null,
      end: null,
      value: null,
      originId: null,
      parts: 0,
      flags: 0,
      label: null,
      extra: null,
    });

    // 1. Downgrade MASS to rollupVersion = 1 and WORKOUT to daysRolledUp = false:
    //    archivePendingHealthReadings(pruneAfterArchive: true) MUST NOT prune
    //    either stream until HealthDay v2 finishes, though legacy tombstones
    //    still sync and prune safely!
    await client
      .update(healthStream)
      .set({ rollupVersion: 1 })
      .where(eq(healthStream.id, massStream!.id));
    await client
      .update(healthStream)
      .set({ daysRolledUp: false })
      .where(eq(healthStream.id, workoutStream!.id));

    const blockedPass = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(blockedPass.archivedMonths).toBe(0);
    expect(blockedPass.prunedReadings).toBe(0);
    expect(blockedPass.prunedTombstones).toBe(1);

    // Legacy tombstone row moved to HealthReadingTombstone and pruned from HealthReading!
    const syncedTombstones = await client.select().from(healthReadingTombstone);
    expect(syncedTombstones).toHaveLength(1);
    expect(syncedTombstones[0]).toMatchObject({
      streamId: massStream!.id,
      uuid: legacyTombstoneUuid,
      activeMonthKey: null,
    });
    expect(
      await client
        .select()
        .from(healthReading)
        .where(eq(healthReading.uuid, legacyTombstoneUuid)),
    ).toEqual([]);

    // Direct archiveHealthStreamMonth(pruneAfterArchive: true) on a v1 stream
    // archives to R2 but MUST NOT prune hot rows!
    const unrolledArchive = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: coldMonthKey,
      pruneAfterArchive: true,
    });
    expect(unrolledArchive?.prunedReadings).toBe(0);
    expect(
      await client
        .select()
        .from(healthReading)
        .where(eq(healthReading.uuid, coldMassUuid)),
    ).toHaveLength(1);

    // 2. Finish backfillPendingHealthDays -> both streams graduate to v2.
    let bfPasses = 0;
    while (bfPasses < 10) {
      bfPasses++;
      const res = await backfillPendingHealthDays(ctx.db, mem.bucket);
      if (!res.more) break;
    }

    // 3. Now archivePendingHealthReadings(pruneAfterArchive: true) archives &
    //    prunes ONLY the closed cold months (>60d) and leaves hot months (<60d)
    //    untouched in HealthReading + HealthReadingPart!
    const prunedPass = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(prunedPass.archivedMonths).toBe(2);
    expect(prunedPass.prunedReadings).toBe(2);
    expect(prunedPass.prunedParts).toBe(2);
    expect(prunedPass.more).toBe(false);

    // Cold readings + cold parts are gone from Neon; hot readings + hot parts remain!
    const remainingReadings = await client
      .select({ uuid: healthReading.uuid })
      .from(healthReading);
    expect(remainingReadings.map((r) => r.uuid).sort()).toEqual(
      [hotMassUuid, hotWorkoutUuid].sort(),
    );
    const remainingParts = await client
      .select({ uuid: healthReadingPart.uuid })
      .from(healthReadingPart);
    expect(remainingParts).toHaveLength(2);
    expect(remainingParts.every((p) => p.uuid === hotWorkoutUuid)).toBe(true);

    // Normal brand-new upload in the hot window creates ZERO tombstone rows!
    const brandNewHotUuid = randomUUID();
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: brandNewHotUuid,
            start: new Date(hotDate.getTime() + 3600_000).toISOString(),
            end: new Date(hotDate.getTime() + 3600_000).toISOString(),
            source: "Scale",
            unit: "kg",
            value: 73.2,
            detail: '{"window":"hot-new"}',
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const tombstonesAfterHotUpload = await client
      .select()
      .from(healthReadingTombstone);
    // Only the legacy tombstone exists; zero rows added for live hot uploads!
    expect(tombstonesAfterHotUpload).toHaveLength(1);
    expect(tombstonesAfterHotUpload[0]!.uuid).toBe(legacyTombstoneUuid);

    // Second archivePendingHealthReadings pass finds 0 pending closed months!
    const noopPass = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(noopPass.archivedMonths).toBe(0);
    expect(noopPass.more).toBe(false);

    // syncHealthTombstones idempotency check
    const noopSync = await syncHealthTombstones(ctx.db, undefined, {
      pruneSyncedTombstones: true,
    });
    expect(noopSync).toEqual({ syncedCount: 0, prunedCount: 0 });
  });

  it("matches PostgreSQL get_bit bit-for-bit in buildUuidBloomFilter and findCandidateLiveSegmentsForUuids", async () => {
    const { phone, owner, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const janUuids = Array.from({ length: 12 }, () => randomUUID());
    const febUuids = Array.from({ length: 12 }, () => randomUUID());
    const absentUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        ...janUuids.map((uuid, idx) => ({
          uuid,
          start: `2025-01-${String(idx + 1).padStart(2, "0")}T15:00:00.000Z`,
          end: `2025-01-${String(idx + 1).padStart(2, "0")}T15:00:00.000Z`,
          source: "Scale",
          unit: "kg",
          value: 74 + idx * 0.1,
          detail: "{}",
          parts: 0,
        })),
        ...febUuids.map((uuid, idx) => ({
          uuid,
          start: `2025-02-${String(idx + 1).padStart(2, "0")}T15:00:00.000Z`,
          end: `2025-02-${String(idx + 1).padStart(2, "0")}T15:00:00.000Z`,
          source: "Scale",
          unit: "kg",
          value: 73 + idx * 0.1,
          detail: "{}",
          parts: 0,
        })),
      ],
    });

    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(archived.segments).toHaveLength(2);
    const janSeg = archived.segments.find((s) => s.monthKey === "2025-01")!;
    const febSeg = archived.segments.find((s) => s.monthKey === "2025-02")!;
    expect(janSeg.uuidBloom).toBeInstanceOf(Uint8Array);
    expect(janSeg.uuidBloom!.byteLength).toBeGreaterThanOrEqual(64);

    // Direct bit-for-bit parity check between JS buildUuidBloomFilter and PostgreSQL get_bit().
    const localBloom = buildUuidBloomFilter(janUuids);
    const bitCount = localBloom.byteLength * 8;
    const pgBits = await client.execute<{ pos: number; bit: number }>(sql`
      SELECT gs AS pos, get_bit(s."uuidBloom", gs) AS bit
      FROM "HealthArchiveSegment" s,
      generate_series(0, ${bitCount - 1}) AS gs
      WHERE s.id = ${janSeg.id}
      ORDER BY gs ASC
    `);
    expect(pgBits.rows).toHaveLength(bitCount);
    for (const row of pgBits.rows) {
      const pos = Number(row.pos);
      const jsBit = (localBloom[pos >> 3]! >> (pos & 7)) & 1;
      expect(Number(row.bit)).toBe(jsBit);
    }

    // Verify every probe bit for every janUuid is 1 in PostgreSQL get_bit().
    for (const uuid of janUuids) {
      const [h1, h2] = uuidBloomHashes(uuid);
      for (let i = 0; i < UUID_BLOOM_K; i++) {
        const pos = (h1 + i * h2) % bitCount;
        expect(Number(pgBits.rows[pos]!.bit)).toBe(1);
      }
    }

    // Postgres-evaluated lookup isolates the exact segment with zero false negatives.
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const hitJan = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      massStream!.id,
      [janUuids[0]!],
    );
    expect(hitJan.map((s) => s.monthKey)).toEqual(["2025-01"]);

    const hitFeb = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      massStream!.id,
      [febUuids[0]!],
    );
    expect(hitFeb.map((s) => s.monthKey)).toEqual(["2025-02"]);

    const hitNone = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      massStream!.id,
      [absentUuid],
    );
    expect(hitNone).toEqual([]);

    // Legacy segment with uuidBloom = NULL matches conservatively (zero false negatives).
    await client
      .update(healthArchiveSegment)
      .set({ uuidBloom: null })
      .where(eq(healthArchiveSegment.id, febSeg.id));
    const hitLegacy = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      massStream!.id,
      [absentUuid],
    );
    expect(hitLegacy.map((s) => s.monthKey)).toEqual(["2025-02"]);
  });

  it("handles cross-month move of a pruned January UUID into the current hot month with zero double-count and zero tombstones for brand-new historical inserts", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const movedUuid = randomUUID();
    const janStayUuid = randomUUID();
    const brandNewHistoricalUuid = randomUUID();

    // Seed two closed-month January readings and archive+prune them.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: movedUuid,
            start: "2025-01-10T16:00:00.000Z",
            end: "2025-01-10T16:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 3000,
            detail: "{}",
            parts: 0,
          },
          {
            uuid: janStayUuid,
            start: "2025-01-10T18:00:00.000Z",
            end: "2025-01-10T18:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 2000,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(await client.select().from(healthReading)).toEqual([]);

    // 1. Brand-new historical insert into a different old month writes ZERO tombstones.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: brandNewHistoricalUuid,
            start: "2025-02-10T16:00:00.000Z",
            end: "2025-02-10T16:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 4000,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    expect(await client.select().from(healthReadingTombstone)).toEqual([]);
    let status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === STEPS)?.count).toBe(3);

    // 2. Move pruned January movedUuid into the CURRENT hot UTC month!
    const now = new Date();
    const hotMoveDate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 2, 16, 0, 0, 0),
    );
    const hotMonthKey = utcMonthKey(hotMoveDate);
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: movedUuid,
            start: hotMoveDate.toISOString(),
            end: new Date(hotMoveDate.getTime() + 600_000).toISOString(),
            source: "Watch",
            unit: "count",
            value: 3500,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // Coverage count MUST stay 3 (no double-count!).
    status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === STEPS)?.count).toBe(3);

    // January HealthDay MUST drop movedUuid's 3000 steps (leaving only janStayUuid's 2000).
    const janQty = await readDailyHealthQuantity(
      ctx.db,
      owner.id,
      STEPS,
      "2025-01-10",
      "2025-01-10",
    );
    expect(janQty.byDay.get("2025-01-10")).toBe(2000);

    // Active-month move tombstone MUST be recorded pointing to the current hot month.
    const tombstones = await client.select().from(healthReadingTombstone);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).toMatchObject({
      uuid: movedUuid,
      activeMonthKey: hotMonthKey,
    });
    expect(tombstones[0]!.reconciledAt).not.toBeNull();

    // Archive+prune the destination month too (includeHot: true) and verify
    // movedUuid NEVER resurrects in January!
    const [stepsStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepsStream!.id,
      monthKey: hotMonthKey,
      pruneAfterArchive: true,
    });
    const janBrowse = await browseHealth(
      ctx.db,
      owner.id,
      {
        type: STEPS,
        from: "2025-01-01T00:00:00.000Z",
        before: "2025-02-01T00:00:00.000Z",
        limit: 10,
      },
      mem.bucket,
    );
    expect(janBrowse.samples.map((s) => s.uuid)).toEqual([janStayUuid]);
  });

  it("defers unreconciled cold deletes on large streams or missing bucket via reconciledAt = NULL and finishes durably in reconcilePendingHealthTombstones", async () => {
    const { phone, owner, generation } = await setupMember([SLEEP, HR]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    // Create 14 archived months (> 12 segment cap) of HR readings plus sleep on month 1.
    const hrByMonth: string[] = [];
    const hrSamples = [];
    for (let m = 0; m < 14; m++) {
      const year = 2024 + Math.floor(m / 12);
      const month = (m % 12) + 1;
      const uuid = randomUUID();
      hrByMonth.push(uuid);
      hrSamples.push({
        uuid,
        start: `${year}-${String(month).padStart(2, "0")}-10T07:00:00.000Z`,
        end: `${year}-${String(month).padStart(2, "0")}-10T07:00:00.000Z`,
        source: "Watch",
        unit: "count/min",
        value: 50 + m * 2,
        detail: "{}",
        parts: 0,
      });
    }
    const hrKeepJan = randomUUID();
    hrSamples.push({
      uuid: hrKeepJan,
      start: "2024-01-10T08:00:00.000Z",
      end: "2024-01-10T08:00:00.000Z",
      source: "Watch",
      unit: "count/min",
      value: 62,
      detail: "{}",
      parts: 0,
    });

    await uploadHealth(phone, {
      generation,
      type: SLEEP,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2024-01-10T06:00:00.000Z",
          end: "2024-01-10T10:00:00.000Z",
          source: "Watch",
          unit: null,
          value: null,
          label: "asleepCore",
          detail: "{}",
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: HR,
      complete: true,
      deleted: [],
      samples: hrSamples,
    });

    // Archive and prune all 14 HR months + sleep.
    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 20,
      pruneAfterArchive: true,
    });
    expect(archived.archivedMonths).toBe(15);
    expect(await client.select().from(healthReading)).toEqual([]);

    const [sleepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, SLEEP)),
      );
    const [hrStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, HR)),
      );

    // Baseline sleeping HR on 2024-01-10 is avg(50, 62) = 56.
    let [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2024-01-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep?.sleepingHrBpm).toBe(56);

    // 1. Delete 13 cold HR samples across 13 distinct segments (> 12 matched segment cap):
    //    inline scan exceeds cap, so reconciledAt = NULL is persisted durably.
    const thirteenDeletes = hrByMonth.slice(0, 13);
    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        samples: [],
        deleted: thirteenDeletes,
      },
      mem.bucket,
    );

    // Also delete the 14th sample with bucket = undefined (missing bucket).
    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        samples: [],
        deleted: [hrByMonth[13]!],
      },
      undefined,
    );

    const pendingTombstones = await client
      .select()
      .from(healthReadingTombstone)
      .where(eq(healthReadingTombstone.streamId, hrStream!.id));
    expect(pendingTombstones).toHaveLength(14);
    expect(pendingTombstones.every((t) => t.reconciledAt === null)).toBe(true);

    // archivePendingHealthReadings skips pruning a stream with unreconciled tombstones.
    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: randomUUID(),
            start: "2023-12-10T07:00:00.000Z",
            end: "2023-12-10T07:00:00.000Z",
            source: "Watch",
            unit: "count/min",
            value: 58,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const blockedByUnreconciled = await archivePendingHealthReadings(
      ctx.db,
      mem.bucket,
      { maxMonths: 10, pruneAfterArchive: true },
    );
    expect(blockedByUnreconciled.archivedMonths).toBe(0);

    // 2. Run reconcilePendingHealthTombstones: decrements coverage count by 14,
    //    refreshes HealthDay & sleepingHrBpm (now only hrKeepJan = 62), and stamps reconciledAt!
    const reconciled = await reconcilePendingHealthTombstones(
      ctx.db,
      mem.bucket,
      { maxStreams: 6 },
    );
    expect(reconciled).toEqual({
      reconciledStreams: 1,
      reconciledTombstones: 14,
      failedStreams: 0,
      more: false,
    });

    const afterTombstones = await client
      .select()
      .from(healthReadingTombstone)
      .where(eq(healthReadingTombstone.streamId, hrStream!.id));
    expect(afterTombstones.every((t) => t.reconciledAt !== null)).toBe(true);

    const status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === HR)).toMatchObject({
      count: 2, // hrKeepJan + the 2023-12 sample
      earliest: "2023-12-10T07:00:00.000Z",
      latest: "2024-01-10T08:00:00.000Z",
    });

    [sleepDay] = await client
      .select()
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, sleepStream!.id),
          eq(healthDay.date, "2024-01-10"),
        ),
      );
    expect(sleepDay?.stages?.sleep?.sleepingHrBpm).toBe(62);

    // Now archivePendingHealthReadings can proceed and prune the 2023-12 HR sample!
    const unblocked = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(unblocked.archivedMonths).toBe(1);
    expect(unblocked.prunedReadings).toBe(1);
  });

  it("updates healthStatus extrema immediately on ordinary uploadHealth cold delete of earliest/latest without manual compaction", async () => {
    const { phone, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const earliestUuid = randomUUID();
    const middleUuid = randomUUID();
    const latestUuid = randomUUID();

    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: earliestUuid,
            start: "2025-01-05T15:00:00.000Z",
            end: "2025-01-05T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 74,
            detail: "{}",
            parts: 0,
          },
          {
            uuid: middleUuid,
            start: "2025-02-15T15:00:00.000Z",
            end: "2025-02-15T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 73,
            detail: "{}",
            parts: 0,
          },
          {
            uuid: latestUuid,
            start: "2025-03-25T15:00:00.000Z",
            end: "2025-03-25T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 72,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(await client.select().from(healthReading)).toEqual([]);

    // Delete earliest cold sample -> healthStatus immediately advances earliest to middleUuid
    // WITHOUT calling archiveHealthStreamMonth or clearing HealthCoverage!
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        samples: [],
        deleted: [earliestUuid],
      },
      mem.bucket,
    );
    let status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === MASS)).toMatchObject({
      count: 2,
      earliest: "2025-02-15T15:00:00.000Z",
      latest: "2025-03-25T15:00:00.000Z",
    });

    // Delete latest cold sample -> healthStatus immediately retreats latest to middleUuid!
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        samples: [],
        deleted: [latestUuid],
      },
      mem.bucket,
    );
    status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === MASS)).toMatchObject({
      count: 1,
      earliest: "2025-02-15T15:00:00.000Z",
      latest: "2025-02-15T15:00:00.000Z",
    });
  });

  it("rejects compaction when predecessor segment is corrupted (valid gzip with fewer records) and preserves original live segment", async () => {
    const { phone, owner, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const s1 = randomUUID();
    const s2 = randomUUID();
    const s3 = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: s1,
          start: "2025-01-05T15:00:00.000Z",
          end: "2025-01-05T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: s2,
          start: "2025-01-15T15:00:00.000Z",
          end: "2025-01-15T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 73.5,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );

    const gen1 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: massStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen1?.segment.sampleCount).toBe(2);

    // Replace R2 object with a valid gzipped NDJSON containing only 1 record (truncated).
    const truncated = await encodeHealthArchiveSegment([
      {
        uuid: s1,
        start: "2025-01-05T15:00:00.000Z",
        end: "2025-01-05T15:00:00.000Z",
        value: 74,
        source: "Scale",
        unit: "kg",
        envelope: "{}",
        parts: 0,
        flags: 0,
        label: null,
        extra: null,
      },
    ]);
    await mem.bucket.put(gen1!.segment.objectKey, truncated.bytes);

    // Upload a late 3rd sample in 2025-01 and attempt compaction.
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: s3,
            start: "2025-01-25T15:00:00.000Z",
            end: "2025-01-25T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 73,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    await expect(
      archiveHealthStreamMonth(ctx.db, mem.bucket, {
        streamId: massStream!.id,
        monthKey: "2025-01",
        pruneAfterArchive: true,
      }),
    ).rejects.toThrow("Predecessor segment");

    // Original live segment is untouched (not superseded, not queued for deletion)
    // and unused pre-upload reservation was removed since putStarted was false!
    const segmentsAfter = await client
      .select()
      .from(healthArchiveSegment)
      .where(eq(healthArchiveSegment.streamId, massStream!.id));
    expect(segmentsAfter).toHaveLength(1);
    expect(segmentsAfter[0]!.id).toBe(gen1!.segment.id);
    expect(segmentsAfter[0]!.supersededAt).toBeNull();
    expect(await client.select().from(healthArchiveDeletion)).toEqual([]);
  });

  it("preserves unexpired reservation across rollback mid-PUT and immediate erase before late PUT lands, then sweeps late PHI after reservationExpiresAt", async () => {
    const { phone, owner, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    expect(PRE_UPLOAD_RESERVATION_GRACE_MS).toBe(5 * 60_000);

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2025-04-10T15:00:00.000Z",
          end: "2025-04-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );

    // Simulate a lost DB session / mid-PUT error where the zombie R2 PUT has
    // NOT landed yet when archiveHealthStreamMonth throws and disconnectHealth(erase) runs.
    let latePutPayload: { key: string; bytes: Uint8Array } | null = null;
    const lostSessionBucket: R2Bucket = fromPartial({
      put: async (key: string, value: ArrayBuffer | ArrayBufferView) => {
        const view =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        latePutPayload = { key, bytes: new Uint8Array(view) };
        throw new Error("Simulated lost DB session during R2 PUT");
      },
      get: (key: string) => mem.bucket.get(key),
      delete: (keys: string | string[]) => mem.bucket.delete(keys),
    });

    await expect(
      archiveHealthStreamMonth(ctx.db, lostSessionBucket, {
        streamId: massStream!.id,
        monthKey: "2025-04",
        reservationGraceMs: 60_000,
      }),
    ).rejects.toThrow("Simulated lost DB session during R2 PUT");
    expect(latePutPayload).not.toBeNull();

    // Immediate consent erasure runs BEFORE the late PUT finishes:
    // reservation MUST be preserved with lastError = null because reservationExpiresAt > now!
    await disconnectHealth(phone, true, mem.bucket);
    const preserved = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(preserved).toHaveLength(1);
    expect(preserved[0]!.objectKey).toBe(latePutPayload!.key);
    expect(preserved[0]!.lastError).toBeNull();
    expect(preserved[0]!.reservationExpiresAt).not.toBeNull();

    // Zombie late-finishing PUT finally lands PHI in R2!
    await mem.bucket.put(latePutPayload!.key, latePutPayload!.bytes);
    expect(mem.store.has(latePutPayload!.key)).toBe(true);

    // Advance reservationExpiresAt into the past and run delayed drain:
    // late PHI object MUST be deleted from R2 AND the reservation row cleared!
    await client
      .update(healthArchiveDeletion)
      .set({ reservationExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(healthArchiveDeletion.objectKey, latePutPayload!.key));
    const swept = await drainPendingHealthArchiveDeletions(ctx.db, mem.bucket, {
      memberId: owner.id,
    });
    expect(swept).toEqual({
      deletedCount: 1,
      failedCount: 0,
      failedKeys: [],
    });
    expect(mem.store.has(latePutPayload!.key)).toBe(false);
    expect(
      await client
        .select()
        .from(healthArchiveDeletion)
        .where(eq(healthArchiveDeletion.memberId, owner.id)),
    ).toEqual([]);
  });

  it("isolates poison-pill failing months with HealthArchiveFailure backoff so healthy months archive/prune and deletion drain never starves", async () => {
    const { phone, owner, generation } = await setupMember([MASS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 75,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2025-02-10T15:00:00.000Z",
          end: "2025-02-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: randomUUID(),
          start: "2025-03-10T15:00:00.000Z",
          end: "2025-03-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 73,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );

    // Seed an unrelated pending deletion row to verify deletion drain succeeds independently.
    const orphanKey = `health/${owner.id}/${massStream!.id}/2024-12/${randomUUID()}.ndjson.gz`;
    await mem.bucket.put(orphanKey, new Uint8Array([1, 2, 3]));
    await client.insert(healthArchiveDeletion).values({
      objectKey: orphanKey,
      memberId: owner.id,
      reservationExpiresAt: null,
    });

    // Fail ONLY 2025-01 puts while 2025-02 and 2025-03 succeed.
    let failJan = true;
    const poisonBucket: R2Bucket = fromPartial({
      put: async (
        key: string,
        value: ArrayBuffer | ArrayBufferView,
        opts?: R2PutOptions,
      ) => {
        if (failJan && key.includes("/2025-01/")) {
          throw new Error("Simulated poison-pill R2 error on 2025-01");
        }
        return mem.bucket.put(key, value, opts);
      },
      get: (key: string) => mem.bucket.get(key),
      delete: (keys: string | string[]) => mem.bucket.delete(keys),
    });

    const pass1 = await archivePendingHealthReadings(ctx.db, poisonBucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(pass1.archivedMonths).toBe(2);
    expect(pass1.prunedReadings).toBe(2);
    expect(pass1.segments.map((s) => s.monthKey).sort()).toEqual([
      "2025-02",
      "2025-03",
    ]);
    expect(pass1.more).toBe(false);

    // HealthArchiveFailure recorded 2025-01 with attempts=1 and future nextRetryAt.
    const failures = await client
      .select()
      .from(healthArchiveFailure)
      .where(eq(healthArchiveFailure.streamId, massStream!.id));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      streamId: massStream!.id,
      monthKey: "2025-01",
      attempts: 1,
    });
    expect(failures[0]!.lastError).toContain("poison-pill");
    expect(failures[0]!.nextRetryAt.getTime()).toBeGreaterThan(Date.now());

    // Second pass skips backed-off 2025-01 and reports more = false (no spin loop!).
    const pass2 = await archivePendingHealthReadings(ctx.db, poisonBucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(pass2.archivedMonths).toBe(0);
    expect(pass2.more).toBe(false);

    // Deletion drain clears orphanKey independently of 2025-01 failure.
    const drained = await drainPendingHealthArchiveDeletions(
      ctx.db,
      mem.bucket,
      { memberId: owner.id, objectKeys: [orphanKey] },
    );
    expect(drained.deletedCount).toBe(1);
    expect(mem.store.has(orphanKey)).toBe(false);

    // Once backoff expires and the fault clears, 2025-01 archives and removes its failure row.
    failJan = false;
    await client
      .update(healthArchiveFailure)
      .set({ nextRetryAt: new Date(Date.now() - 1_000) })
      .where(eq(healthArchiveFailure.streamId, massStream!.id));
    const pass3 = await archivePendingHealthReadings(ctx.db, poisonBucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(pass3.archivedMonths).toBe(1);
    expect(pass3.prunedReadings).toBe(1);
    expect(
      await client
        .select()
        .from(healthArchiveFailure)
        .where(eq(healthArchiveFailure.streamId, massStream!.id)),
    ).toEqual([]);
  });

  it("handles dense-month bounds: 150k iterative extrema, >2,000 chunked UUID probes, and streaming encode/verify without RangeError", async () => {
    // 1. Iterative extrema on 150,000 timestamps (Math.min(...arr) would throw RangeError!).
    const baseMs = Date.parse("2025-05-01T00:00:00.000Z");
    const denseDates = Array.from(
      { length: 150_000 },
      (_, idx) => new Date(baseMs + idx * 1_000),
    );
    const extrema = computeDateExtrema(denseDates);
    expect(extrema.min?.getTime()).toBe(baseMs);
    expect(extrema.max?.getTime()).toBe(baseMs + 149_999 * 1_000);

    // 2. Streaming encode + streaming verify (collectRecords: false) + decode on 2,500 samples (> UUID_QUERY_CHUNK_SIZE).
    expect(UUID_QUERY_CHUNK_SIZE).toBe(2_000);
    const sampleCount = 2_500;
    const denseSamples = Array.from({ length: sampleCount }, (_, idx) => {
      const iso = new Date(baseMs + idx * 60_000).toISOString();
      return {
        uuid: randomUUID(),
        start: iso,
        end: iso,
        value: 60 + (idx % 30),
        source: "Watch",
        unit: "count/min",
        envelope: "{}",
        parts: 0,
        flags: 0,
        label: null,
        extra: null,
      };
    });

    const encoded = await encodeHealthArchiveSegment(denseSamples);
    expect(encoded.sampleCount).toBe(sampleCount);
    const mem = createMemoryR2Bucket();
    const key = `health/dense/1/2025-05/${randomUUID()}.ndjson.gz`;
    await mem.bucket.put(key, encoded.bytes);

    const verified = await verifyArchiveObject(
      mem.bucket,
      {
        segmentId: randomUUID(),
        objectKey: key,
        byteSize: encoded.byteSize,
        sha256: encoded.sha256,
        sampleCount,
        minStart: new Date(baseMs),
        maxStart: new Date(baseMs + (sampleCount - 1) * 60_000),
        minEnd: new Date(baseMs),
        maxEnd: new Date(baseMs + (sampleCount - 1) * 60_000),
        erasedAt: null,
      },
      { collectRecords: false },
    );
    expect(verified.verification.ok).toBe(true);
    expect(verified.verification.sampleCount).toBe(sampleCount);
    expect(verified.records).toEqual([]);

    const decoded = await decodeHealthArchiveSegment(encoded.bytes);
    expect(decoded).toHaveLength(sampleCount);

    // 3. Chunked UUID Bloom query (>2,000 UUIDs) against PostgreSQL.
    const { phone, owner, generation } = await setupMember([HR]);
    const targetUuid = denseSamples[sampleCount - 1]!.uuid;
    await uploadHealth(
      phone,
      {
        generation,
        type: HR,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: targetUuid,
            start: "2025-05-01T00:00:00.000Z",
            end: "2025-05-01T00:00:00.000Z",
            source: "Watch",
            unit: "count/min",
            value: 65,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    const [hrStream] = await getDb(ctx.db)
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, HR)),
      );
    const matched = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      hrStream!.id,
      denseSamples.map((s) => s.uuid),
    );
    expect(matched.map((s) => s.monthKey)).toEqual(["2025-05"]);
  });

  it("reads consistent MVCC snapshots in browseHealth, healthDetail, and readSleepingHeartRate across concurrent archive+prune", async () => {
    const { phone, owner, generation } = await setupMember([MASS, SLEEP, HR]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const janUuid = randomUUID();
    const febUuid = randomUUID();
    const hrUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: janUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: '{"m":"jan"}',
          parts: 0,
        },
        {
          uuid: febUuid,
          start: "2025-02-10T15:00:00.000Z",
          end: "2025-02-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 73,
          detail: '{"m":"feb"}',
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: HR,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: hrUuid,
          start: "2025-01-10T07:00:00.000Z",
          end: "2025-01-10T07:00:00.000Z",
          source: "Watch",
          unit: "count/min",
          value: 55,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const [hrStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, HR)),
      );

    // Run concurrent browseHealth + healthDetail + readSleepingHeartRate alongside
    // archiveHealthStreamMonth(pruneAfterArchive: true) so every reader sees
    // either pre-prune hot rows OR post-prune live R2 segment, never a dropped month!
    const browsePromises = Array.from({ length: 8 }, () =>
      browseHealth(ctx.db, owner.id, { type: MASS, limit: 10 }, mem.bucket),
    );
    const detailPromises = Array.from({ length: 4 }, () =>
      healthDetail(
        ctx.db,
        owner.id,
        { type: MASS, uuid: janUuid, index: 0 },
        mem.bucket,
      ),
    );
    const hrPromises = Array.from({ length: 4 }, () =>
      readSleepingHeartRate(
        ctx.db,
        owner.id,
        [
          {
            wakeDate: "2025-01-10",
            start: new Date("2025-01-10T06:00:00.000Z"),
            end: new Date("2025-01-10T09:00:00.000Z"),
          },
        ],
        mem.bucket,
      ),
    );

    const [archiveJan, archiveHr, browseResults, detailResults, hrResults] =
      await Promise.all([
        archiveHealthStreamMonth(ctx.db, mem.bucket, {
          streamId: massStream!.id,
          monthKey: "2025-01",
          pruneAfterArchive: true,
        }),
        archiveHealthStreamMonth(ctx.db, mem.bucket, {
          streamId: hrStream!.id,
          monthKey: "2025-01",
          pruneAfterArchive: true,
        }),
        Promise.all(browsePromises),
        Promise.all(detailPromises),
        Promise.all(hrPromises),
      ]);

    expect(archiveJan?.prunedReadings).toBe(1);
    expect(archiveHr?.prunedReadings).toBe(1);
    for (const res of browseResults) {
      expect(res.samples.map((s) => s.uuid)).toEqual([febUuid, janUuid]);
    }
    for (const detail of detailResults) {
      expect(detail).toEqual({ data: '{"m":"jan"}', parts: 1 });
    }
    for (const hrMap of hrResults) {
      expect(hrMap.get("2025-01-10")).toBe(55);
    }
  });

  it("rejects uploadHealth when archived stream lacks bucket or matched R2 object is missing, and streams valid >16-month historical replays without stalling", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();

    const archivedUuid = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: archivedUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 500,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 4,
      pruneAfterArchive: true,
    });
    expect(archived.segments).toHaveLength(1);
    const seg = archived.segments[0]!;

    // 1. Missing bucket on an archived stream must fail explicitly instead of skipping cold prior membership.
    await expect(
      uploadHealth(
        phone,
        {
          generation,
          type: STEPS,
          complete: true,
          deleted: [],
          samples: [
            {
              uuid: randomUUID(),
              start: "2025-02-10T15:00:00.000Z",
              end: "2025-02-10T15:10:00.000Z",
              source: "Watch",
              unit: "count",
              value: 250,
              detail: "{}",
              parts: 0,
            },
          ],
        },
        undefined,
      ),
    ).rejects.toThrow(/ARCHIVE_BUCKET is required/i);

    // 2. Missing Bloom-matched R2 object must fail explicitly instead of continuing.
    mem.store.delete(seg.objectKey);
    await expect(
      uploadHealth(
        phone,
        {
          generation,
          type: STEPS,
          complete: true,
          deleted: [],
          samples: [
            {
              uuid: archivedUuid,
              start: "2025-02-10T15:00:00.000Z",
              end: "2025-02-10T15:10:00.000Z",
              source: "Watch",
              unit: "count",
              value: 600,
              detail: "{}",
              parts: 0,
            },
          ],
        },
        mem.bucket,
      ),
    ).rejects.toThrow(/missing from R2/i);

    // 3. Valid historical replay spanning >16 archived months succeeds cleanly
    // without stalling Apple sync (bounded concurrent streaming probes).
    const multiMonthCount = 18;
    const multiMonthMem = createMemoryR2Bucket();
    const { phone: replayPhone, generation: replayGen } = await setupMember([
      STEPS,
    ]);
    const replayUuids: string[] = [];
    for (let idx = 0; idx < multiMonthCount; idx++) {
      const year = 2023 + Math.floor(idx / 12);
      const month = (idx % 12) + 1;
      const monthKey = `${year}-${String(month).padStart(2, "0")}`;
      const u = randomUUID();
      replayUuids.push(u);
      await uploadHealth(
        replayPhone,
        {
          generation: replayGen,
          type: STEPS,
          complete: true,
          deleted: [],
          samples: [
            {
              uuid: u,
              start: `${monthKey}-10T15:00:00.000Z`,
              end: `${monthKey}-10T15:10:00.000Z`,
              source: "Watch",
              unit: "count",
              value: 100 + idx,
              detail: "{}",
              parts: 0,
            },
          ],
        },
        multiMonthMem.bucket,
      );
    }
    const archivedMulti = await archivePendingHealthReadings(
      ctx.db,
      multiMonthMem.bucket,
      { maxMonths: multiMonthCount + 2, pruneAfterArchive: true },
    );
    expect(archivedMulti.archivedMonths).toBe(multiMonthCount);

    // Replay all 18 archived samples in a single upload batch: must succeed
    // without rejecting or double-counting coverage!
    await expect(
      uploadHealth(
        replayPhone,
        {
          generation: replayGen,
          type: STEPS,
          complete: true,
          deleted: [],
          samples: replayUuids.map((u, idx) => {
            const year = 2023 + Math.floor(idx / 12);
            const month = (idx % 12) + 1;
            const monthKey = `${year}-${String(month).padStart(2, "0")}`;
            return {
              uuid: u,
              start: `${monthKey}-10T15:00:00.000Z`,
              end: `${monthKey}-10T15:10:00.000Z`,
              source: "Watch",
              unit: "count",
              value: 100 + idx,
              detail: "{}",
              parts: 0,
            };
          }),
        },
        multiMonthMem.bucket,
      ),
    ).resolves.toBeUndefined();
    const replayStatus = await healthStatus(
      replayPhone,
      undefined,
      multiMonthMem.bucket,
    );
    expect(replayStatus.coverage.find((c) => c.type === STEPS)?.count).toBe(
      multiMonthCount,
    );
  });

  it("keeps batch-level Bloom FP <= 5 across 100 disjoint 10,000-record segments probed with 2,000 brand-new UUIDs (32 bits/sample, k = 22)", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const client = getDb(ctx.db);

    expect(UUID_BLOOM_K).toBe(22);

    // Seed stream row cleanly.
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [],
    });
    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    // Build 100 disjoint segments, each containing 10,000 distinct UUIDs.
    const segmentRows: Array<typeof healthArchiveSegment.$inferInsert> = [];
    let knownUuidFromSeg50 = "";
    let counter = 1;
    const makeSynthUuid = (n: number) =>
      `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

    for (let s = 0; s < 100; s++) {
      const uuids: string[] = [];
      for (let j = 0; j < 10_000; j++) {
        const u = makeSynthUuid(counter++);
        if (s === 50 && j === 42) knownUuidFromSeg50 = u;
        uuids.push(u);
      }
      const bloom = buildUuidBloomFilter(uuids);
      expect(bloom.byteLength).toBe(40_000); // 10,000 * 32 / 8
      const year = 2015 + Math.floor(s / 12);
      const month = (s % 12) + 1;
      const monthKey = `${year}-${String(month).padStart(2, "0")}`;
      const ts = new Date(`${monthKey}-15T12:00:00.000Z`);
      const id = randomUUID();
      segmentRows.push({
        id,
        streamId: stepStream!.id,
        monthKey,
        generation: 1,
        objectKey: `health/${owner.id}/${stepStream!.id}/${monthKey}/${id}.ndjson.gz`,
        byteSize: 65_536,
        sampleCount: 10_000,
        minStart: ts,
        maxStart: ts,
        minEnd: ts,
        maxEnd: ts,
        sha256: "a".repeat(64),
        uuidBloom: bloom,
      });
    }

    for (let i = 0; i < segmentRows.length; i += 25) {
      await client
        .insert(healthArchiveSegment)
        .values(segmentRows.slice(i, i + 25));
    }

    // Probe with 2,000 brand-new UUIDs not present in any segment (expected ~0.04 FPs).
    const freshUuids = Array.from({ length: 2_000 }, (_, idx) =>
      makeSynthUuid(10_000_000 + idx),
    );
    const falseMatches = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      stepStream!.id,
      freshUuids,
    );
    expect(falseMatches.length).toBeLessThanOrEqual(5);

    // Known UUID from segment 50 must always match segment 50 (0 false negatives).
    const trueMatches = await findCandidateLiveSegmentsForUuids(
      ctx.db,
      stepStream!.id,
      [knownUuidFromSeg50],
    );
    expect(trueMatches.some((s) => s.id === segmentRows[50]!.id)).toBe(true);
  });

  it("refreshes both origin and destination HealthDays while decrementing coverage once on deferred deletion of a moved cold sample", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const movedUuid = randomUUID();
    const keepMarUuid = randomUUID();
    const keepJanUuid = randomUUID();

    // 1. Upload initial March (2025-03) and January (2025-01) samples.
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: movedUuid,
          start: "2025-03-10T15:00:00.000Z",
          end: "2025-03-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 1000,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: keepMarUuid,
          start: "2025-03-10T16:00:00.000Z",
          end: "2025-03-10T16:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 500,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: keepJanUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 200,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    // 2. Archive & prune ONLY March first so movedUuid lives in the 2025-03 segment.
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-03",
      pruneAfterArchive: true,
    });

    // 3. Move movedUuid backward into January (2025-01); creates activeMonthKey = '2025-01'.
    //    2025-03 segment is NOT compacted yet, so movedUuid still physically exists in 2025-03.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: movedUuid,
            start: "2025-01-10T16:00:00.000Z",
            end: "2025-01-10T16:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 1000,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // 4. Archive & prune January so movedUuid now exists in BOTH 2025-03 and 2025-01 segments!
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });

    const beforeDays = await client
      .select({ date: healthDay.date, sum: healthDay.sum })
      .from(healthDay)
      .where(eq(healthDay.streamId, stepStream!.id))
      .orderBy(asc(healthDay.date));
    expect(beforeDays).toEqual([
      { date: "2025-01-10", sum: 1200 },
      { date: "2025-03-10", sum: 500 },
    ]);

    // 5. Defer-delete movedUuid (missing bucket forces reconciledAt = NULL and overwrites activeMonthKey = NULL).
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        samples: [],
        deleted: [movedUuid],
      },
      undefined,
    );

    // 6. Reconcile: must scan BOTH 2025-03 AND 2025-01 segments, decrement coverage
    //    ONCE (3 -> 2, not 1), and refresh 2025-01-10 HealthDay (1200 -> 200)!
    const reconciled = await reconcilePendingHealthTombstones(
      ctx.db,
      mem.bucket,
    );
    expect(reconciled).toEqual({
      reconciledStreams: 1,
      reconciledTombstones: 1,
      failedStreams: 0,
      more: false,
    });

    const status = await healthStatus(phone, undefined, mem.bucket);
    const cov = status.coverage.find((c) => c.type === STEPS)!;
    expect(cov.count).toBe(2);

    const afterDays = await client
      .select({ date: healthDay.date, sum: healthDay.sum })
      .from(healthDay)
      .where(eq(healthDay.streamId, stepStream!.id))
      .orderBy(asc(healthDay.date));
    expect(afterDays).toEqual([
      { date: "2025-01-10", sum: 200 },
      { date: "2025-03-10", sum: 500 },
    ]);
  });

  it("rechecks pending unreconciled tombstones under archival locks, aborts compaction cleanly, and preserves the segment until reconciliation completes", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const coldUuid = randomUUID();
    const hotUuid = randomUUID();

    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: coldUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 800,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    const gen1 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen1?.segment.generation).toBe(1);

    // Stage a second hot sample in 2025-01 so compaction has work to do.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: hotUuid,
            start: "2025-01-12T15:00:00.000Z",
            end: "2025-01-12T15:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 300,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    // Hold health-type lock while archiveHealthStreamMonth enters and waits,
    // then commit an unreconciled tombstone BEFORE releasing the lock.
    let archivePromise!: ReturnType<typeof archiveHealthStreamMonth>;
    await withTransactionDatabase(ctx.db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(txClient, "health-member", owner.id, "shared");
      await advisoryXactLock(txClient, "health-type", `${owner.id}/${STEPS}`);

      archivePromise = archiveHealthStreamMonth(ctx.db, mem.bucket, {
        streamId: stepStream!.id,
        monthKey: "2025-01",
        pruneAfterArchive: true,
      });

      // Wait until archiveHealthStreamMonth has persisted its pre-upload reservation
      // and is blocked on the health-type lock.
      for (let i = 0; i < 40; i++) {
        const resRows = await client
          .select({ objectKey: healthArchiveDeletion.objectKey })
          .from(healthArchiveDeletion)
          .where(eq(healthArchiveDeletion.memberId, owner.id));
        if (resRows.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      // Commit a deferred unreconciled tombstone under the held lock.
      await txClient.insert(healthReadingTombstone).values({
        streamId: stepStream!.id,
        uuid: coldUuid,
        activeMonthKey: null,
        reconciledAt: null,
      });
    });

    const archiveResult = await archivePromise;
    expect(archiveResult).toBeNull();

    // Unused pre-upload reservation was cleaned up and gen1 segment remains untouched.
    const remainingReservations = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.memberId, owner.id));
    expect(remainingReservations).toHaveLength(0);

    const liveSegs = await client
      .select()
      .from(healthArchiveSegment)
      .where(eq(healthArchiveSegment.streamId, stepStream!.id));
    expect(liveSegs).toHaveLength(1);
    expect(liveSegs[0]!.id).toBe(gen1!.segment.id);
    expect(liveSegs[0]!.supersededAt).toBeNull();

    // Reconciliation can now complete accurately using the preserved gen1 segment.
    const reconciled = await reconcilePendingHealthTombstones(
      ctx.db,
      mem.bucket,
    );
    expect(reconciled).toEqual({
      reconciledStreams: 1,
      reconciledTombstones: 1,
      failedStreams: 0,
      more: false,
    });
  });

  it("accounts for same-month hot overrides in recomputeCoverageBounds with zero tombstones without manual compaction", async () => {
    const MASS_TYPE = MASS;
    const { phone, owner, generation } = await setupMember([MASS_TYPE]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const u1 = randomUUID();
    const u2 = randomUUID();
    await uploadHealth(phone, {
      generation,
      type: MASS_TYPE,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: u1,
          start: "2025-01-01T15:00:00.000Z",
          end: "2025-01-01T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 75,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: u2,
          start: "2025-01-20T15:00:00.000Z",
          end: "2025-01-20T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 4,
      pruneAfterArchive: true,
    });

    // Re-upload u1 inside the SAME month (2025-01-01 -> 2025-01-15): zero tombstones!
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS_TYPE,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: u1,
            start: "2025-01-15T15:00:00.000Z",
            end: "2025-01-15T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 75.2,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(
          eq(healthStream.memberId, owner.id),
          eq(healthStream.type, MASS_TYPE),
        ),
      );
    const tombstones = await client
      .select()
      .from(healthReadingTombstone)
      .where(eq(healthReadingTombstone.streamId, massStream!.id));
    expect(tombstones).toHaveLength(0);

    // healthStatus must immediately hide Jan 1 and surface Jan 15 without manual compaction!
    const status1 = await healthStatus(phone, undefined, mem.bucket);
    const cov1 = status1.coverage.find((c) => c.type === MASS_TYPE)!;
    expect(cov1.count).toBe(2);
    expect(cov1.earliest).toBe("2025-01-15T15:00:00.000Z");
    expect(cov1.latest).toBe("2025-01-20T15:00:00.000Z");

    // Also move u2 inside the same month (2025-01-20 -> 2025-01-10): both bounds shift immediately.
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS_TYPE,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: u2,
            start: "2025-01-10T15:00:00.000Z",
            end: "2025-01-10T15:00:00.000Z",
            source: "Scale",
            unit: "kg",
            value: 74.1,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    const status2 = await healthStatus(phone, undefined, mem.bucket);
    const cov2 = status2.coverage.find((c) => c.type === MASS_TYPE)!;
    expect(cov2.count).toBe(2);
    expect(cov2.earliest).toBe("2025-01-10T15:00:00.000Z");
    expect(cov2.latest).toBe("2025-01-15T15:00:00.000Z");
  });

  it("refreshes reservationExpiresAt durably right before bucket.put when pre-PUT prep exceeds reservationGraceMs", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: randomUUID(),
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 500,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );
    await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });

    // Add a hot sample in 2025-01 so compaction reads & verifies predecessor before PUT.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: randomUUID(),
            start: "2025-01-12T15:00:00.000Z",
            end: "2025-01-12T15:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 300,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );

    const graceMs = 250;
    let delayedKey = "";
    let delayedBytes: Uint8Array | null = null;
    let firstGetDelayed = false;

    const slowPrepBucket: R2Bucket = fromPartial({
      get: async (key: string) => {
        if (!firstGetDelayed) {
          firstGetDelayed = true;
          // Sleep LONGER than reservationGraceMs before bucket.put begins!
          await new Promise((resolve) => setTimeout(resolve, graceMs + 80));
        }
        return mem.bucket.get(key);
      },
      put: async (key: string, value: ArrayBuffer | ArrayBufferView) => {
        delayedKey = key;
        delayedBytes =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        throw new Error("Simulated mid-PUT crash after slow pre-PUT prep");
      },
      delete: async (keys: string | string[]) => mem.bucket.delete(keys),
      head: async (key: string) => mem.bucket.head(key),
      list: async (opts?: Parameters<R2Bucket["list"]>[0]) =>
        mem.bucket.list(opts),
    });

    await expect(
      archiveHealthStreamMonth(ctx.db, slowPrepBucket, {
        streamId: stepStream!.id,
        monthKey: "2025-01",
        pruneAfterArchive: true,
        reservationGraceMs: graceMs,
      }),
    ).rejects.toThrow("Simulated mid-PUT crash after slow pre-PUT prep");

    expect(delayedKey).not.toBe("");

    // Reservation deadline must have been refreshed right before bucket.put,
    // so an immediate erase preserves the reservation row for the delayed sweep!
    const [resBeforeErase] = await client
      .select({
        reservationExpiresAt: healthArchiveDeletion.reservationExpiresAt,
      })
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.objectKey, delayedKey));
    expect(resBeforeErase?.reservationExpiresAt).toBeInstanceOf(Date);
    expect(resBeforeErase!.reservationExpiresAt!.getTime()).toBeGreaterThan(
      Date.now(),
    );

    await disconnectHealth(phone, true, mem.bucket);

    const [resAfterImmediateErase] = await client
      .select({ objectKey: healthArchiveDeletion.objectKey })
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.objectKey, delayedKey));
    expect(resAfterImmediateErase?.objectKey).toBe(delayedKey);

    // Late PUT lands after immediate erase; wait past refreshed grace and drain.
    await mem.bucket.put(delayedKey, delayedBytes);
    await new Promise((resolve) => setTimeout(resolve, graceMs + 60));

    const swept = await drainPendingHealthArchiveDeletions(ctx.db, mem.bucket, {
      memberId: owner.id,
    });
    expect(swept.deletedCount).toBe(1);
    expect(await mem.bucket.head(delayedKey)).toBeNull();

    const remaining = await client
      .select()
      .from(healthArchiveDeletion)
      .where(eq(healthArchiveDeletion.objectKey, delayedKey));
    expect(remaining).toHaveLength(0);
  });

  it("isolates a damaged stream in reconcilePendingHealthTombstones so healthy streams still reconcile without starvation or infinite loops", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([MASS, STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const massDelUuid = randomUUID();
    const massKeepUuid = randomUUID();
    const stepDelUuid = randomUUID();
    const stepKeepUuid = randomUUID();

    // Seed MASS first so its streamId is strictly lower than STEPS.
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: massDelUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 75,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: massKeepUuid,
          start: "2025-01-11T15:00:00.000Z",
          end: "2025-01-11T15:00:00.000Z",
          source: "Scale",
          unit: "kg",
          value: 74.5,
          detail: "{}",
          parts: 0,
        },
      ],
    });
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: stepDelUuid,
          start: "2025-01-10T15:00:00.000Z",
          end: "2025-01-10T15:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 900,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: stepKeepUuid,
          start: "2025-01-10T16:00:00.000Z",
          end: "2025-01-10T16:10:00.000Z",
          source: "Watch",
          unit: "count",
          value: 400,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const archived = await archivePendingHealthReadings(ctx.db, mem.bucket, {
      maxMonths: 10,
      pruneAfterArchive: true,
    });
    expect(archived.segments).toHaveLength(2);

    const [massStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, MASS)),
      );
    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );
    expect(massStream!.id).toBeLessThan(stepStream!.id);

    // Defer-delete one cold sample in BOTH streams.
    await uploadHealth(
      phone,
      {
        generation,
        type: MASS,
        complete: true,
        samples: [],
        deleted: [massDelUuid],
      },
      undefined,
    );
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        samples: [],
        deleted: [stepDelUuid],
      },
      undefined,
    );

    // Damage MASS stream by deleting its R2 object.
    const massSeg = archived.segments.find(
      (s) => s.streamId === massStream!.id,
    )!;
    mem.store.delete(massSeg.objectKey);

    // Even with maxStreams = 1, the damaged lower-ID MASS stream must NOT starve
    // the healthy STEPS stream, and `more` must be false once healthy streams finish.
    const pass1 = await reconcilePendingHealthTombstones(ctx.db, mem.bucket, {
      maxStreams: 1,
    });
    expect(pass1).toEqual({
      reconciledStreams: 1,
      reconciledTombstones: 1,
      failedStreams: 1,
      more: false,
    });

    // STEPS stream reconciled completely: coverage decremented and HealthDay updated.
    const status = await healthStatus(phone, undefined, mem.bucket);
    expect(status.coverage.find((c) => c.type === STEPS)?.count).toBe(1);
    const [stepDay] = await client
      .select({ sum: healthDay.sum })
      .from(healthDay)
      .where(
        and(
          eq(healthDay.streamId, stepStream!.id),
          eq(healthDay.date, "2025-01-10"),
        ),
      );
    expect(stepDay?.sum).toBe(400);

    // MASS tombstone remains pending (reconciledAt IS NULL) and a second pass returns more: false (no infinite loop).
    const [massTombstone] = await client
      .select({ reconciledAt: healthReadingTombstone.reconciledAt })
      .from(healthReadingTombstone)
      .where(
        and(
          eq(healthReadingTombstone.streamId, massStream!.id),
          eq(healthReadingTombstone.uuid, massDelUuid),
        ),
      );
    expect(massTombstone?.reconciledAt).toBeNull();

    const pass2 = await reconcilePendingHealthTombstones(ctx.db, mem.bucket, {
      maxStreams: 6,
    });
    expect(pass2).toEqual({
      reconciledStreams: 0,
      reconciledTombstones: 0,
      failedStreams: 1,
      more: false,
    });
  });

  it("streams multi-page hot rows and multi-batch predecessor compaction with exact descending order and verified pruning", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    // 1. Seed 2,300 samples (> 2,000 hot page size & > 2,000 predecessor batch size) in 2025-01.
    const coldSamples = Array.from({ length: 2_300 }, (_, i) => {
      const ts = new Date(
        Date.UTC(2025, 0, 1, 0, 0, 0) + i * 2 * 60_000,
      ).toISOString();
      return {
        uuid: randomUUID(),
        start: ts,
        end: ts,
        source: "Watch",
        unit: "count",
        value: 10 + (i % 5),
        detail: "{}",
        parts: 0,
      };
    });
    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: coldSamples,
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    const gen1 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen1?.segment.sampleCount).toBe(2_300);
    expect(gen1?.prunedReadings).toBe(2_300);

    // 2. Upload 2,150 new interleaved hot samples + 10 same-month hot updates shadowing cold samples,
    //    and delete 5 cold samples.
    const hotOverrideSamples = coldSamples.slice(0, 10).map((s) => ({
      ...s,
      value: 999,
    }));
    const newHotSamples = Array.from({ length: 2_150 }, (_, i) => {
      const ts = new Date(
        Date.UTC(2025, 0, 1, 0, 1, 0) + i * 2 * 60_000,
      ).toISOString();
      return {
        uuid: randomUUID(),
        start: ts,
        end: ts,
        source: "Watch",
        unit: "count",
        value: 20 + (i % 7),
        detail: "{}",
        parts: 0,
      };
    });
    const deletedColdUuids = coldSamples.slice(10, 15).map((s) => s.uuid);

    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: deletedColdUuids,
        samples: [...hotOverrideSamples, ...newHotSamples],
      },
      mem.bucket,
    );

    // 3. Compact gen2 via 2-way streaming merge: 2,300 - 5 deleted + 2,150 new = 4,445 samples!
    const gen2 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen2?.segment.generation).toBe(2);
    expect(gen2?.segment.sampleCount).toBe(4_445);
    expect(gen2?.prunedReadings).toBe(2_160); // 10 overrides + 2,150 new hot rows

    // Verify strict descending order, shadowed values updated to 999, and deleted UUIDs absent.
    const decoded = await decodeHealthArchiveSegment(
      (await mem.bucket.get(gen2!.segment.objectKey))!
        .body as unknown as ReadableStream<Uint8Array>,
    );
    expect(decoded).toHaveLength(4_445);
    for (let i = 1; i < decoded.length; i++) {
      const prev = decoded[i - 1]!;
      const curr = decoded[i]!;
      const ordered =
        prev.start > curr.start ||
        (prev.start === curr.start && prev.uuid > curr.uuid);
      expect(ordered).toBe(true);
    }
    const byUuid = new Map(decoded.map((r) => [r.uuid, r]));
    for (const s of hotOverrideSamples) {
      expect(byUuid.get(s.uuid)?.value).toBe(999);
    }
    for (const uuid of deletedColdUuids) {
      expect(byUuid.has(uuid)).toBe(false);
    }
  });

  it("refuses to archive or prune a live reading with missing HealthOrigin, rejects unsorted predecessors, enforces bucket/object presence in recomputeCoverageBounds, and avoids starvation past 24 damaged streams", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    // 1. Missing HealthOrigin on a live reading must throw and leave the row unpruned.
    const validUuid = randomUUID();
    const missingOriginUuid = randomUUID();
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: validUuid,
            start: "2025-02-10T15:00:00.000Z",
            end: "2025-02-10T15:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 50,
            detail: "{}",
            parts: 0,
          },
          {
            uuid: missingOriginUuid,
            start: "2025-02-11T15:00:00.000Z",
            end: "2025-02-11T15:10:00.000Z",
            source: "Watch",
            unit: "count",
            value: 60,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );
    await client
      .update(healthReading)
      .set({ originId: null })
      .where(
        and(
          eq(healthReading.streamId, stepStream!.id),
          eq(healthReading.uuid, missingOriginUuid),
        ),
      );
    await expect(
      archiveHealthStreamMonth(ctx.db, mem.bucket, {
        streamId: stepStream!.id,
        monthKey: "2025-02",
        pruneAfterArchive: true,
      }),
    ).rejects.toThrow(/missing its HealthOrigin/i);
    const remainingRows = await client
      .select({ uuid: healthReading.uuid })
      .from(healthReading)
      .where(eq(healthReading.streamId, stepStream!.id));
    expect(remainingRows).toHaveLength(2);

    // Restore originId, archive cleanly, then verify missing bucket/object in
    // recomputeCoverageBounds when masking is required.
    const [originRow] = await client
      .select({ id: healthOrigin.id })
      .from(healthOrigin)
      .where(eq(healthOrigin.streamId, stepStream!.id))
      .limit(1);
    await client
      .update(healthReading)
      .set({ originId: originRow!.id })
      .where(
        and(
          eq(healthReading.streamId, stepStream!.id),
          eq(healthReading.uuid, missingOriginUuid),
        ),
      );
    const archivedFeb = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-02",
      pruneAfterArchive: true,
    });
    expect(archivedFeb?.segment.sampleCount).toBe(2);

    // Add a tombstone so masking is required, then verify recomputeCoverageBounds
    // throws when bucket is unavailable or R2 object is missing.
    await client.insert(healthReadingTombstone).values({
      streamId: stepStream!.id,
      uuid: validUuid,
      activeMonthKey: null,
      reconciledAt: new Date(),
    });
    await client
      .update(healthCoverage)
      .set({ earliest: null, latest: null })
      .where(
        and(
          eq(healthCoverage.memberId, owner.id),
          eq(healthCoverage.type, STEPS),
        ),
      );
    await expect(healthStatus(phone, undefined, undefined)).rejects.toThrow(
      /ARCHIVE_BUCKET is required to recompute masked health coverage bounds/i,
    );

    const savedBytes = mem.store.get(archivedFeb!.segment.objectKey)!;
    mem.store.delete(archivedFeb!.segment.objectKey);
    await expect(healthStatus(phone, undefined, mem.bucket)).rejects.toThrow(
      /is missing/i,
    );
    mem.store.set(archivedFeb!.segment.objectKey, savedBytes);

    // 2. Unsorted predecessor must throw rather than materialize an unbounded sort.
    const unsortedPayload = [
      {
        uuid: validUuid,
        start: "2025-02-10T15:00:00.000Z",
        end: "2025-02-10T15:10:00.000Z",
        value: 50,
        source: "Watch",
        unit: "count",
        envelope: "{}",
        parts: 0,
        flags: 0,
        label: null,
        extra: null,
      },
      {
        uuid: missingOriginUuid,
        start: "2025-02-11T15:00:00.000Z",
        end: "2025-02-11T15:10:00.000Z",
        value: 60,
        source: "Watch",
        unit: "count",
        envelope: "{}",
        parts: 0,
        flags: 0,
        label: null,
        extra: null,
      },
    ];
    const ndjson = `${unsortedPayload.map((r) => JSON.stringify(r)).join("\n")}\n`;
    const comp = new CompressionStream("gzip");
    const w = comp.writable.getWriter();
    await w.write(new TextEncoder().encode(ndjson));
    await w.close();
    const unsortedGzip = new Uint8Array(
      await new Response(comp.readable).arrayBuffer(),
    );
    const unsortedHash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", unsortedGzip)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    await mem.bucket.put(archivedFeb!.segment.objectKey, unsortedGzip);
    await client
      .update(healthArchiveSegment)
      .set({ byteSize: unsortedGzip.byteLength, sha256: unsortedHash })
      .where(eq(healthArchiveSegment.id, archivedFeb!.segment.id));

    await expect(
      archiveHealthStreamMonth(ctx.db, mem.bucket, {
        streamId: stepStream!.id,
        monthKey: "2025-02",
        pruneAfterArchive: true,
      }),
    ).rejects.toThrow(/not in descending/i);

    // 3. 25 damaged streams before a healthy 26th stream must NOT starve the healthy stream.
    const damagedCount = 25;
    const damagedTypes = Array.from(
      { length: damagedCount },
      (_, idx) => `HKQuantityTypeIdentifierDamagedTest${idx}`,
    );
    const healthyType = "HKQuantityTypeIdentifierDistanceWalkingRunning";
    const {
      phone: queuePhone,
      owner: queueOwner,
      generation: queueGen,
    } = await setupMember([healthyType]);
    const queueMem = createMemoryR2Bucket();

    const baseTime = new Date("2025-01-01T00:00:00.000Z");
    for (let idx = 0; idx < damagedTypes.length; idx++) {
      const [insertedStream] = await client
        .insert(healthStream)
        .values({
          memberId: queueOwner.id,
          type: damagedTypes[idx]!,
          daysRolledUp: true,
          rollupVersion: 2,
        })
        .returning({ id: healthStream.id });
      const segId = randomUUID();
      await client.insert(healthArchiveSegment).values({
        id: segId,
        streamId: insertedStream!.id,
        monthKey: "2025-01",
        generation: 1,
        objectKey: `health/${queueOwner.id}/${insertedStream!.id}/2025-01/missing.ndjson.gz`,
        byteSize: 100,
        sampleCount: 1,
        minStart: new Date("2025-01-10T15:00:00.000Z"),
        maxStart: new Date("2025-01-10T15:00:00.000Z"),
        minEnd: new Date("2025-01-10T15:00:00.000Z"),
        maxEnd: new Date("2025-01-10T15:00:00.000Z"),
        sha256: "0".repeat(64),
        uuidBloom: null,
      });
      await client.insert(healthReadingTombstone).values({
        streamId: insertedStream!.id,
        uuid: randomUUID(),
        activeMonthKey: null,
        reconciledAt: null,
        updatedAt: new Date(baseTime.getTime() + idx * 1_000),
      });
    }

    const healthySampleUuid = randomUUID();
    await uploadHealth(
      queuePhone,
      {
        generation: queueGen,
        type: healthyType,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: healthySampleUuid,
            start: "2025-01-15T15:00:00.000Z",
            end: "2025-01-15T15:10:00.000Z",
            source: "Watch",
            unit: "m",
            value: 500,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      queueMem.bucket,
    );
    await archivePendingHealthReadings(ctx.db, queueMem.bucket, {
      maxMonths: 5,
      pruneAfterArchive: true,
    });
    // Trigger deferred delete (missing bucket) on healthy 26th stream.
    await uploadHealth(
      queuePhone,
      {
        generation: queueGen,
        type: healthyType,
        complete: true,
        deleted: [healthySampleUuid],
        samples: [],
      },
      undefined,
    );

    const reconcileRes = await reconcilePendingHealthTombstones(
      ctx.db,
      queueMem.bucket,
      { maxStreams: 1 },
    );
    expect(reconcileRes.failedStreams).toBe(damagedCount);
    expect(reconcileRes.reconciledStreams).toBe(1);
    const healthyStatus = await healthStatus(
      queuePhone,
      undefined,
      queueMem.bucket,
    );
    expect(
      healthyStatus.coverage.find((c) => c.type === healthyType)?.count,
    ).toBe(0);
  });

  it("preserves microsecond timestamps across archive, compaction, and restore when sub-ms order opposes UUID order", async () => {
    const STEPS = "HKQuantityTypeIdentifierStepCount";
    const { phone, owner, generation } = await setupMember([STEPS]);
    const mem = createMemoryR2Bucket();
    const client = getDb(ctx.db);

    const smallerUuidLaterMicros = "00000000-0000-4000-8000-000000000001";
    const largerUuidEarlierMicros = "00000000-0000-4000-8000-000000000002";
    const lateArrivalUuid = "00000000-0000-4000-8000-000000000003";

    await uploadHealth(phone, {
      generation,
      type: STEPS,
      complete: true,
      deleted: [],
      samples: [
        {
          uuid: smallerUuidLaterMicros,
          start: "2025-01-15T12:00:00.123Z",
          end: "2025-01-15T12:01:00.123Z",
          source: "Watch",
          unit: "count",
          value: 10,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: largerUuidEarlierMicros,
          start: "2025-01-15T12:00:00.123Z",
          end: "2025-01-15T12:01:00.123Z",
          source: "Watch",
          unit: "count",
          value: 20,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const [stepStream] = await client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        and(eq(healthStream.memberId, owner.id), eq(healthStream.type, STEPS)),
      );

    // Stamp distinct microsecond offsets in Postgres inside the same millisecond
    // with microsecond order opposite to UUID order.
    await client.execute(sql`
      UPDATE "HealthReading"
      SET start = '2025-01-15 12:00:00.123789'::timestamp,
          "end" = '2025-01-15 12:01:00.123789'::timestamp
      WHERE "streamId" = ${stepStream!.id} AND uuid = ${smallerUuidLaterMicros}::uuid
    `);
    await client.execute(sql`
      UPDATE "HealthReading"
      SET start = '2025-01-15 12:00:00.123456'::timestamp,
          "end" = '2025-01-15 12:01:00.123456'::timestamp
      WHERE "streamId" = ${stepStream!.id} AND uuid = ${largerUuidEarlierMicros}::uuid
    `);

    // 1) Archive & prune hot rows: must stay sorted descending without truncating micros.
    const gen1 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen1).not.toBeNull();

    // 2) Add a late-arriving sample in the same month and compact gen1 -> gen2.
    await uploadHealth(
      phone,
      {
        generation,
        type: STEPS,
        complete: true,
        deleted: [],
        samples: [
          {
            uuid: lateArrivalUuid,
            start: "2025-01-16T12:00:00.000Z",
            end: "2025-01-16T12:01:00.000Z",
            source: "Watch",
            unit: "count",
            value: 30,
            detail: "{}",
            parts: 0,
          },
        ],
      },
      mem.bucket,
    );
    const gen2 = await archiveHealthStreamMonth(ctx.db, mem.bucket, {
      streamId: stepStream!.id,
      monthKey: "2025-01",
      pruneAfterArchive: true,
    });
    expect(gen2).not.toBeNull();

    // 3) Restore gen2 back into hot Postgres and verify full 6-digit microseconds survive.
    await verifyAndRestoreHealthSegment(ctx.db, mem.bucket, gen2!.segment.id);
    const restored = await client.execute<{
      uuid: string;
      startIso: string;
      endIso: string;
    }>(sql`
      SELECT uuid::text AS uuid,
        to_char(start, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startIso",
        to_char("end", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "endIso"
      FROM "HealthReading"
      WHERE "streamId" = ${stepStream!.id}
        AND uuid IN (${smallerUuidLaterMicros}::uuid, ${largerUuidEarlierMicros}::uuid)
      ORDER BY start DESC, uuid DESC
    `);
    expect(restored.rows).toEqual([
      {
        uuid: smallerUuidLaterMicros,
        startIso: "2025-01-15T12:00:00.123789Z",
        endIso: "2025-01-15T12:01:00.123789Z",
      },
      {
        uuid: largerUuidEarlierMicros,
        startIso: "2025-01-15T12:00:00.123456Z",
        endIso: "2025-01-15T12:01:00.123456Z",
      },
    ]);
  });
});
