import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { getDb } from "~/server/db/helpers/core";
import {
  image,
  imageProcessingJob,
  photoRunImage,
  run,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { ensureRun } from "./ensure-run";
import { readRunRollups } from "./run-rollup";

const ctx = withTestDb();

it("treats live or just-finished description jobs as Run activity", async () => {
  const client = getDb(ctx.db);
  await insertWithShortcode(ctx.db, "ledgerParty", {
    name: "Synthetic Reviewer",
    kind: "member" as const,
    userId: ctx.actor.userId,
  });
  const photoRun = () =>
    ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      execution: false,
    });
  const id = await photoRun();
  // Job identity is per image and source, so a later Run reuses the job as is.
  const earlierRunId = await photoRun();
  expect(earlierRunId).not.toBe(id);
  const now = new Date();
  const old = new Date(now.getTime() - 60 * 60_000);
  const soon = new Date(now.getTime() + 60_000);
  await client
    .update(run)
    .set({ status: "running", heartbeatAt: null, updatedAt: old })
    .where(eq(run.id, id));
  const stalled = async () =>
    (await readRunRollups(ctx.db, [id], now))[0]!.stalled;
  expect(await stalled()).toBe(true);

  const source = await createUploadedImageRecord(ctx.db, {
    key: `tests/${crypto.randomUUID()}.jpg`,
    filename: "synthetic.jpg",
    contentType: "image/jpeg",
    size: 128,
  });
  const hash = "a".repeat(64);
  await client
    .update(image)
    .set({ status: "UPLOADED", sha256: hash })
    .where(eq(image.id, source.id));
  const [target] = await client
    .insert(photoRunImage)
    .values({ runId: id, imageId: source.id, targetFingerprint: hash })
    .returning({ id: photoRunImage.id });
  const job = await insertWithShortcode(ctx.db, "imageJob", {
    imageId: source.id,
    runId: earlierRunId,
    kind: "describe_image",
    lane: "cloud",
    state: "pending",
    processorRevision: 1,
    sourceContentHash: hash,
  });
  const set = async (
    values: Partial<typeof imageProcessingJob.$inferInsert>,
  ) => {
    await client
      .update(imageProcessingJob)
      .set(values)
      .where(eq(imageProcessingJob.id, job.id));
    return stalled();
  };

  // Queued work nobody is running does not hide a stuck Run.
  expect(await stalled()).toBe(true);
  expect(await set({ leaseUntil: soon })).toBe(false);
  expect(await set({ runId: null })).toBe(false);
  expect(await set({ leaseUntil: old })).toBe(true);
  expect(await set({ state: "failed", leaseUntil: soon })).toBe(true);
  expect(
    await set({ state: "ready", leaseUntil: null, completedAt: now }),
  ).toBe(false);
  expect(await set({ completedAt: old })).toBe(true);
  expect(await set({ state: "failed", completedAt: now })).toBe(true);

  // Live work again, then break each link from the Run to the job.
  expect(
    await set({ state: "pending", leaseUntil: soon, completedAt: null }),
  ).toBe(false);
  expect(await set({ supersededAt: now })).toBe(true);
  expect(await set({ supersededAt: null })).toBe(false);
  // A job on the previous source says nothing about the current one.
  expect(await set({ sourceContentHash: "b".repeat(64) })).toBe(true);
  expect(await set({ sourceContentHash: hash })).toBe(false);
  await client
    .update(photoRunImage)
    .set({ state: "completed" })
    .where(eq(photoRunImage.id, target!.id));
  expect(await stalled()).toBe(true);
  // A job stamped with this Run for a photo it does not hold is unrelated.
  await client.delete(photoRunImage).where(eq(photoRunImage.id, target!.id));
  expect(await set({ runId: id })).toBe(true);
});
