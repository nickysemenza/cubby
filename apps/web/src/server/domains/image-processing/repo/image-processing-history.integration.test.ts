import { type ImageJobId, parseEntityId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import * as storage from "~/server/clients/s3";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  image,
  imageProcessingEvent,
  imageProcessingJob,
  imageProcessingOrphan,
  imageProcessingSubmissionJob,
} from "~/server/db/schema";
import {
  createDevice,
  readDeviceById,
  updateDevice,
} from "~/server/domains/device/repo/device";
import {
  createDeviceInstall,
  readDeviceInstallById,
  updateDeviceInstall,
} from "~/server/domains/device/repo/device-install";
import { upsertDeviceFromHello } from "~/server/domains/device/repo/device-participation";
import { imageExecutionReceipts } from "~/server/domains/image-processing/repo/execution-receipts";
import { completeCompanionImageProcessingResult } from "~/server/domains/image-processing/service/image-processing.service";
import {
  readImageExecutions,
  releaseImageFixture,
  updateImageExecution,
} from "~/server/domains/image-processing/testing/image-execution.fixtures";
import {
  createUploadedImageRecord,
  deleteImages,
} from "~/server/domains/image/repo/image";
import { AppError } from "~/server/errors/app-error";
import {
  reserveImageAnalysisInput,
  retainImageAnalysisInput,
} from "~/server/generic/activity/repo/activity-input";

import {
  claimImageProcessingJob,
  completeImageProcessingJob,
  getLeasedImageProcessingJobContext,
  retryImageProcessingNow,
  retireObsoleteImageProcessingJobs,
} from "./image-processing";
import {
  assignImageProcessingExecutor,
  createImageProcessingSubmission,
  findImageProcessingDeviceAssignment,
} from "./image-processing-history";
import { persistImageProcessingSubmission } from "./image-processing-submission";

describe("image execution history conservation", () => {
  const ctx = withTestDb();
  async function setup() {
    const source = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "sample.jpg",
      contentType: "image/jpeg",
      size: 128,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "a".repeat(64) })
      .where(eq(image.id, source.id));
    const scheduled = await persistImageProcessingSubmission(ctx.db, {
      id: source.shortcode,
      kinds: ["describe_image"],
    });
    const jobId = scheduled.jobIds[0];
    if (!jobId) throw new Error("Missing test job");
    return { source, scheduled, jobId };
  }
  async function claim(jobId: ImageJobId) {
    const lease = await claimImageProcessingJob(ctx.db, {
      jobId,
      kinds: ["describe_image"],
      leaseMs: 60_000,
    });
    if (!lease) throw new Error("Missing test lease");
    return lease;
  }
  const assignCloud = (jobId: ImageJobId, attemptId: string) =>
    assignImageProcessingExecutor(ctx.db, {
      jobId,
      attemptId,
      executor: {
        kind: "cloud",
        deviceId: null,
        name: "test",
        platform: "cloud",
        appVersion: null,
        osVersion: null,
      },
    });

  // CUBBY-12Z: scheduling work for an unverified image is caller input, not a server fault.
  it("refuses to schedule an unverified image with a typed precondition error", async () => {
    const pending = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "pending.jpg",
      contentType: "image/jpeg",
      size: 128,
    });
    const refusal = persistImageProcessingSubmission(ctx.db, {
      id: pending.shortcode,
      kinds: ["describe_image"],
    });
    await expect(refusal).rejects.toBeInstanceOf(AppError);
    await expect(refusal).rejects.toMatchObject({
      reason: "IMAGE_PRECONDITION_FAILED",
      code: "PRECONDITION_FAILED",
    });
  });

  // Both native pulls and the cloud drain claim this one row;
  // history/processing payloads cannot retain an independent retry owner.
  it("uses the row's committed lease for native capabilities", async () => {
    const { jobId } = await setup();
    const [intent] = await readImageExecutions(ctx.db, jobId);
    // A JPEG cloud description runs in the server's cloud lane.
    expect(intent?.kind).toBe("cloud");
    const lease = await claim(jobId);
    const [running] = await readImageExecutions(ctx.db, jobId);
    expect(running?.leaseToken).toBe(lease.attemptId);
    expect(running?.leaseExpiresAt).toEqual(lease.leaseExpiresAt);
    expect(
      await claimImageProcessingJob(ctx.db, {
        jobId,
        kinds: ["describe_image"],
        leaseMs: 60_000,
      }),
    ).toBeNull();
  });
  it("preserves a device's edited name across hello and records it on new activity", async () => {
    const installationId = crypto.randomUUID();
    const created = await createDevice(
      ctx.db,
      {
        name: "iPhone",
        platform: "ios",
      },
      TEST_ACTOR,
    );
    await createDeviceInstall(
      ctx.db,
      {
        deviceId: created.output.id,
        installationId,
        appVersion: null,
        osVersion: null,
        automaticWork: true,
        remotePaused: false,
      },
      TEST_ACTOR,
    );
    await updateDevice(
      ctx.db,
      created.output.id,
      { name: "Kitchen phone" },
      TEST_ACTOR,
    );

    await upsertDeviceFromHello(ctx.db, {
      installationId,
      name: "stale-host.local",
      platform: "ios",
      appVersion: "1.1",
      osVersion: "26",
      automaticWork: true,
    });
    expect((await readDeviceById(ctx.db, created.entityId)).name).toBe(
      "Kitchen phone",
    );

    const { jobId } = await setup();
    const lease = await claim(jobId);
    expect(
      await assignImageProcessingExecutor(ctx.db, {
        jobId,
        attemptId: lease.attemptId,
        executor: {
          kind: "device",
          deviceId: installationId,
          name: "stale-host.local",
          platform: "ios",
          appVersion: "1.1",
          osVersion: "26",
        },
      }),
    ).toBe(true);
    const [attempt] = await getDb(ctx.db)
      .select({ executor: imageExecutionReceipts.executor })
      .from(imageExecutionReceipts)
      .where(eq(imageExecutionReceipts.id, lease.attemptId));
    expect(attempt?.executor?.name).toBe("Kitchen phone");
  });
  it("fixes submission membership, reuses running work, and assigns each retry to only its new submission", async () => {
    const { source, jobId } = await setup();
    const repeated = await persistImageProcessingSubmission(ctx.db, {
      id: source.shortcode,
      kinds: ["describe_image"],
    });
    expect(repeated.jobIds).toContain(jobId);
    expect(repeated.jobIds).toHaveLength(1);
    const memberships = await getDb(ctx.db)
      .select()
      .from(imageProcessingSubmissionJob)
      .where(eq(imageProcessingSubmissionJob.jobId, jobId));
    expect(memberships.map((row) => row.disposition).sort()).toEqual([
      "new",
      "running",
    ]);
    const lease = await claim(jobId);
    await completeImageProcessingJob(ctx.db, {
      result: {
        jobId,
        attemptId: lease.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "describe_image",
          status: "failed",
          retryable: false,
          reason: "Test provider failure",
        },
      },
    });
    // A deterministic failure stays recorded until the member explicitly retries.
    const [open] = await getDb(ctx.db)
      .select({ state: imageProcessingJob.state })
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    expect(open?.state).toBe("failed");
    const submission = await createImageProcessingSubmission(ctx.db);
    const imageId = parseEntityId("image", source.id);
    // Retry only the current failed job.
    expect(
      await retryImageProcessingNow(ctx.db, {
        imageId,
        submissionId: submission.id,
      }),
    ).toContain(jobId);
    // Retry now is repeatable; membership is recorded once.
    await retryImageProcessingNow(ctx.db, {
      imageId,
      submissionId: submission.id,
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(imageProcessingSubmissionJob)
        .where(eq(imageProcessingSubmissionJob.submissionId, submission.id)),
    ).toHaveLength(1);
    const next = await claim(jobId);
    expect(await assignCloud(jobId, next.attemptId)).toBe(true);
    const attempts = await getDb(ctx.db)
      .select()
      .from(imageExecutionReceipts)
      .where(eq(imageExecutionReceipts.jobId, jobId))
      .orderBy(imageExecutionReceipts.number);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.state).toBe("failed");
    expect(attempts[1]?.id).toBe(next.attemptId);
    expect(attempts[1]?.submissionId).toBe(submission.id);
    expect(attempts[0]?.submissionId).not.toBe(submission.id);
  });
  it("preserves assignments and rejects a reclaimed attempt's delivery once", async () => {
    const { jobId } = await setup();
    const lease = await claim(jobId);
    const deviceId = parseEntityId("device", crypto.randomUUID());
    const assignment = {
      jobId,
      attemptId: lease.attemptId,
      userId: "test-user",
      executor: {
        kind: "device" as const,
        deviceId,
        name: "Test Mac",
        platform: "macos" as const,
        appVersion: "1",
        osVersion: "26",
      },
    };
    expect(await assignImageProcessingExecutor(ctx.db, assignment)).toBe(true);
    expect(await assignImageProcessingExecutor(ctx.db, assignment)).toBe(false);
    expect(
      await findImageProcessingDeviceAssignment(ctx.db, {
        jobId,
        attemptId: lease.attemptId,
        userId: "another-user",
        deviceId,
      }),
    ).toBe(false);
    // The lease expires and another claim replaces the attempt.
    await releaseImageFixture(ctx.db, jobId);
    await claim(jobId);
    const result = {
      jobId,
      attemptId: lease.attemptId,
      completedAt: new Date().toISOString(),
      outcome: {
        kind: "describe_image" as const,
        status: "skipped" as const,
        reason: "unsupported_format" as const,
      },
    };
    expect((await completeImageProcessingJob(ctx.db, { result })).adopted).toBe(
      false,
    );
    expect((await completeImageProcessingJob(ctx.db, { result })).adopted).toBe(
      false,
    );
    const [recorded] = await getDb(ctx.db)
      .select()
      .from(imageExecutionReceipts)
      .where(eq(imageExecutionReceipts.id, lease.attemptId));
    expect(recorded?.executor?.deviceId).toBe(deviceId);
    // The reclaim expired it; the late skip is an executor failure, so it
    // lands in this attempt's history like any late failure, without
    // touching the newer attempt.
    expect(recorded).toMatchObject({
      state: "released",
      error: "Synthetic executor stopped",
    });
    const events = await getDb(ctx.db)
      .select()
      .from(imageProcessingEvent)
      .where(eq(imageProcessingEvent.jobId, jobId));
    expect(
      events.filter((event) => event.event === "completion.rejected"),
    ).toHaveLength(1);
  });
  it("refuses a device assignment its own Device row has opted out of, and re-permits it once re-enabled", async () => {
    const { jobId } = await setup();
    const installationId = crypto.randomUUID();
    const parent = await createDevice(
      ctx.db,
      {
        name: "Test Mac",
        platform: "macos",
      },
      TEST_ACTOR,
    );
    const { entityId: installEntityId } = await createDeviceInstall(
      ctx.db,
      {
        deviceId: parent.output.id,
        installationId,
        appVersion: null,
        osVersion: null,
        automaticWork: false,
        remotePaused: false,
      },
      TEST_ACTOR,
    );
    const lease = await claim(jobId);
    const assignment = {
      jobId,
      attemptId: lease.attemptId,
      userId: "test-user",
      executor: {
        kind: "device" as const,
        deviceId: installationId,
        name: "Test Mac",
        platform: "macos" as const,
        appVersion: "1",
        osVersion: "26",
      },
    };
    // `automaticWork: false` refuses the assignment even though the job and
    // attempt are otherwise perfectly leasable — the authoritative re-check
    // `dispatch()`'s cached socket attachment cannot substitute for.
    expect(await assignImageProcessingExecutor(ctx.db, assignment)).toBe(false);
    const created = await readDeviceInstallById(ctx.db, installEntityId);
    await updateDeviceInstall(
      ctx.db,
      created.id,
      { automaticWork: true },
      TEST_ACTOR,
    );
    expect(await assignImageProcessingExecutor(ctx.db, assignment)).toBe(true);
  });
  it("refuses a device assignment while its Device row is remotely paused", async () => {
    const { jobId } = await setup();
    const installationId = crypto.randomUUID();
    const parent = await createDevice(
      ctx.db,
      {
        name: "Test iPhone",
        platform: "ios",
      },
      TEST_ACTOR,
    );
    await createDeviceInstall(
      ctx.db,
      {
        deviceId: parent.output.id,
        installationId,
        appVersion: null,
        osVersion: null,
        automaticWork: true,
        remotePaused: true,
      },
      TEST_ACTOR,
    );
    const lease = await claim(jobId);
    const assignment = {
      jobId,
      attemptId: lease.attemptId,
      userId: "test-user",
      executor: {
        kind: "device" as const,
        deviceId: installationId,
        name: "Test iPhone",
        platform: "ios" as const,
        appVersion: "1",
        osVersion: "26",
      },
    };
    expect(await assignImageProcessingExecutor(ctx.db, assignment)).toBe(false);
  });
  it("retains immutable input cleanup across deletion and a late upload", async () => {
    const { source, jobId } = await setup();
    const lease = await claim(jobId);
    expect(await assignCloud(jobId, lease.attemptId)).toBe(true);
    const key = `tests/input-${lease.attemptId}.jpg`;
    expect(await reserveImageAnalysisInput(ctx.db, lease.attemptId, key)).toBe(
      true,
    );
    expect(await retainImageAnalysisInput(ctx.db, lease.attemptId, key)).toBe(
      true,
    );
    await deleteImages(ctx.db, [parseEntityId("image", source.id)]);
    expect(await retainImageAnalysisInput(ctx.db, lease.attemptId, key)).toBe(
      false,
    );
    const orphans = await getDb(ctx.db)
      .select()
      .from(imageProcessingOrphan)
      .where(eq(imageProcessingOrphan.key, key));
    expect(orphans).toHaveLength(1);
  });
  // A companion can return after another attempt reclaimed its lease, or after the source changes.
  // Neither a new reservation nor retaining uploaded input may revive that stale attempt.
  it.each(["reclaimed", "stopped", "replaced", "deleted"])(
    "fences analysis input after the source is %s",
    async (change) => {
      const { source, jobId } = await setup();
      const lease = await claim(jobId);
      expect(await assignCloud(jobId, lease.attemptId)).toBe(true);
      const key = `tests/input-${lease.attemptId}.jpg`;
      expect(
        await reserveImageAnalysisInput(ctx.db, lease.attemptId, key),
      ).toBe(true);
      if (change === "reclaimed") {
        await releaseImageFixture(ctx.db, jobId);
        await claim(jobId);
      } else if (change === "stopped") {
        await updateImageExecution(ctx.db, jobId, { leaseUntil: null });
      } else if (change === "replaced") {
        await getDb(ctx.db)
          .update(image)
          .set({ sha256: "b".repeat(64) })
          .where(eq(image.id, source.id));
      } else {
        await deleteImages(ctx.db, [parseEntityId("image", source.id)]);
      }
      expect(
        await getLeasedImageProcessingJobContext(ctx.db, {
          jobId,
          attemptId: lease.attemptId,
        }),
      ).toBeNull();
      expect(await retainImageAnalysisInput(ctx.db, lease.attemptId, key)).toBe(
        false,
      );
      expect(
        await reserveImageAnalysisInput(ctx.db, lease.attemptId, `${key}.late`),
      ).toBe(false);
    },
  );
  it("rejects a normalization result for an unreserved output key without adopting it", async () => {
    const { source, jobId } = await setup();
    await getDb(ctx.db)
      .update(image)
      .set({ contentType: "image/avif" })
      .where(eq(image.id, source.id));
    const lease = await claim(jobId);
    await assignCloud(jobId, lease.attemptId);
    await reserveImageAnalysisInput(
      ctx.db,
      lease.attemptId,
      storage.imageAnalysisKey("staging", lease.attemptId),
    );
    expect(
      await completeCompanionImageProcessingResult(ctx.db, {
        jobId,
        attemptId: lease.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "describe_image",
          status: "normalized",
          key: "unreserved.jpg",
          contentType: "image/jpeg",
          sha256: "b".repeat(64),
          width: 2,
          height: 3,
        },
      }),
    ).toEqual({ adopted: false });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    expect(saved).toMatchObject({
      state: "pending",
      attemptId: lease.attemptId,
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, source.id)),
    ).toEqual([]);
  });
  // Review finding: a device-normalized AVIF reaches the cloud provider from
  // the completion path, whose catch recorded an exhausted AI budget (or a
  // typed provider wait) as a failed attempt with failure backoff. It is a
  // funding wait, like the drain's own cloud dispatch.

  it("closes the image job when the final authorized send has no answer", async () => {
    const { jobId } = await setup();
    await getDb(ctx.db).execute(sql`
      WITH owed AS (
        UPDATE "Ask" a SET state = ${"unknown"}, "lastError" = 'Synthetic unknown outcome'
        FROM "ImageProcessingJob" j WHERE j.id = ${jobId}::uuid AND a.id = j."askId"
        RETURNING a."inputHash"
      )
      INSERT INTO "Decision" (channel,subject,slot,kind,value,"actorKind")
      SELECT ${"assignment"}::text, 'ask:' || "inputHash", 'outcome', ${"set"}::text, '"retry"'::jsonb, ${"system"}::text FROM owed
    `);
    const { expireAsks } = await import("~/server/kernel/ask");
    const { productionKernel } = await import("~/server/kernel/kernel");
    await expireAsks(ctx.db, (await productionKernel()).registry);
    const [job] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    expect(job).toMatchObject({
      state: "failed",
      leaseUntil: null,
      result: {
        status: "failed",
        reason: "provider_outcome_unknown",
        retryable: false,
      },
    });
  });
  it("does not retry skips or work for an obsolete source", async () => {
    const { source, jobId } = await setup();
    const lease = await claim(jobId);
    await completeImageProcessingJob(ctx.db, {
      result: {
        jobId,
        attemptId: lease.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "describe_image",
          status: "failed",
          retryable: false,
          reason: "Old source failed",
        },
      },
    });
    const imageId = parseEntityId("image", source.id);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "b".repeat(64) })
      .where(eq(image.id, source.id));
    expect(await retryImageProcessingNow(ctx.db, { imageId })).toEqual([]);
    expect(await retireObsoleteImageProcessingJobs(ctx.db, { jobId })).toBe(1);
    const [retired] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    expect(retired).toMatchObject({
      state: "skipped",
      lastError: "Old source failed",
    });
    expect(retired?.result).toMatchObject({ reason: "Old source failed" });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "a".repeat(64) })
      .where(eq(image.id, source.id));
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ state: "skipped" })
      .where(eq(imageProcessingJob.id, jobId));
    expect(await retryImageProcessingNow(ctx.db, { imageId })).not.toContain(
      jobId,
    );
  });
  it("adopts cloud analysis only with its live lease and keeps rejected output in attempt history", async () => {
    const { source, jobId } = await setup();
    const old = await claim(jobId);
    await releaseImageFixture(ctx.db, jobId);
    await updateImageExecution(ctx.db, jobId, { runAt: new Date(0) });
    const current = await claim(jobId);
    const cloudAnalysis = {
      provider: "test",
      model: "test-vision",
      promptRevision: 1,
      resultSchemaRevision: 1,
      inputFingerprint: "test-input",
    };
    const outcome = {
      kind: "describe_image" as const,
      status: "completed" as const,
      description: {
        description: "A test object",
        claims: [],
        cutoutEligibility: "eligible" as const,
      },
      runtime: { platform: "cloud" as const, model: "test-vision" },
    };
    expect(
      (
        await completeImageProcessingJob(ctx.db, {
          result: {
            jobId,
            attemptId: old.attemptId,
            completedAt: new Date().toISOString(),
            outcome,
          },
          cloudAnalysis,
        })
      ).adopted,
    ).toBe(false);
    expect(
      await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, source.id)),
    ).toHaveLength(0);
    expect(
      (
        await completeImageProcessingJob(ctx.db, {
          result: {
            jobId,
            attemptId: current.attemptId,
            completedAt: new Date().toISOString(),
            outcome,
          },
          cloudAnalysis,
        })
      ).adopted,
    ).toBe(true);
    expect(
      (
        await completeImageProcessingJob(ctx.db, {
          result: {
            jobId,
            attemptId: current.attemptId,
            completedAt: new Date().toISOString(),
            outcome,
          },
          cloudAnalysis,
        })
      ).adopted,
    ).toBe(false);
    expect(
      await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, source.id)),
    ).toHaveLength(1);
  });
});
