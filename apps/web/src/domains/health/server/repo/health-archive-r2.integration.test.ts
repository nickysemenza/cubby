import { randomUUID } from "node:crypto";

import type { R2Bucket } from "@cloudflare/workers-types";
import { userId } from "@cubby/schemas/identifiers";
import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, asc, eq } from "drizzle-orm";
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
  healthArchiveSegment,
  healthCoverage,
  healthDay,
  healthOrigin,
  healthReading,
  healthReadingLocator,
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
  uploadHealth,
} from "./archive";
import {
  HEALTH_HOT_RETENTION_DAYS,
  archiveHealthStreamMonth,
  archivePendingHealthReadings,
  createMemoryR2Bucket,
  drainPendingHealthArchiveDeletions,
  syncHealthTombstones,
  utcMonthKey,
  verifyAndRestoreHealthSegment,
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
    expect(await client.select().from(healthReadingLocator)).toEqual([]);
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
          arrayBuffer: async () => corrupted.buffer,
        };
      },
    } as typeof mem.bucket;

    await expect(
      archiveHealthStreamMonth(ctx.db, corruptingBucket, {
        streamId: massStream!.id,
        monthKey: "2026-03",
      }),
    ).rejects.toThrow("failed verification");
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
    expect(await client.select().from(healthReadingTombstone)).toEqual([]);
    expect(await client.select().from(healthReadingLocator)).toEqual([]);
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
      await txClient.delete(healthReadingLocator);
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
    let status = await healthStatus(phone);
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
    status = await healthStatus(phone);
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
    status = await healthStatus(phone);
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
    const statusFull = await healthStatus(phone);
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
    await uploadHealth(phone, {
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
    });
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
});
