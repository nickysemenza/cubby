import { parseEntityId } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedImageExecutionReceipts } from "~/domains/image-processing/server/testing/image-execution.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { seedImageAnswerCost } from "~/server/ai/repo/image-answer-cost.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, imageProcessingJob } from "~/server/db/schema";
import {
  createImageFixture,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";

import { imageJobRepository } from "./repo";

describe("image job cost", () => {
  const ctx = withTestDb();

  async function seedJob(attempts: readonly string[]) {
    const image = await createImageFixture(
      ctx.db,
      `synthetic-job-cost-${crypto.randomUUID()}`,
    );
    const [job] = await insertEntityFixtures(
      ctx.db,
      imageProcessingJob,
      "imageJob",
      [
        {
          lane: "cloud",
          shortcode: generateShortcode("imageJob"),
          imageId: parseEntityId("image", image.id),
          kind: "describe_image",
          state: "ready",
          sourceContentHash: "a".repeat(64),
          processorRevision: 1,
        },
      ],
    );
    if (!job) throw new Error("fixture: image job not created");
    await seedImageExecutionReceipts(
      ctx.db,
      attempts.map((id, index) => ({ id, jobId: job.id, number: index + 1 })),
    );
    return job;
  }

  const insertCalls = async (
    calls: readonly { attempt: string; charged: number }[],
  ) => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values(
        calls.map(({ attempt, charged }) => ({
          runId,
          jobKind: "image_processing_attempt",
          jobId: attempt,
          feature: "synthetic-image",
          provider: "test",
          model: "test-model",
          operation: "describe",
          chargedCost: charged,
          standardCost: charged * 2,
          durationMs: 1,
        })),
      );
  };

  const costOf = async (job: Awaited<ReturnType<typeof seedJob>>) => {
    const { data } = await imageJobRepository.repository.scaffold.get(ctx.db, [
      job.shortcode,
    ]);
    return data.map(({ chargedCost, standardCost }) => ({
      chargedCost,
      standardCost,
    }));
  };

  it("sums every call of every attempt when no Answer holds the cost", async () => {
    const [first, second, other] = [0, 1, 2].map(() => crypto.randomUUID());
    const job = await seedJob([first!, second!]);
    await seedJob([other!]);
    await insertCalls([
      { attempt: first!, charged: 0.25 },
      { attempt: second!, charged: 0.5 },
      { attempt: second!, charged: 1 },
      { attempt: other!, charged: 8 },
    ]);
    expect(await costOf(job)).toEqual([
      { chargedCost: 1.75, standardCost: 3.5 },
    ]);
  });

  it("keeps an older job's Answer cost and never adds it to the calls it summed", async () => {
    const [rolledUp, retained] = [0, 1].map(() => crypto.randomUUID());
    const job = await seedJob([rolledUp!, retained!]);
    for (const [token, chargedCost] of [
      [rolledUp!, 0.25],
      [retained!, 0.5],
    ] as const)
      await seedImageAnswerCost(ctx.db, {
        jobId: job.id,
        token,
        chargedCost,
        standardCost: chargedCost * 2,
      });
    await insertCalls([{ attempt: retained!, charged: 0.5 }]);
    expect(await costOf(job)).toEqual([
      { chargedCost: 0.75, standardCost: 1.5 },
    ]);
  });

  it("reports zero when neither raw calls nor a saved answer record the cost", async () => {
    const job = await seedJob([crypto.randomUUID()]);
    expect(await costOf(job)).toEqual([{ chargedCost: 0, standardCost: 0 }]);
  });
});
