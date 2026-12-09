import { imageIdentificationResult } from "@cubby/schemas/image-identification";
import {
  imageProcessingJobKind,
  imageProcessingTerminalResult,
} from "@cubby/schemas/image-processing";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { IMAGE_CLOUD_ASK_FEATURE } from "~/server/domains/image-processing/repo/processor-policy";
import { defineAsk } from "~/server/kernel/declare";

/**
 * The retired cloud image Ask, declared only so this fixture can seed the
 * historical `Ask`/`Answer` metering `ai-usage.ts` still reads. Commit 7 of
 * ADR 0036 deletes both with `server/kernel/`.
 */
const cloudImageAsk = defineAsk({
  feature: IMAGE_CLOUD_ASK_FEATURE,
  producer: "image",
  gateLane: "media",
  promptVersion: "1",
  input: z.object({
    receiptId: z.uuid(),
    imageId: z.uuid(),
    sourceContentHash: z.string(),
    processorRevision: z.number(),
    kind: imageProcessingJobKind,
    generation: z.number(),
  }),
  output: imageProcessingTerminalResult.extend({
    outcome: z.union([
      imageProcessingTerminalResult.shape.outcome,
      z.object({
        kind: z.literal("identify_image"),
        status: z.literal("completed"),
        identification: imageIdentificationResult,
      }),
    ]),
  }),
  policy: { outputRevision: "1" },
  maxAttempts: 5,
  label: "a cloud image result",
});

/** Retain synthetic metering through the real external Ask settlement boundary. */
export async function seedImageAnswerCost(
  db: Database,
  input: {
    jobId: string;
    token: string;
    chargedCost: number;
    standardCost: number;
    generation?: number;
    includesJobCost?: boolean;
  },
): Promise<void> {
  const { parseEntityId } = await import("@cubby/schemas/identifiers");
  const { queueAsk, claimExternalAsk, settleExternalAsk } =
    await import("~/server/kernel/api");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const [job] = await getDb(db)
    .select()
    .from(imageProcessingJob)
    .where(eq(imageProcessingJob.id, parseEntityId("imageJob", input.jobId)));
  if (!job) throw new Error("Expected synthetic image receipt");
  const id = await queueAsk(db, cloudImageAsk, {
    receiptId: job.id,
    imageId: job.imageId,
    sourceContentHash: job.sourceContentHash,
    processorRevision: job.processorRevision,
    kind: job.kind,
    generation: input.generation ?? 0,
  });
  const claim = await claimExternalAsk(db, cloudImageAsk, {
    id,
    executor: "synthetic-meter",
    leaseMs: 60000,
  });
  if (!claim) throw new Error("Expected synthetic meter claim");
  // The historical meter names its original token, so the receipt remains joinable.
  await getDb(db).execute(
    sql`UPDATE "Ask" SET "claimToken"=${input.token}::uuid WHERE id=${id}::uuid`,
  );
  await settleExternalAsk(
    db,
    (await productionKernel()).registry,
    cloudImageAsk,
    { ...claim, token: input.token },
    {
      output: {
        jobId: parseEntityId("imageJob", id),
        attemptId: input.token,
        completedAt: new Date().toISOString(),
        outcome: { kind: job.kind, status: "skipped", reason: "no_subject" },
      },
      costMicros: Math.round(input.chargedCost * 1000000),
      raw: JSON.stringify({
        standardCostMicros: Math.round(input.standardCost * 1000000),
        includesJobCost: input.includesJobCost ?? false,
      }),
    },
    { validate: async () => true, evidence: async () => [] },
  );
}
