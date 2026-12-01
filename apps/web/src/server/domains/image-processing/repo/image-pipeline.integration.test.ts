import { parseEntityId } from "@cubby/schemas/identifiers";
import { imageIdentificationResult } from "@cubby/schemas/image-identification";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as funding from "~/server/ai/funding";
import { getDb } from "~/server/db/helpers/core";
import { ask } from "~/server/db/kernel-schema";
import { aiAnalysis, imageProcessingJob } from "~/server/db/schema";
import { imageProcessAsk } from "~/server/domains/image-processing/module";
import * as imageJobs from "~/server/domains/image-processing/repo/image-processing";
import { createUploadedImageRecord } from "~/server/domains/image/repo/image";
import * as descriptions from "~/server/domains/image/service/image-description.service";
import * as identification from "~/server/domains/image/service/image-identification.service";
import {
  resumeAutomaticAi,
  stopAutomaticAi,
} from "~/server/domains/run/repo/automatic-ai-stop";
import {
  activateExternalAsk,
  expireAsks,
  markExternalAskSent,
  runQueuedAsks,
} from "~/server/kernel/ask";
import { claimAsks } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
import { recordWorkflowSend } from "~/server/workflows/runs/execution";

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

  function syntheticProviders(creditUsable = true) {
    const read = funding.readAiFundingStatus;
    vi.spyOn(funding, "readAiFundingStatus").mockImplementation(
      async (...args) => {
        const status = await read(...args);
        return {
          ...status,
          openaiCredit: {
            ...status.openaiCredit,
            availability: {
              ...status.openaiCredit.availability,
              usable: creditUsable,
            },
          },
          credit: {
            ...status.credit,
            availability: { ...status.credit.availability, usable: false },
          },
          plan: {
            ...status.plan,
            availability: { ...status.plan.availability, usable: false },
          },
          paid: {
            ...status.paid,
            availability: { ...status.paid.availability, usable: true },
          },
        };
      },
    );
    const identify = vi
      .spyOn(identification, "identifyOriginalImage")
      .mockImplementation(async () => {
        await recordWorkflowSend();
        return {
          fingerprint: JSON.stringify({ sourceContentHash: hash }),
          cached: false,
          result: imageIdentificationResult.parse({
            subject: "single_object",
            category: null,
            outcome: "no_candidates",
            candidates: [],
            considered: 0,
            truncated: false,
          }),
        };
      });
    const describeImage = vi
      .spyOn(descriptions, "describeOriginalImage")
      .mockImplementation(async () => {
        await recordWorkflowSend();
        return {
          result: {
            description: "A synthetic object.",
            claims: [],
            cutoutEligibility: "eligible",
          },
          cached: false,
          fingerprint: JSON.stringify({ sourceContentHash: hash }),
          model: "gpt-6-luna",
        };
      });
    return { identify, describeImage };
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
    const ports = syntheticProviders();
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
    const ports = syntheticProviders(false);
    await upload();
    await drain();
    expect(ports.identify).toHaveBeenCalledOnce();
    expect(ports.describeImage).not.toHaveBeenCalled();
    const [held] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.waitCause, "funding"));
    expect(held?.attempts).toBe(0);
    expect(held?.sentAt).toBeNull();
  });

  it("reclaims a lapsed included send and retains one result", async () => {
    syntheticProviders();
    const id = await upload();
    const { registry } = await productionKernel();
    const claims = await claimAsks(ctx.db, [imageProcessAsk], 2);
    expect(new Set(claims.map((claim) => claim.token)).size).toBe(2);
    const entry = (await jobs(id)).find((job) => job.kind === "describe_image");
    const claim = claims.find((candidate) => candidate.id === entry?.askId);
    if (!claim) throw new Error("Missing description claim");
    expect(await activateExternalAsk(ctx.db, claim, "kernel")).toBe(true);
    await markExternalAskSent(ctx.db, claim, "subscriber_credit");
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE feature = 'image.process'`,
    );
    await expireAsks(ctx.db, registry);
    await drain();
    await drain();
    const [settled] = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.id, claim.id));
    expect(settled).toMatchObject({ state: "answered", attempts: 1 });
    const analyses = await getDb(ctx.db)
      .select()
      .from(aiAnalysis)
      .where(eq(aiAnalysis.entityId, id));
    expect(
      analyses.filter((row) => row.feature === "image-description"),
    ).toHaveLength(1);
  });
  it.skipIf(process.env.CUBBY_IMAGE_THROUGHPUT !== "1")(
    "measures synthetic identification throughput and publication latency",
    async () => {
      const ports = syntheticProviders();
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
