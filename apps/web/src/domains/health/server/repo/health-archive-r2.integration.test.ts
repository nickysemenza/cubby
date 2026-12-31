import { randomUUID } from "node:crypto";

import { userId } from "@cubby/schemas/identifiers";
import { PLOT_METRIC_BY_ID } from "@cubby/schemas/plot";
import { and, eq } from "drizzle-orm";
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
import { getDb } from "~/server/db/helpers/core";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  healthArchiveSegment,
  healthCoverage,
  healthDay,
  healthReading,
  healthReadingLocator,
  healthReadingPart,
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
  archiveHealthStreamMonth,
  archivePendingHealthReadings,
  createMemoryR2Bucket,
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

    // Delete jan2 from HealthReading + HealthReadingLocator after archiving,
    // and wipe hot HealthReading/HealthReadingPart rows to prove lossless restore.
    await uploadHealth(phone, {
      generation,
      type: MASS,
      complete: true,
      samples: [],
      deleted: [jan2],
    });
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
      restoredSamples: 1, // jan1 restored; jan2 tombstoned in HealthReadingLocator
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
    await uploadHealth(phone, {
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
    });

    // Stale device resends deleted m2: tombstone in HealthReadingLocator blocks it!
    await uploadHealth(phone, {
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
    });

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

    // Consent erasure deletes all Postgres health rows AND every R2 object!
    expect(mem.keys().length).toBeGreaterThanOrEqual(5);
    await disconnectHealth(phone, true, mem.bucket);
    expect(mem.keys()).toEqual([]);
    expect(await client.select().from(healthArchiveSegment)).toEqual([]);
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
});
