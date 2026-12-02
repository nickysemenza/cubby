import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { ask } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";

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
      availableAt:
        job.kind === "subject_lift"
          ? sql`clock_timestamp() + interval '24 hours'`
          : sql`greatest(clock_timestamp(), ${job.runAt.toISOString()}::timestamp)`,
      waitCause:
        job.kind === "subject_lift" ? kernelWaitCause.enum.device : null,
    })
    .where(eq(ask.id, id));
  return { id, kind };
}

/** Only park an Ask that has not crossed the send fence. */
export async function parkStoppedImageAsk(
  db: Database,
  id: string,
  token: string,
) {
  await repositoryTransactionDatabase(db, async (tx) => {
    const stopped = await readAutomaticAiStop(tx, true);
    await repositoryQueries(tx).execute(sql`
    UPDATE "Ask" SET "waitCause" = CASE WHEN ${Boolean(stopped)} THEN ${kernelWaitCause.enum.stopped} ELSE "waitCause" END, executor = NULL,
      "claimToken" = NULL, "claimDeadline" = NULL
    WHERE id = ${id}::uuid AND "claimToken" = ${token}::uuid AND "sentAt" IS NULL`);
  });
}
