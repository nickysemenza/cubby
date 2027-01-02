import { parseEntityId, type ImageJobId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  image,
  imageDerivative,
  imageProcessingJob,
  imageProcessingOrphan,
  run,
} from "~/server/db/schema";
import { recordImageDescriptionInput } from "~/server/generic/activity/repo/activity-input";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { dispatchImageProcessingWakeup } from "../service/dispatch";
import { appendExecutionReceipt } from "./execution-receipt-write";
import { latestImageExecutionReceipt } from "./execution-receipts";
import {
  claimImageProcessingJob,
  claimImageProcessingOrphans,
  cleanupClaimedImageProcessingOrphans,
  completeImageProcessingJob,
  createImageProcessingJob,
  createImageProcessingJobs,
  recordCloudImageProviderRequest,
  retireCancelledImageProcessingJobs,
  retireObsoleteImageProcessingJobs,
  type ClaimedImageProcessingJob,
} from "./image-processing";
import { appendInitialImageReceipt } from "./image-processing-history";
import {
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "./processor-policy";

describe("image attempt retirement", () => {
  const ctx = withTestDb();
  const hash = "a".repeat(64);
  const changedHash = "b".repeat(64);

  async function source() {
    const row = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "subject.jpg",
      contentType: "image/jpeg",
      size: 512,
    });
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: hash })
      .where(eq(image.id, row.id));
    return parseEntityId("image", row.id);
  }

  async function claim(
    jobId: ImageJobId,
    kind: "subject_lift" | "describe_image",
    revision = kind === "subject_lift"
      ? IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION
      : null,
  ) {
    const lease = await claimImageProcessingJob(ctx.db, {
      jobId,
      kinds: [kind],
      leaseMs: 60_000,
      ...(revision !== null
        ? { processorRevisions: [revision] }
        : { cloudOrder: "oldest" as const }),
    });
    if (!lease) throw new Error("Expected a lease");
    await withTransaction(ctx.db, async (tx) => {
      await appendInitialImageReceipt(tx, {
        jobId,
        attemptId: lease.attemptId,
        state: "running",
      });
    });
    return lease;
  }

  async function readJob(jobId: ImageJobId) {
    const [job] = await getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.id, jobId));
    return job;
  }

  async function readReceipt(lease: ClaimedImageProcessingJob) {
    const [receipt] = await getDb(ctx.db)
      .select()
      .from(latestImageExecutionReceipt(lease.id, lease.attemptId));
    return receipt;
  }

  async function expectAbandonedOutput(lease: ClaimedImageProcessingJob) {
    if (!lease.derivativeKey) throw new Error("Expected a lift output");
    expect(await readReceipt(lease)).toMatchObject({ state: "released" });
    expect(
      await getDb(ctx.db)
        .select({ attemptId: imageProcessingOrphan.attemptId })
        .from(imageProcessingOrphan)
        .where(eq(imageProcessingOrphan.key, lease.derivativeKey)),
    ).toEqual([{ attemptId: lease.attemptId }]);
    expect(await claimImageProcessingOrphans(ctx.db, 20)).not.toContain(
      lease.derivativeKey,
    );
  }

  it.each(["singleton", "batch", "obsolete"] as const)(
    "closes and queues the abandoned lift after source replacement via %s",
    async (path) => {
      const imageId = await source();
      const identity = {
        imageId,
        kind: "subject_lift" as const,
        sourceContentHash: hash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
      };
      const jobId = await createImageProcessingJob(ctx.db, identity);
      if (!jobId) throw new Error("Expected lift");
      const lease = await claim(jobId, "subject_lift");
      await getDb(ctx.db)
        .update(image)
        .set({ sha256: changedHash })
        .where(eq(image.id, imageId));
      const next = { ...identity, sourceContentHash: changedHash };
      const replace = {
        singleton: async () => {
          const id = await createImageProcessingJob(ctx.db, next);
          return id !== null && id !== jobId;
        },
        batch: async () => {
          const [id] = await createImageProcessingJobs(ctx.db, [next]);
          return id !== undefined && id !== jobId;
        },
        obsolete: async () =>
          (await retireObsoleteImageProcessingJobs(ctx.db, { jobId })) === 1,
      };
      expect(await replace[path]()).toBe(true);

      expect(await readJob(jobId)).toMatchObject({
        state: "skipped",
        leaseUntil: null,
        failures: 0,
      });
      await expectAbandonedOutput(lease);
    },
  );

  it.each([
    ["subject_lift", IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION],
    ["describe_image", IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION],
  ] as const)(
    "retires assigned %s when the corrected source only schedules cloud work",
    async (kind, processorRevision) => {
      const imageId = await source();
      const jobId = await createImageProcessingJob(ctx.db, {
        imageId,
        kind,
        sourceContentHash: hash,
        processorRevision,
      });
      if (!jobId) throw new Error("Expected device work");
      const lease = await claim(jobId, kind, processorRevision);
      await getDb(ctx.db)
        .update(image)
        .set({ sha256: changedHash })
        .where(eq(image.id, imageId));

      expect(
        await createImageProcessingJobs(ctx.db, [
          {
            imageId,
            kind: "describe_image",
            sourceContentHash: changedHash,
            processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
          },
        ]),
      ).toHaveLength(1);

      expect(await readJob(jobId)).toMatchObject({
        state: "skipped",
        leaseUntil: null,
        failures: 0,
      });
      expect(await readReceipt(lease)).toMatchObject({ state: "released" });
      if (kind === "subject_lift") await expectAbandonedOutput(lease);
    },
  );

  it("keeps an unrelated older lift lease during an identify-only batch", async () => {
    const imageId = await source();
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId,
      kind: "subject_lift",
      sourceContentHash: hash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected lift");
    const lease = await claim(jobId, "subject_lift");
    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION - 1 })
      .where(eq(imageProcessingJob.id, jobId));
    expect(
      await createImageProcessingJobs(ctx.db, [
        {
          imageId,
          kind: "identify_image",
          sourceContentHash: hash,
          processorRevision: IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
        },
      ]),
    ).toHaveLength(1);
    expect(await readJob(jobId)).toMatchObject({
      state: "pending",
      supersededAt: null,
      attemptId: lease.attemptId,
      leaseUntil: lease.leaseExpiresAt,
    });
    expect(await readReceipt(lease)).toMatchObject({ state: "running" });
  });

  it.each(["cancellation", "exhaustion"] as const)(
    "closes the assigned lift and queues its key on %s",
    async (ending) => {
      const imageId = await source();
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic photo member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "photo_inventory",
        trigger: "manual",
      });
      const jobId = await createImageProcessingJob(ctx.db, {
        imageId,
        kind: "subject_lift",
        sourceContentHash: hash,
        processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
        runId,
      });
      if (!jobId) throw new Error("Expected lift");
      const lease = await claim(jobId, "subject_lift");
      const retire = {
        cancellation: async () => {
          await getDb(ctx.db)
            .update(run)
            .set({ status: "cancelled" })
            .where(eq(run.id, runId));
          const first = await retireCancelledImageProcessingJobs(ctx.db, {
            runId,
          });
          const replay = await retireCancelledImageProcessingJobs(ctx.db, {
            runId,
          });
          return first === 1 && replay === 0;
        },
        exhaustion: async () => {
          await getDb(ctx.db)
            .update(imageProcessingJob)
            .set({ failures: 3, leaseUntil: new Date(0) })
            .where(eq(imageProcessingJob.id, jobId));
          return (
            (await claimImageProcessingJob(ctx.db, {
              jobId,
              kinds: ["subject_lift"],
              processorRevisions: [IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION],
              leaseMs: 60_000,
            })) === null
          );
        },
      };
      expect(await retire[ending]()).toBe(true);
      const state = ending === "cancellation" ? "skipped" : "failed";
      expect(await readJob(jobId)).toMatchObject({
        state,
        attemptId: lease.attemptId,
        leaseUntil: null,
        failures: ending === "cancellation" ? 0 : 4,
      });
      if (!lease.derivativeId) throw new Error("Expected derivative");
      expect(
        await getDb(ctx.db)
          .select({ status: imageDerivative.status })
          .from(imageDerivative)
          .where(eq(imageDerivative.id, lease.derivativeId)),
      ).toEqual([{ status: state }]);
      await expectAbandonedOutput(lease);
      expect(
        await completeImageProcessingJob(ctx.db, {
          result: {
            jobId,
            attemptId: lease.attemptId,
            completedAt: new Date().toISOString(),
            outcome: {
              kind: "subject_lift",
              status: "skipped",
              reason: "no_subject",
            },
          },
        }),
      ).toMatchObject({ adopted: false });
    },
  );

  it("keeps a ready cutout out of orphan cleanup when retiring an obsolete lease", async () => {
    const imageId = await source();
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId,
      kind: "subject_lift",
      sourceContentHash: hash,
      processorRevision: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected lift");
    const lease = await claim(jobId, "subject_lift");
    if (!lease.derivativeId || !lease.derivativeKey)
      throw new Error("Expected derivative");
    await getDb(ctx.db)
      .update(imageDerivative)
      .set({
        status: "ready",
        contentType: "image/png",
        sha256: hash,
        width: 100,
        height: 100,
      })
      .where(eq(imageDerivative.id, lease.derivativeId));
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: changedHash })
      .where(eq(image.id, imageId));

    expect(await retireObsoleteImageProcessingJobs(ctx.db, { jobId })).toBe(1);
    expect(await readReceipt(lease)).toMatchObject({ state: "released" });
    expect(
      await getDb(ctx.db)
        .select({ status: imageDerivative.status, key: imageDerivative.key })
        .from(imageDerivative)
        .where(eq(imageDerivative.id, lease.derivativeId)),
    ).toEqual([{ status: "ready", key: lease.derivativeKey }]);
    expect(
      await getDb(ctx.db)
        .select({ key: imageProcessingOrphan.key })
        .from(imageProcessingOrphan)
        .where(eq(imageProcessingOrphan.key, lease.derivativeKey)),
    ).toEqual([]);
  });

  async function cloudDescription() {
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId: await source(),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected cloud description");
    return claim(jobId, "describe_image");
  }

  it.each([false, true])(
    "closes the expired cloud receipt and preserves failure accounting (sent=%s)",
    async (sent) => {
      const lease = await cloudDescription();
      if (sent)
        await recordCloudImageProviderRequest(ctx.db, {
          jobId: lease.id,
          attemptId: lease.attemptId,
        });
      await getDb(ctx.db)
        .update(imageProcessingJob)
        .set({ leaseUntil: new Date(0) })
        .where(eq(imageProcessingJob.id, lease.id));
      const replacement = await claim(lease.id, "describe_image");
      expect(replacement.attemptId).not.toBe(lease.attemptId);
      expect(await readJob(lease.id)).toMatchObject({
        failures: sent ? 1 : 0,
        attemptId: replacement.attemptId,
      });
      expect(await readReceipt(lease)).toMatchObject({ state: "released" });
      expect(await readReceipt(replacement)).toMatchObject({
        state: "running",
      });
    },
  );

  it("merges late input diagnostics after an overlapping terminal receipt", async () => {
    const lease = await cloudDescription();
    await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransaction(ctx.db, async (tx) => {
          await tx
            .select({ id: imageProcessingJob.id })
            .from(imageProcessingJob)
            .where(eq(imageProcessingJob.id, lease.id))
            .for("update");
          await appendExecutionReceipt(tx, {
            id: lease.attemptId,
            jobId: lease.id,
            patch: { state: "released", completedAt: new Date().toISOString() },
          });
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        recordImageDescriptionInput(ctx.db, {
          attemptId: lease.attemptId,
          sourceHash: hash,
          sourceKey: "tests/subject.jpg",
          fingerprint: "synthetic-input",
          provider: "synthetic",
          model: "synthetic",
          promptRevision: 1,
          schemaRevision: 1,
          normalizationRevision: 1,
          request: { systemPrompts: [], messages: [] },
          cached: false,
        }),
    });
    expect(await readReceipt(lease)).toMatchObject({
      state: "released",
      completedAt: expect.any(Date),
      diagnostics: { fingerprint: "synthetic-input" },
    });
  });

  it("keeps a due Apple description out of a cloud wakeup", async () => {
    const jobId = await createImageProcessingJob(ctx.db, {
      imageId: await source(),
      kind: "describe_image",
      sourceContentHash: hash,
      processorRevision: IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
    });
    if (!jobId) throw new Error("Expected Apple description");
    const describe = vi.fn(() => {
      throw new Error("Unexpected cloud request");
    });
    const onClaimed = vi.fn();
    expect(
      await dispatchImageProcessingWakeup(ctx.db, jobId, {
        describe,
        onClaimed,
      }),
    ).toBe("skipped");
    expect(describe).not.toHaveBeenCalled();
    expect(onClaimed).not.toHaveBeenCalled();
    expect(await readJob(jobId)).toMatchObject({
      lane: "device",
      state: "pending",
      leaseUntil: null,
      attemptId: null,
    });
  });

  it("leases expired orphans outside the R2 delete call, removes succeeded rows on partial failure, and keeps failed rows leased", async () => {
    const expiredAt = new Date(Date.now() - 20 * 60_000);
    const okKey = `tests/orphan-ok-${crypto.randomUUID()}.png`;
    const failKey = `tests/orphan-fail-${crypto.randomUUID()}.png`;
    await getDb(ctx.db)
      .insert(imageProcessingOrphan)
      .values([
        { key: okKey, reason: "Superseded output", createdAt: expiredAt },
        { key: failKey, reason: "Superseded output", createdAt: expiredAt },
      ]);

    const seenDuringDelete: string[][] = [];
    await expect(
      cleanupClaimedImageProcessingOrphans(ctx.db, 10, async (key) => {
        // Concurrent claim while R2 delete is in flight must not see leased rows.
        seenDuringDelete.push(await claimImageProcessingOrphans(ctx.db, 10));
        if (key === failKey) throw new Error("Synthetic R2 delete failure");
      }),
    ).rejects.toThrow("Synthetic R2 delete failure");

    for (const snapshot of seenDuringDelete) {
      expect(snapshot).not.toContain(okKey);
      expect(snapshot).not.toContain(failKey);
    }

    // The succeeded row was deleted; the failed row stays leased until claimedUntil expires.
    const remaining = await getDb(ctx.db)
      .select({
        key: imageProcessingOrphan.key,
        claimToken: imageProcessingOrphan.claimToken,
        claimedUntil: imageProcessingOrphan.claimedUntil,
      })
      .from(imageProcessingOrphan);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.key).toBe(failKey);
    expect(remaining[0]?.claimToken).toBeTruthy();
    expect(remaining[0]?.claimedUntil).toBeInstanceOf(Date);
    expect(await claimImageProcessingOrphans(ctx.db, 10)).not.toContain(
      failKey,
    );

    // Once the lease expires, a later cleanup pass claims and deletes it.
    await getDb(ctx.db)
      .update(imageProcessingOrphan)
      .set({ claimedUntil: new Date(Date.now() - 1_000) })
      .where(eq(imageProcessingOrphan.key, failKey));
    const deletedKeys: string[] = [];
    expect(
      await cleanupClaimedImageProcessingOrphans(ctx.db, 10, async (key) => {
        deletedKeys.push(key);
      }),
    ).toBe(1);
    expect(deletedKeys).toEqual([failKey]);
  });
});
