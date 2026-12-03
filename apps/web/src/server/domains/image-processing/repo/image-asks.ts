import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { ask } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

type ImageJob = typeof imageProcessingJob.$inferSelect;

export async function queueImageAsk(
  db: Database,
  job: ImageJob,
  previousAskId?: string | null,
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
  const previous = previousAskId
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
      (previous?.rows[0]?.generation ?? (previousAskId ? job.attempts : -1)) +
      1,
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
  await queueAsk(db, kind, input, {
    record: { entity: "imageJob", id: job.id },
  });
  await q
    .update(imageProcessingJob)
    .set({ askId: id })
    .where(eq(imageProcessingJob.id, job.id));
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
