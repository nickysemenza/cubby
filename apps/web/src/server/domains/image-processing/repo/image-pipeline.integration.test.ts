import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { answer, ask } from "~/server/db/kernel-schema";
import { aiAnalysis, imageProcessingJob } from "~/server/db/schema";
import { imageProcessAsk } from "~/server/domains/image-processing/module";
import { syntheticImageProviders } from "~/server/domains/image-processing/repo/image-pipeline.fixtures";
import * as imageJobs from "~/server/domains/image-processing/repo/image-processing";
import { createUploadedImageRecord } from "~/server/domains/image/repo/image";
import {
  resumeAutomaticAi,
  stopAutomaticAi,
} from "~/server/domains/run/repo/automatic-ai-stop";
import {
  activateExternalAsk,
  expireAsks,
  markExternalAskSent,
  settleAskOutcome,
  runQueuedAsks,
} from "~/server/kernel/ask";
import { readAskRetryWork } from "~/server/kernel/ask-gap";
import { claimAsks } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";

describe("work admitted by a verified image upload", () => {
  const ctx = withTestDb();
  const hash = "b".repeat(64);
  afterEach(() => vi.restoreAllMocks());

  async function upload() {
    const { id } = await createUploadedImageRecord(ctx.db, {
      key: `tests/${crypto.randomUUID()}.jpg`,
      filename: "sample.jpg",
      contentType: "image/jpeg",
      size: 512,
      sha256: hash,
    });
    return parseEntityId("image", id);
  }

  async function drain() {
    const { registry } = await productionKernel();
    for (let i = 0; i < 15; i++)
      if (!(await runQueuedAsks(ctx.db, registry, 4))) break;
  }

  const jobs = (id: Awaited<ReturnType<typeof upload>>) =>
    getDb(ctx.db)
      .select()
      .from(imageProcessingJob)
      .where(eq(imageProcessingJob.imageId, id));

  it("keeps a long automatic stop parked and settles all steps after resume without a device", async () => {
    const ports = syntheticImageProviders(hash);
    const id = await upload();
    const { registry } = await productionKernel();
    expect(await runQueuedAsks(ctx.db, registry, 1)).toBe(1);
    await stopAutomaticAi(ctx.db, ctx.actor);
    await drain();
    expect(
      ports.identify.mock.calls.length + ports.describeImage.mock.calls.length,
    ).toBe(1);
    expect((await jobs(id)).map((row) => row.state).sort()).toEqual([
      "pending",
      "pending",
      "ready",
    ]);
    await resumeAutomaticAi(ctx.db);
    await getDb(ctx.db)
      .update(ask)
      .set({ availableAt: new Date(0) })
      .where(eq(ask.feature, "image.process.lift"));
    await drain();
    expect(
      (await jobs(id)).map(({ kind, state, lastError }) => ({
        kind,
        state,
        lastError,
      })),
    ).toEqual(
      expect.arrayContaining([
        { kind: "identify_image", state: "ready", lastError: null },
        { kind: "describe_image", state: "ready", lastError: null },
        {
          kind: "subject_lift",
          state: "failed",
          lastError: "device_unavailable",
        },
      ]),
    );
    expect(ports.describeImage.mock.calls[0]?.[1].funding).toBe(
      "openai_credit",
    );
  });

  it("does not fall through to paid while identification still runs on its approved route", async () => {
    const ports = syntheticImageProviders(hash, false);
    const id = await upload();
    const identify = (await jobs(id)).find(
      (job) => job.kind === "identify_image",
    );
    if (!identify?.askId) throw new Error("Missing identification Ask");
    const [queued] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, identify.askId));
    expect(queued).toMatchObject({
      state: "queued",
      attempts: 0,
      maxAttempts: 4,
    });
    await drain();
    expect(ports.identify).toHaveBeenCalledOnce();
    expect(ports.describeImage).not.toHaveBeenCalled();
    expect(
      (await jobs(id)).find((job) => job.id === identify.id),
    ).toMatchObject({
      state: "ready",
      askId: identify.askId,
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(answer)
        .where(eq(answer.askId, identify.askId)),
    ).toHaveLength(1);
    const [held] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.waitCause, "funding"));
    expect(held?.attempts).toBe(0);
    expect(held?.sentAt).toBeNull();
  });

  it.each(["apple_device", "subscriber_credit", "openai_credit"] as const)(
    "requires pricing when a lapsed %s description would spend credit",
    async (route) => {
      syntheticImageProviders(hash);
      const id = await upload();
      const { registry } = await productionKernel();
      const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
      expect(new Set(claims.map((claim) => claim.token)).size).toBe(2);
      const entry = (await jobs(id)).find(
        (job) => job.kind === "describe_image",
      );
      const claim = claims.find((candidate) => candidate.id === entry?.askId);
      if (!claim) throw new Error("Missing description claim");
      expect(await activateExternalAsk(ctx.db, claim, "kernel")).toBe(true);
      await markExternalAskSent(ctx.db, claim, route);
      // Retained sends can carry an old credit pin.
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "includedRoute"=${route} WHERE id=${claim.id}::uuid`,
      );
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE feature = 'image.process'`,
      );
      await expireAsks(ctx.db, registry);
      await getDb(ctx.db).execute(
        sql`UPDATE "Ask" SET "availableAt"=now() WHERE id=${claim.id}::uuid`,
      );
      await drain();
      const [held] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(held).toMatchObject({
        state: "unknown",
        includedRoute: null,
        cancelledAt: null,
        attempts: route === "apple_device" ? 1 : 0,
      });
      expect((await jobs(id)).find((job) => job.id === entry?.id)?.state).toBe(
        "pending",
      );
      expect(
        await getDb(ctx.db)
          .select()
          .from(answer)
          .where(eq(answer.askId, claim.id)),
      ).toHaveLength(0);
      const disposition = await readAskRetryWork(ctx.db, registry, undefined);
      expect(disposition.other).toContainEqual(
        expect.objectContaining({
          reconciler: imageProcessAsk.feature,
          workClass: "evidence_wait",
          firstGap: expect.stringContaining("retry price"),
        }),
      );
      await settleAskOutcome(
        ctx.db,
        registry,
        held!.inputHash,
        "retry",
        "member",
        true,
      );
      await drain();
      const [settled] = await getDb(ctx.db)
        .select()
        .from(ask)
        .where(eq(ask.id, claim.id));
      expect(settled).toMatchObject({ state: "answered", attempts: 0 });
      const analyses = await getDb(ctx.db)
        .select()
        .from(aiAnalysis)
        .where(eq(aiAnalysis.entityId, id));
      expect(
        analyses.filter((row) => row.feature === "image-description"),
      ).toHaveLength(1);
    },
  );
  it.skipIf(process.env.CUBBY_IMAGE_THROUGHPUT !== "1")(
    "measures synthetic identification throughput and publication latency",
    async () => {
      const ports = syntheticImageProviders(hash);
      const operation = ports.identify.getMockImplementation();
      if (!operation) throw new Error("Missing synthetic provider");
      let sent = 0;
      ports.identify.mockImplementation(async (...params) => {
        await new Promise((resolve) =>
          setTimeout(resolve, 20 + (sent++ % 4) * 15),
        );
        return operation(...params);
      });
      const complete = imageJobs.completeImageProcessingJob;
      const publishTimes: number[] = [];
      vi.spyOn(imageJobs, "completeImageProcessingJob").mockImplementation(
        async (...params) => {
          const start = performance.now();
          const result = await complete(...params);
          publishTimes.push(performance.now() - start);
          return result;
        },
      );
      const count = 500;
      for (let i = 0; i < count; i++) await upload();
      await getDb(ctx.db).execute(sql`
        UPDATE "Ask" SET "availableAt" = now() + interval '1 day'
        WHERE input->'input'->>'kind' = ${imageProcessingJobKind.enum.describe_image}`);
      const queries = vi.spyOn(pg.Client.prototype, "query");
      const start = performance.now();
      const { registry } = await productionKernel();
      let claimed = 0;
      while (claimed < count) {
        const batch = await runQueuedAsks(ctx.db, registry, 4);
        if (!batch) break;
        claimed += batch;
      }
      const elapsed = performance.now() - start;
      const { rows } = await getDb(ctx.db).execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM "ImageProcessingJob"
        WHERE kind = ${imageProcessingJobKind.enum.identify_image} AND state = ${imageProcessingJobState.enum.ready}`);
      const ready = rows[0]?.n ?? 0;
      const perMinute = (ready * 60_000) / elapsed;
      const p95 =
        publishTimes.sort((a, b) => a - b)[
          Math.ceil(publishTimes.length * 0.95) - 1
        ] ?? Infinity;
      console.info({
        ready,
        elapsed,
        identificationsPerMinute: perMinute,
        publishP95Ms: p95,
        statementsPerImage: queries.mock.calls.length / count,
      });
      expect(ready).toBe(count);
      expect(perMinute).toBeGreaterThanOrEqual(60);
      expect(p95).toBeLessThan(1_500);
    },
    120_000,
  );
});
