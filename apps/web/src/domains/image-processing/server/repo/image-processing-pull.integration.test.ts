import {
  type ImageJobId,
  parseEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { IMAGE_PROCESSING_PROTOCOL_VERSION } from "@cubby/schemas/image-processing";
import { eq, inArray, sql } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDevice } from "~/domains/device/server/repo/device";
import { createDeviceInstall } from "~/domains/device/server/repo/device-install";
import {
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import * as companionDispatch from "~/domains/image-processing/server/service/dispatch";
import {
  claimCompanionImageCommands,
  pullCompanionImageProcessing,
} from "~/domains/image-processing/server/service/image-processing.service";
import {
  imageExecutionReceipts,
  readImageExecutions,
  updateImageExecution,
} from "~/domains/image-processing/server/testing/image-execution.fixtures";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb } from "~/server/db/helpers/core";
import {
  image,
  imageDerivative,
  imageProcessingEvent,
  imageProcessingJob,
  imageProcessingOrphan,
  imageProcessingSubmissionJob,
} from "~/server/db/schema";

import {
  claimImageProcessingJob,
  completeImageProcessingJob,
  createImageProcessingJob,
  createImageProcessingJobs,
  loadImageRepresentations,
  releaseAssignedImageProcessingJob,
  renewAssignedImageProcessingLease,
  replaceOutdatedSubjectLifts,
  retryImageProcessingNow,
} from "./image-processing";
import {
  assignImageProcessingExecutor,
  beginImageRetrySubmission,
  createImageProcessingSubmission,
  findImageProcessingDeviceAssignment,
} from "./image-processing-history";

// Devices claim parked device work directly, honoring its backoff, and never
// steal cloud jobs. A 60 s lease is renewed by heartbeat; release is never an
// attempt and the retry prefers another device; a result after expiry is
// adopted while no newer attempt claimed the work.
describe("background companion leases", () => {
  const ctx = withTestDb();
  const userId = "synthetic-background-user";
  const deviceId = parseEntityId("device", crypto.randomUUID());
  async function job(
    processorRevision: number,
    contentType = "image/jpeg",
    runId: RunId | null = null,
  ) {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "panel.jpg",
      contentType,
      size: 512,
    });
    const hash = "b".repeat(64);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, row.id));
    const created = await createImageProcessingJob(ctx.db, {
      imageId: parseEntityId("image", row.id),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision,
      runId,
    });
    if (!created) throw new Error("Expected job");
    return created;
  }
  const claim = (fromDevice = deviceId) =>
    claimImageProcessingJob(ctx.db, {
      kinds: ["describe_image"],
      leaseMs: 60_000,
      processorRevisions: [IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION],
      deviceId: fromDevice,
    });
  const assign = (
    lease: { id: ImageJobId; attemptId: string },
    toDevice = deviceId,
  ) =>
    assignImageProcessingExecutor(ctx.db, {
      jobId: lease.id,
      attemptId: lease.attemptId,
      userId,
      executor: {
        kind: "device",
        deviceId: toDevice,
        name: "Test phone",
        platform: "ios",
        appVersion: "1",
        osVersion: "26",
      },
    });
  const expire = (jobId: ImageJobId) =>
    updateImageExecution(ctx.db, jobId, {
      leaseUntil: new Date(Date.now() - 1_000),
    });
  const failure = (lease: { id: ImageJobId; attemptId: string }) => ({
    result: {
      jobId: lease.id,
      attemptId: lease.attemptId,
      completedAt: new Date().toISOString(),
      outcome: {
        kind: "describe_image" as const,
        status: "failed" as const,
        reason: "Synthetic late device failure",
        retryable: true,
      },
    },
  });

  const hello = (
    installationId = parseEntityId("device", crypto.randomUUID()),
  ) =>
    ({
      protocolVersion: IMAGE_PROCESSING_PROTOCOL_VERSION,
      type: "hello",
      deviceId: installationId,
      platform: "ios",
      appVersion: "1",
      participation: { automaticWork: true },
      capabilities: {
        foreground: true,
        visionSubjectLift: { available: false },
        actualImageDescription: { available: true, revision: 1 },
      },
    }) as const;
  const batchPull = (maxCommands?: number) =>
    pullCompanionImageProcessing(
      ctx.db,
      { hello: hello(), leaseSeconds: 60, maxCommands },
      userId,
    );

  it("fills a batch with an active Run's work first and keeps the legacy first command", async () => {
    const owner = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
    });
    await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const owned: string[] = [];
    for (let index = 0; index < 8; index++)
      owned.push(
        await job(
          IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
          "image/jpeg",
          owner,
        ),
      );
    const pulled = await batchPull(8);
    expect(pulled.commands).toHaveLength(8);
    expect(pulled.command).toEqual(pulled.commands[0]);
    const order = pulled.commands.map((command) => command.jobId);
    expect(order).toEqual(owned);
    expect(new Set(order).size).toBe(8);
    const attempts = await getDb(ctx.db).select().from(imageExecutionReceipts);
    expect(attempts).toHaveLength(8);
    expect(attempts.every((attempt) => attempt.state === "running")).toBe(true);
  });

  it("finalizes leases expired while preparing later items without handing a job off twice", async () => {
    const owner = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
    });
    const jobs = [
      await job(
        IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
        "image/jpeg",
        owner,
      ),
      await job(
        IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
        "image/jpeg",
        owner,
      ),
    ];
    const prepare = companionDispatch.prepareCompanionImageCommand;
    const leaseMs = 500;
    let prepared = 0;
    let firstDeadline = 0;
    let afterPrepareDbNow = 0;
    const spy = vi
      .spyOn(companionDispatch, "prepareCompanionImageCommand")
      .mockImplementation(async (claimed) => {
        const command = await prepare(claimed);
        prepared += 1;
        if (prepared === 1) {
          firstDeadline = Date.parse(command.deadline);
          // Advance most of the first lease before claiming item 2, leaving
          // room for item 1's executor assignment while ensuring item 1 expires
          // during item 2's preparation.
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (prepared === 2) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const [clockRow] = (
            await getDb(ctx.db).execute<{ now: Date | string }>(
              sql`SELECT clock_timestamp() AS now`,
            )
          ).rows;
          const now = clockRow?.now;
          afterPrepareDbNow =
            now instanceof Date ? now.getTime() : Date.parse(String(now));
        }
        return command;
      });
    try {
      // There is a free slot after both jobs prepare, and the first lease is now expired.
      const pulled = await claimCompanionImageCommands(ctx.db, {
        device: hello(),
        userId,
        leaseMs,
        maxCommands: 3,
      });
      expect(pulled.commands.map((command) => command.jobId).sort()).toEqual(
        [...jobs].sort(),
      );
      expect(firstDeadline).toBeLessThan(afterPrepareDbNow);
      expect(
        pulled.commands.every(
          (command) => Date.parse(command.deadline) > afterPrepareDbNow,
        ),
      ).toBe(true);
      const executions = await getDb(ctx.db).select().from(imageProcessingJob);
      for (const command of pulled.commands) {
        expect(
          executions
            .find((execution) => execution.attemptId === command.attemptId)
            ?.leaseUntil?.toISOString(),
        ).toBe(command.deadline);
      }
      const attempts = await getDb(ctx.db)
        .select()
        .from(imageExecutionReceipts);
      expect(attempts).toHaveLength(2);
      expect(new Set(attempts.map((attempt) => attempt.jobId)).size).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("concurrent batches never hand the same attempt or job to two devices", async () => {
    for (let index = 0; index < 12; index++)
      await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const batches = await Promise.all([batchPull(8), batchPull(8)]);
    const commands = batches.flatMap((batch) => batch.commands);
    expect(
      batches.map((batch) => batch.commands.length).sort((a, b) => a - b),
    ).toEqual([4, 8]);
    expect(new Set(commands.map((command) => command.jobId)).size).toBe(12);
    expect(new Set(commands.map((command) => command.attemptId)).size).toBe(12);
    const leased = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(
        inArray(
          imageProcessingJob.id,
          commands.map((command) => command.jobId),
        ),
      );
    expect(leased).toHaveLength(12);
    expect(leased.every((row) => row.attemptId && row.leaseUntil)).toBe(true);
  });

  const pullLiftCommands = async (
    revision: number,
    maxCommands = 1,
    maxSubjectLifts?: number,
  ) => {
    const device = hello();
    const pulled = await pullCompanionImageProcessing(
      ctx.db,
      {
        hello: {
          ...device,
          capabilities: {
            ...device.capabilities,
            visionSubjectLift: { available: true, revision },
          },
        },
        leaseSeconds: 60,
        maxCommands,
        maxSubjectLifts,
      },
      userId,
    );
    return pulled.commands;
  };
  const pullLifts = async (revision: number, maxCommands = 1) =>
    (await pullLiftCommands(revision, maxCommands)).map(
      (command) => command.jobId,
    );
  async function lift(
    processorRevision: number = IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
  ) {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "item.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    const sourceContentHash = "c".repeat(64);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: sourceContentHash })
      .where(eq(image.id, row.id));
    const identity = {
      imageId: parseEntityId("image", row.id),
      kind: "subject_lift" as const,
      sourceContentHash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    };
    const jobId = await createImageProcessingJob(ctx.db, identity);
    if (!jobId) throw new Error("Expected job");
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ processorRevision })
      .where(eq(imageProcessingJob.id, jobId));
    return { ...identity, jobId, shortcode: row.shortcode };
  }

  it("gives subject lifts only to clients running the current algorithm", async () => {
    const { jobId } = await lift();
    expect(await pullLifts(1)).toEqual([]);
    expect(await pullLifts(2)).toEqual([jobId]);
  });

  // A phone lifts one photo at a time. Lifts it held in a queue would keep other
  // devices from them while their upload grants ran out.
  it("hands off no more lifts than the client can run, and fills up on other work", async () => {
    const lifts: string[] = [];
    for (let index = 0; index < 12; index++) lifts.push((await lift()).jobId);
    const descriptions = [
      await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION),
      await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION),
    ];
    const pull = async (maxSubjectLifts: number) =>
      (await pullLiftCommands(2, 3, maxSubjectLifts)).map(
        (command) => command.jobId,
      );
    expect(await pull(1)).toEqual([lifts[0], ...descriptions]);
    expect(await pull(0)).toEqual([]);
    expect(await pull(1)).toEqual([lifts[1]]);
  });

  // Heartbeats extend the lease but not the URLs a command already carries.
  it("signs transfers that outlast the lease a heartbeat keeps renewing", async () => {
    await lift();
    const [command] = await pullLiftCommands(2);
    if (command?.kind !== "subject_lift") throw new Error("Expected a lift");
    for (const url of [command.source.url, command.output.uploadUrl]) {
      const expires = Number(new URL(url).searchParams.get("exp")) * 1000;
      expect(expires - Date.now()).toBeGreaterThan(280_000);
      expect(expires - Date.now()).toBeLessThanOrEqual(300_000);
    }
  });

  // No client runs an earlier lift revision, so work left open at a revision
  // change must become a new job or it waits forever.
  describe("subject lifts queued for an earlier revision", () => {
    const EARLIER = IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION - 1;
    const readJob = async (id: ImageJobId) => {
      const [row] = await getDb(ctx.db)
        .select()
        .from(imageProcessingJob)
        .where(eq(imageProcessingJob.id, id));
      if (!row) throw new Error("Expected job");
      return row;
    };
    const setJob = (
      id: ImageJobId,
      set: Partial<typeof imageProcessingJob.$inferInsert>,
    ) =>
      getDb(ctx.db)
        .update(imageProcessingJob)
        .set(set)
        .where(eq(imageProcessingJob.id, id));
    const cutout = async (shortcode: string) =>
      (await loadImageRepresentations(ctx.db, [shortcode])).get(shortcode)
        ?.transparent;
    const claimEarlier = async () => {
      const claimed = await claimImageProcessingJob(ctx.db, {
        kinds: ["subject_lift"],
        leaseMs: 60_000,
        processorRevisions: [EARLIER],
        deviceId,
      });
      if (!claimed) throw new Error("Expected claim");
      expect(await assign(claimed)).toBe(true);
      return claimed;
    };

    it.each(["pending", "leased", "expired"] as const)(
      "replaces %s work with a current job on the next capable pull",
      async (state) => {
        const old = await lift(EARLIER);
        await getDb(ctx.db)
          .insert(imageDerivative)
          .values({
            imageId: old.imageId,
            purpose: "transparent",
            status: "ready",
            key: "synthetic/finished-cutout.png",
            sourceContentHash: old.sourceContentHash,
            processorRevision: EARLIER - 1,
            sha256: "e".repeat(64),
            width: 10,
            height: 10,
            contentType: "image/png",
          });
        if (state !== "pending") await claimEarlier();
        if (state === "expired") await expire(old.jobId);

        expect(await pullLifts(1)).toEqual([]);
        expect((await readJob(old.jobId)).supersededAt).toBeNull();

        const [replacement, ...rest] = await pullLifts(2, 4);
        expect(rest).toEqual([]);
        if (!replacement) throw new Error("Expected a replacement");
        expect(replacement).not.toBe(old.jobId);
        expect(await readJob(replacement)).toMatchObject({
          imageId: old.imageId,
          processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
          state: "pending",
          failures: 0,
          supersededAt: null,
        });
        const retired = await readJob(old.jobId);
        expect(retired).toMatchObject({ state: "skipped", leaseUntil: null });
        expect(retired.supersededAt).not.toBeNull();
        expect(await cutout(old.shortcode)).toContain("finished-cutout.png");
        expect(await pullLifts(2, 4)).toEqual([]);
      },
    );

    it.each(["leased", "expired"] as const)(
      "closes the %s attempt and refuses its late result",
      async (state) => {
        const old = await lift(EARLIER);
        const attempt = await claimEarlier();
        if (state === "expired") await expire(old.jobId);
        expect(await pullLifts(2)).toHaveLength(1);

        const late = await completeImageProcessingJob(ctx.db, {
          result: {
            jobId: old.jobId,
            attemptId: attempt.attemptId,
            completedAt: new Date().toISOString(),
            outcome: {
              kind: "subject_lift",
              status: "failed",
              reason: "Synthetic late failure",
              retryable: true,
            },
          },
        });
        expect(late.adopted).toBe(false);
        expect((await readJob(old.jobId)).state).toBe("skipped");
        const receipts = await getDb(ctx.db)
          .select({ state: imageExecutionReceipts.state })
          .from(imageExecutionReceipts)
          .where(eq(imageExecutionReceipts.jobId, old.jobId));
        expect(receipts).toEqual([{ state: "released" }]);
        const orphans = await getDb(ctx.db)
          .select({ key: imageProcessingOrphan.key })
          .from(imageProcessingOrphan);
        expect(orphans).toContainEqual({ key: attempt.derivativeKey });
      },
    );

    it("keeps a replacement in the submissions that asked for the lift", async () => {
      const old = await lift(EARLIER);
      await setJob(old.jobId, { attempts: 2 });
      const [first, retry] = [
        await createImageProcessingSubmission(ctx.db),
        await createImageProcessingSubmission(ctx.db),
      ];
      const history = [
        { submissionId: first.id, disposition: "new", baselineAttempts: 0 },
        { submissionId: retry.id, disposition: "retry", baselineAttempts: 2 },
      ];
      await getDb(ctx.db)
        .insert(imageProcessingSubmissionJob)
        .values(history.map((row) => ({ ...row, jobId: old.jobId })));
      const [replacement] = await pullLifts(2);
      if (!replacement) throw new Error("Expected a replacement");
      const memberships = async (jobId: ImageJobId) =>
        await getDb(ctx.db)
          .select({
            submissionId: imageProcessingSubmissionJob.submissionId,
            disposition: imageProcessingSubmissionJob.disposition,
            baselineAttempts: imageProcessingSubmissionJob.baselineAttempts,
          })
          .from(imageProcessingSubmissionJob)
          .where(eq(imageProcessingSubmissionJob.jobId, jobId))
          .orderBy(imageProcessingSubmissionJob.disposition);
      expect(await memberships(old.jobId)).toEqual(history);
      expect(await memberships(replacement)).toEqual(
        history.map((row) => ({ ...row, baselineAttempts: 0 })),
      );
      // Replaying the retry still reports the one job it retried.
      expect((await beginImageRetrySubmission(ctx.db, retry.id)).retried).toBe(
        1,
      );
    });

    it("retries failed work as a current job in the same submission", async () => {
      const old = await lift(EARLIER);
      await setJob(old.jobId, {
        state: "failed",
        attempts: 4,
        failures: 4,
        lastError: "Synthetic failure",
        completedAt: new Date(),
      });
      const submission = await createImageProcessingSubmission(ctx.db);
      const [replacement, ...rest] = (await retryImageProcessingNow(ctx.db, {
        imageId: old.imageId,
        submissionId: submission.id,
      })) as ImageJobId[];
      expect(rest).toEqual([]);
      if (!replacement) throw new Error("Expected a replacement");
      expect(replacement).not.toBe(old.jobId);
      const retired = await readJob(old.jobId);
      expect(retired).toMatchObject({
        state: "failed",
        lastError: "Synthetic failure",
      });
      expect(retired.supersededAt).not.toBeNull();
      expect(
        await getDb(ctx.db)
          .select({
            jobId: imageProcessingSubmissionJob.jobId,
            disposition: imageProcessingSubmissionJob.disposition,
            baselineAttempts: imageProcessingSubmissionJob.baselineAttempts,
          })
          .from(imageProcessingSubmissionJob)
          .where(eq(imageProcessingSubmissionJob.submissionId, submission.id)),
      ).toEqual([
        { jobId: replacement, disposition: "retry", baselineAttempts: 0 },
      ]);
      expect((await readJob(replacement)).submissionId).toBe(submission.id);
      expect(await pullLifts(2, 4)).toEqual([replacement]);
    });

    it.each(["pending", "cancelled"] as const)(
      "schedules %s work as one claimable current job",
      async (state) => {
        const olds = [await lift(EARLIER), await lift(EARLIER)] as const;
        if (state === "cancelled")
          for (const old of olds)
            await setJob(old.jobId, {
              state: "skipped",
              lastError: "requester_cancelled",
              completedAt: new Date(),
            });
        const single = await createImageProcessingJob(ctx.db, olds[0]);
        const [batched] = await createImageProcessingJobs(ctx.db, [olds[1]]);
        expect(single).not.toBe(olds[0].jobId);
        expect(batched).not.toBe(olds[1].jobId);
        expect(await createImageProcessingJob(ctx.db, olds[0])).toBe(single);
        expect(await createImageProcessingJobs(ctx.db, [olds[1]])).toEqual([
          batched,
        ]);
        expect(new Set(await pullLifts(2, 4))).toEqual(
          new Set([single, batched]),
        );
      },
    );

    it("leaves finished work alone", async () => {
      for (const state of ["ready", "skipped", "failed"] as const) {
        const old = await lift(EARLIER);
        await setJob(old.jobId, { state, completedAt: new Date() });
        expect(await createImageProcessingJob(ctx.db, old)).toBe(old.jobId);
        expect(await createImageProcessingJobs(ctx.db, [old])).toEqual([
          old.jobId,
        ]);
        expect(await pullLifts(2, 4)).toEqual([]);
        expect(await readJob(old.jobId)).toMatchObject({
          state,
          supersededAt: null,
        });
      }
    });

    it("replaces a bounded batch, oldest first", async () => {
      const first = await lift(EARLIER);
      const second = await lift(EARLIER);
      await setJob(first.jobId, { createdAt: new Date(Date.now() - 60_000) });
      const replaced = await replaceOutdatedSubjectLifts(ctx.db, { limit: 1 });
      expect([...replaced.keys()]).toEqual([first.jobId]);
      expect((await readJob(second.jobId)).supersededAt).toBeNull();
    });
  });

  it("defaults an old client's pull to one command", async () => {
    await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const pulled = await batchPull();
    expect(pulled.commands).toHaveLength(1);
    expect(pulled.command).toEqual(pulled.commands[0]);
  });

  it("returns prepared commands and settles an unsupported device format", async () => {
    const ready = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const unsupported = await job(
      IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
      "image/gif",
    );
    const pulled = await batchPull(2);
    expect(pulled.commands.map((command) => command.jobId)).toEqual([ready]);
    expect(pulled.command).toEqual(pulled.commands[0]);
    const [settled] = await readImageExecutions(ctx.db, unsupported);
    expect(settled).toMatchObject({ state: "completed", leaseToken: null });
    const [skipped] = await getDb(ctx.db)
      .select({ state: imageProcessingJob.state })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, unsupported));
    expect(skipped?.state).toBe("skipped");
    const attempts = await getDb(ctx.db).select().from(imageExecutionReceipts);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.jobId).toBe(ready);
  });

  it("releases a refused batch hand-off without an attempt", async () => {
    const waiting = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const device = hello();
    const parent = await createDevice(
      ctx.db,
      {
        name: "Synthetic stopped phone",
        platform: "ios",
      },
      TEST_ACTOR,
    );
    await createDeviceInstall(
      ctx.db,
      {
        deviceId: parent.output.id,
        installationId: device.deviceId,
        appVersion: "1",
        osVersion: "26",
        automaticWork: false,
        remotePaused: false,
      },
      TEST_ACTOR,
    );
    // A refused hand-off proves nothing about the queue, so it never drains.
    expect(
      await claimCompanionImageCommands(ctx.db, {
        device,
        userId,
        leaseMs: 60_000,
        maxCommands: 8,
      }),
    ).toEqual({ commands: [], drained: false });
    const [execution] = await readImageExecutions(ctx.db, waiting);
    expect(execution?.leaseToken).toBeNull();
    expect(execution?.state).toBe("queued");
    expect(
      await getDb(ctx.db).select().from(imageExecutionReceipts),
    ).toHaveLength(0);
  });

  it("claims parked device work at once but preserves retry backoff", async () => {
    const parked = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const backingOff = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    await updateImageExecution(ctx.db, backingOff, {
      failures: 1,
      runAt: sql`now() + interval '1 hour'`,
    });
    const [execution] = await readImageExecutions(ctx.db, parked);
    expect(execution?.kind).toBe("device");
    const first = await claim();
    expect(first?.id).toBe(parked);
    // Device expiry uses the requested lease.
    expect(first!.leaseExpiresAt.getTime() - Date.now()).toBeGreaterThan(
      50_000,
    );
    expect(first!.leaseExpiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
      60_000,
    );
    expect(await claim()).toBeNull();
  });

  it("filters processor revision and exclusively claims each device job", async () => {
    const cloud = await job(IMAGE_DESCRIPTION_PROCESSOR_REVISION);
    const apple = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const leases = await Promise.all([claim(), claim()]);
    expect(leases.filter(Boolean).map((lease) => lease?.id)).toEqual([apple]);
    const [saved] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, cloud));
    expect(saved?.state).toBe("pending");
  });

  it("releases without spending a failure and keeps a released attempt's late result out", async () => {
    const jobId = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const first = await claim();
    if (!first) throw new Error("Expected lease");
    await assign(first);
    expect(
      await releaseAssignedImageProcessingJob(ctx.db, {
        jobId: first.id,
        attemptId: first.attemptId,
        userId,
        deviceId: parseEntityId("device", crypto.randomUUID()),
      }),
    ).toBe(false);
    expect(
      await releaseAssignedImageProcessingJob(ctx.db, {
        jobId: first.id,
        attemptId: first.attemptId,
        userId,
        deviceId,
      }),
    ).toBe(true);
    expect(
      await releaseAssignedImageProcessingJob(ctx.db, {
        jobId: first.id,
        attemptId: first.attemptId,
        userId,
        deviceId,
      }),
    ).toBe(false);
    const [execution] = await readImageExecutions(ctx.db, jobId);
    expect(execution).toMatchObject({
      state: "queued",
      attempts: 1,
      failures: 0,
    });

    // Another device's work comes first for the device that let this go.
    const other = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    expect((await claim())?.id).toBe(other);
    // The released job comes back under a fresh attempt.
    const second = await claim();
    expect(second?.id).toBe(jobId);
    expect(second?.attemptId).not.toBe(first.attemptId);
    expect(
      (await completeImageProcessingJob(ctx.db, failure(first))).adopted,
    ).toBe(false);
    const [attempt] = await getDb(ctx.db)
      .select()
      .from(imageExecutionReceipts)
      .where(eq(imageExecutionReceipts.id, first.attemptId));
    expect(attempt).toMatchObject({
      state: "released",
      error: "Background execution released",
    });
  });

  it("renews a 60 s lease by heartbeat and refuses a lost or obsolete one", async () => {
    const jobId = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const lease = await claim();
    if (!lease) throw new Error("Expected lease");
    await assign(lease);
    const input = {
      jobId: lease.id,
      attemptId: lease.attemptId,
      deviceId,
      userId,
    };
    const renewed = await renewAssignedImageProcessingLease(ctx.db, input);
    expect(renewed).toMatchObject({ ok: true });
    if (!renewed.ok) throw new Error("Expected renewal");
    expect(Date.parse(renewed.leaseExpiresAt) - Date.now()).toBeGreaterThan(
      55_000,
    );
    // An expired lease nobody replaced is still this attempt's.
    await expire(jobId);
    expect(
      await renewAssignedImageProcessingLease(ctx.db, input),
    ).toMatchObject({ ok: true });
    // Another device's heartbeat for this attempt is refused.
    expect(
      await renewAssignedImageProcessingLease(ctx.db, {
        ...input,
        deviceId: parseEntityId("device", crypto.randomUUID()),
      }),
    ).toEqual({ ok: false, reason: "lease_lost" });
    await expire(jobId);
    expect(await releaseAssignedImageProcessingJob(ctx.db, input)).toBe(true);
    const replacement = await claim(
      parseEntityId("device", crypto.randomUUID()),
    );
    if (!replacement) throw new Error("Expected replacement lease");
    expect(replacement.id).toBe(jobId);
    expect(await renewAssignedImageProcessingLease(ctx.db, input)).toEqual({
      ok: false,
      reason: "lease_lost",
    });
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "skipped" })
      .where(eq(imageProcessingJob.id, jobId));
    expect(await renewAssignedImageProcessingLease(ctx.db, input)).toEqual({
      ok: false,
      reason: "job_obsolete",
    });
  });

  it("adopts a late result while no newer attempt claimed it, and records one that came after", async () => {
    const jobId = await job(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
    const lease = await claim();
    if (!lease) throw new Error("Expected lease");
    await assign(lease);
    await expire(jobId);
    // Late, but nobody reclaimed it: adopted, and the job backs off.
    expect(
      (await completeImageProcessingJob(ctx.db, failure(lease))).adopted,
    ).toBe(true);
    const [execution] = await readImageExecutions(ctx.db, jobId);
    expect(execution).toMatchObject({
      state: "retry_wait",
      attempts: 1,
      failures: 1,
    });

    await updateImageExecution(ctx.db, jobId, { runAt: new Date(0) });
    const next = await claim();
    if (!next) throw new Error("Expected retry lease");
    await assign(next);
    expect(
      await findImageProcessingDeviceAssignment(ctx.db, {
        jobId: next.id,
        attemptId: next.attemptId,
        deviceId,
        userId,
      }),
    ).toBe(true);
    await expire(jobId);
    const newest = await claim(parseEntityId("device", crypto.randomUUID()));
    expect(newest?.id).toBe(next.id);
    // A newer attempt owns it: not adopted, but the failure is history.
    expect(
      (await completeImageProcessingJob(ctx.db, failure(next))).adopted,
    ).toBe(false);
    const [attempt] = await getDb(ctx.db)
      .select()
      .from(imageExecutionReceipts)
      .where(eq(imageExecutionReceipts.id, next.attemptId));
    expect(attempt).toMatchObject({
      state: "released",
      error: "Background execution lease expired",
    });
    const events = await getDb(ctx.db)
      .select({
        event: imageProcessingEvent.event,
        level: imageProcessingEvent.level,
      })
      .from(imageProcessingEvent)
      .where(eq(imageProcessingEvent.jobId, jobId));
    expect(events).toContainEqual({
      event: "completion.rejected",
      level: "error",
    });
  });
});
