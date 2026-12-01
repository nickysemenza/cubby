import {
  imageProcessingJobState,
  type ImageProcessingJobKind,
} from "@cubby/schemas/image-processing";
import { recordScopeKey } from "@cubby/schemas/kernel/capability";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { ask, askScope, kernelPass } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { ImageExecutionResult } from "~/server/domains/image-processing/module";
import type { AskKind } from "~/server/kernel/api";
import { askEnvelope, inputHashOf } from "~/server/kernel/envelope";
import { isoText } from "~/server/kernel/sql-time";
import { PASS_WAITER, RECORD_WAITER, RUN_WAITER } from "~/server/kernel/vocab";
import { wakeAfterCommit } from "~/server/kernel/wake";

type ImageJob = typeof imageProcessingJob.$inferSelect;
const askInput = (job: ImageJob) => ({
  receiptId: job.id,
  imageId: job.imageId,
  sourceContentHash: job.sourceContentHash,
  processorRevision: job.processorRevision,
  kind: job.kind,
  generation: job.attempts,
});

/** First-generation jobs are new in this transaction: no prior Answer, retry,
 * Pass or waiter can exist for their fresh receipt ids. */
export async function queueNewImageAsks(
  db: Database,
  jobs: readonly ImageJob[],
) {
  if (!jobs.length) return;
  const q = repositoryQueries(db);
  const { deviceImageAsk, cloudImageAsk } =
    await import("~/server/domains/image-processing/module");
  await q.insert(ask).values(
    await Promise.all(
      jobs.map(async (job) => {
        const kind = job.lane === "device" ? deviceImageAsk : cloudImageAsk;
        const input = askEnvelope(kind, askInput(job));
        return {
          id: job.id,
          input,
          inputHash: await inputHashOf(input),
          feature: kind.feature,
          producer: kind.producer,
          promptVersion: kind.promptVersion,
          maxAttempts: kind.maxAttempts,
          executor: "external",
        };
      }),
    ),
  );
  await q.insert(askScope).values(
    jobs.flatMap((job) => [
      {
        askId: job.id,
        scopeKind: RECORD_WAITER,
        scopeKey: recordScopeKey("image", job.imageId),
        runId: job.runId,
      },
      {
        askId: job.id,
        scopeKind: RECORD_WAITER,
        scopeKey: recordScopeKey("imageJob", job.id),
        runId: null,
      },
      ...(job.runId
        ? [
            {
              askId: job.id,
              scopeKind: RUN_WAITER,
              scopeKey: job.runId,
              runId: job.runId,
            },
          ]
        : []),
      ...(job.lane === "cloud"
        ? [
            {
              askId: job.id,
              scopeKind: PASS_WAITER,
              scopeKey: `image.cloud:${job.id}`,
              runId: null,
            },
          ]
        : []),
    ]),
  );
  const cloud = jobs.filter((job) => job.lane === "cloud");
  if (cloud.length) {
    await q.insert(kernelPass).values(
      cloud.map((job) => ({
        name: "image.cloud",
        key: job.id,
        cursor: { jobId: job.id, askId: job.id },
        runId: job.runId,
        availableAt: job.runAt,
      })),
    );
    await wakeAfterCommit(db);
  }
}

/** The request receipt and Ask share their initial identity, which the device wire exposes. */
export async function queueImageAsk(
  db: Database,
  job: typeof imageProcessingJob.$inferSelect,
): Promise<{
  id: string;
  kind: AskKind<
    {
      receiptId: string;
      imageId: string;
      sourceContentHash: string;
      processorRevision: number;
      kind: ImageProcessingJobKind;
      generation: number;
    },
    ImageExecutionResult
  >;
}> {
  const { deviceImageAsk, cloudImageAsk } =
    await import("~/server/domains/image-processing/module");
  const { queueAsk } = await import("~/server/kernel/api");
  const kind = job.lane === "device" ? deviceImageAsk : cloudImageAsk;
  if (job.askId) return { id: job.askId, kind };
  const id = await queueAsk(
    db,
    kind,
    askInput(job),
    { runId: job.runId, record: { entity: "image", id: job.imageId } },
    job.attempts === 0 ? job.id : undefined,
  );
  await queueAsk(db, kind, askInput(job), {
    record: { entity: "imageJob", id: job.id },
  });
  await repositoryQueries(db)
    .update(imageProcessingJob)
    .set({ askId: id })
    .where(eq(imageProcessingJob.id, job.id));
  if (job.lane === "cloud") {
    await queueAsk(db, kind, askInput(job), {
      pass: { name: "image.cloud", key: id },
    });
    const { startPass } = await import("~/server/kernel/api");
    await startPass(db, "image.cloud", {
      key: id,
      cursor: { jobId: job.id, askId: id },
      runId: job.runId,
      availableAt: job.runAt,
    });
  }
  return { id, kind };
}

export async function cloudAskPassState(
  db: Database,
  jobId: string,
  askId: string,
): Promise<
  { kind: "done" | "due" } | { kind: "waiting"; until: Date } | undefined
> {
  const sent = sql`a.state = ${askState.enum.sent}`;
  const result = await repositoryQueries(db).execute<{
    done: boolean;
    unknown: boolean;
    sent: boolean;
    included: boolean;
    exhausted: boolean;
    deadline: string | null;
  }>(sql`
    SELECT a.state = ${askState.enum.answered} OR a."cancelledAt" IS NOT NULL
      OR j."askId" IS DISTINCT FROM a.id
      OR j.state IN (${imageProcessingJobState.enum.ready}, ${imageProcessingJobState.enum.skipped}, ${imageProcessingJobState.enum.failed}) AS done,
      a.state = ${askState.enum.unknown} AS unknown,
      ${sent} AS sent,
      (a."includedRoute" IS NOT NULL OR j.kind = ${"identify_image"}) AS included,
      a.attempts + (a.state <> ${askState.enum.queued})::int >= a."maxAttempts" AS exhausted,
      ${isoText(sql`CASE WHEN ${sent} THEN a."claimDeadline"
        ELSE greatest(a."availableAt", coalesce(j."leaseUntil", j."runAt")) END`)} AS deadline
    FROM "Ask" a
    LEFT JOIN "ImageProcessingJob" j ON j.id = ${jobId}::uuid
    WHERE a.id = ${askId}::uuid
  `);
  const state = result.rows[0];
  if (!state) return undefined;
  if (state.done) return { kind: "done" };
  const now = Date.now();
  // Exhaustion and uncertain paid sends wait for settlement or an explicit retry.
  const deadline = state.deadline ? new Date(state.deadline) : null;
  if (
    state.exhausted ||
    (!state.included &&
      (state.unknown ||
        (state.sent && (!deadline || deadline.getTime() <= now))))
  )
    return { kind: "waiting", until: new Date(now + 3_600_000) };
  if (deadline && deadline.getTime() > now)
    return { kind: "waiting", until: deadline };
  return { kind: "due" };
}

/** A held Pass must observe a wake even if it is about to publish a later deadline. */
export async function bringCloudImagePassesForward(
  db: Database,
  ids: readonly string[],
  fundingReset = false,
) {
  if (!ids.length) return;
  await repositoryQueries(db).execute(sql`
    UPDATE "Pass" SET "availableAt" = least("availableAt", now()), "waitCause" = NULL,
      "wakeVersion" = "wakeVersion" + 1, "updatedAt" = now()
    WHERE name = ${"image.cloud"} AND key = ANY(${textArrayParam(ids)})
      AND "doneAt" IS NULL AND "cancelledAt" IS NULL
      AND ("claimToken" IS NOT NULL OR ("availableAt" > now()
        AND (${fundingReset} OR "waitCause" IS DISTINCT FROM ${kernelWaitCause.enum.funding})))`);
}
