import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { ask } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

type ImageJob = typeof imageProcessingJob.$inferSelect;
type ImageAskJob = Pick<
  ImageJob,
  | "askId"
  | "attempts"
  | "id"
  | "imageId"
  | "kind"
  | "lane"
  | "processorRevision"
  | "runAt"
  | "runId"
  | "sourceContentHash"
>;

export async function queueImageAsk(
  db: Database,
  job: ImageAskJob,
  previousAskId?: string | null,
) {
  const queued = await fileImageAsk(db, job, previousAskId);
  if (!job.askId)
    await repositoryQueries(db)
      .update(imageProcessingJob)
      .set({ askId: queued.id })
      .where(eq(imageProcessingJob.id, job.id));
  return queued;
}

/** Claim callers attach the Ask together with the attempt and lease. */
export async function fileImageAsk(
  db: Database,
  job: ImageAskJob,
  previousAskId?: string | null,
  previousGeneration?: number | null,
) {
  const { deviceImageAsk, imageProcessAsk, imageLiftAsk } =
    await import("~/server/domains/image-processing/module");
  const { queueAsk } = await import("~/server/kernel/api");
  const kind =
    job.kind === "subject_lift"
      ? imageLiftAsk
      : job.lane === "device"
        ? deviceImageAsk
        : imageProcessAsk;
  if (job.askId) return { id: job.askId, kind };
  const q = repositoryQueries(db);
  const previous =
    previousAskId && previousGeneration === undefined
      ? await q.execute<{ generation: number }>(sql`
    SELECT (input->'input'->>'generation')::int AS generation
    FROM "Ask" WHERE id = ${previousAskId}::uuid`)
      : null;
  const input = {
    receiptId: job.id,
    imageId: job.imageId,
    sourceContentHash: job.sourceContentHash,
    processorRevision: job.processorRevision,
    kind: job.kind,
    generation:
      (previousGeneration ??
        previous?.rows[0]?.generation ??
        (previousAskId ? job.attempts : -1)) + 1,
  };
  const id = await queueAsk(
    db,
    kind,
    input,
    {
      runId: job.runId,
      records: [
        { entity: "image", id: job.imageId },
        { entity: "imageJob", id: job.id },
      ],
    },
    !previousAskId && job.attempts === 0 ? job.id : undefined,
  );
  await q
    .update(ask)
    .set({
      availableAt: sql`greatest(clock_timestamp(), ${job.runAt.toISOString()}::timestamp)`,
      waitCause: null,
    })
    .where(eq(ask.id, id));
  return { id, kind };
}

/** Device jobs retain their last Ask identity for replay and the next generation. */
export async function queueCloudImageAsk(
  db: Database,
  job: ImageJob,
  previousAskId?: string | null,
) {
  if (job.lane === "cloud") {
    await queueImageAsk(db, job, previousAskId);
  } else if (previousAskId) {
    await repositoryQueries(db)
      .update(imageProcessingJob)
      .set({ askId: previousAskId })
      .where(eq(imageProcessingJob.id, job.id));
  }
}
