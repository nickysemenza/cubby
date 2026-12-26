import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { getDb } from "~/server/db/helpers/core";
import { imageProcessingJob, run } from "~/server/db/schema";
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
  const id = await ensureRun(ctx.db, ctx.actor, {
    purpose: "photo_inventory",
    trigger: "manual",
    execution: false,
  });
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
  const job = await insertWithShortcode(ctx.db, "imageJob", {
    imageId: source.id,
    runId: id,
    kind: "describe_image",
    lane: "cloud",
    state: "pending",
    processorRevision: 1,
    sourceContentHash: "a".repeat(64),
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
  expect(await set({ leaseUntil: old })).toBe(true);
  expect(
    await set({ state: "ready", leaseUntil: null, completedAt: now }),
  ).toBe(false);
  expect(await set({ completedAt: old })).toBe(true);
  expect(await set({ state: "failed", completedAt: now })).toBe(true);
});
