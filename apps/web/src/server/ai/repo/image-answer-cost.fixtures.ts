import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { answer } from "~/server/db/tables/field-provenance";
import { IMAGE_CLOUD_ASK_FEATURE } from "~/server/domains/image-processing/repo/processor-policy";

/** Retain synthetic metering in `Answer` for AI usage cost tests (ADR 0036). */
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
  const [job] = await getDb(db)
    .select()
    .from(imageProcessingJob)
    .where(eq(imageProcessingJob.id, parseEntityId("imageJob", input.jobId)));
  if (!job) throw new Error("Expected synthetic image receipt");
  const askId = job.askId ?? job.id;
  await getDb(db)
    .insert(answer)
    .values({
      inputHash: `synthetic-image-cost:${job.id}:${input.token}:${input.generation ?? 0}`,
      feature: IMAGE_CLOUD_ASK_FEATURE,
      producer: "image",
      promptVersion: "1",
      recordKey: `image:${job.imageId}`,
      askId,
      claimToken: input.token,
      output: {
        jobId: job.id,
        attemptId: input.token,
        completedAt: new Date().toISOString(),
        outcome: { kind: job.kind, status: "skipped", reason: "no_subject" },
      },
      costMicros: Math.round(input.chargedCost * 1_000_000),
      raw: JSON.stringify({
        standardCostMicros: Math.round(input.standardCost * 1_000_000),
        includesJobCost: input.includesJobCost ?? false,
      }),
    })
    .onConflictDoNothing();
}
