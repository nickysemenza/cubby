import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { ImageStatus } from "@cubby/schemas/image";
import {
  imageCutoutEligibility,
  imageProcessingJobState,
  type ImageProcessingJobKind,
} from "@cubby/schemas/image-processing";
import { imageProcessingMaintenanceCounts } from "@cubby/schemas/maintenance";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  imageDerivative,
  imageProcessingJob,
} from "~/server/db/image-processing-schema";
import {
  imageProcessingLane,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/server/domains/image-processing/repo/processor-policy";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { pausedImageAdmission } from "./device-backlog";
import { queueNewImageAsks } from "./image-asks";
import { imageJobDisplayStateSql } from "./image-job-state";
import {
  createImageProcessingSubmission,
  attachSubmissionJobs,
} from "./image-processing-history";
import { ringImageProcessingCompanionsAfterCommit } from "./image-processing-ring";

const JOB = imageProcessingJobState.enum;
const ALL_IMAGE_PROCESSING_KINDS: readonly ImageProcessingJobKind[] = [
  "describe_image",
  "identify_image",
  "subject_lift",
];
const REVISION_BY_KIND = {
  describe_image: IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  identify_image: IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
  subject_lift: IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} satisfies Record<ImageProcessingJobKind, number>;

export async function imageProcessingMaintenanceSummary(db: Database) {
  const counts = async (
    kind: "describe_image" | "subject_lift",
    revision: number,
  ) => {
    const result = await getDb(db).execute(
      sql`
      WITH current_images AS (
        SELECT i.id,
          CASE WHEN j.id IS NULL THEN NULL ELSE ${imageJobDisplayStateSql("j")} END AS state,
          j.result
        FROM "Image" i
        LEFT JOIN "ImageProcessingJob" j ON j."imageId" = i.id AND ${notDeleted("j")}
          AND j.kind = ${kind} AND j."sourceContentHash" = i.sha256 AND j."processorRevision" = ${revision}
        WHERE ${notDeleted("i")} AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 IS NOT NULL
          AND i."contentType" LIKE 'image/%'
      )
      SELECT count(*) FILTER (WHERE state = ${JOB.ready})::int AS current,
        count(*) FILTER (WHERE state IN (${JOB.pending}, ${JOB.leased}))::int AS pending,
        count(*) FILTER (WHERE state = ${JOB.waiting_for_device})::int AS waiting,
        count(*) FILTER (WHERE state = ${JOB.skipped})::int AS skipped,
        count(*) FILTER (WHERE state = ${JOB.failed})::int AS failed,
        count(*) FILTER (WHERE result->'description'->>'cutoutEligibility' = ${imageCutoutEligibility.enum.review})::int AS "reviewNeeded",
        count(*) FILTER (WHERE state IS NULL)::int AS remaining
      FROM current_images
    `,
      "objects",
    );
    return imageProcessingMaintenanceCounts.parse(result[0]);
  };
  const [description, cutout] = await Promise.all([
    counts("describe_image", IMAGE_DESCRIPTION_PROCESSOR_REVISION),
    counts("subject_lift", IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION),
  ]);
  return { description, cutout };
}

type ImageProcessingBacklogCursor = { createdAt: string; id: string };

/** Lock a stable page of sources, then read the job identities in a fresh
 * statement. A concurrent submission holds the same image lock. */
export async function backfillImageProcessing(
  db: Database,
  input: {
    batchSize: number;
    kinds?: readonly ImageProcessingJobKind[];
    after?: ImageProcessingBacklogCursor | null;
    runId?: RunId;
  },
) {
  const paused = await pausedImageAdmission(db);
  const pausedLanes = new Set(paused.map((row) => row.lane));
  const processors = [
    ...new Set(input.kinds ?? ALL_IMAGE_PROCESSING_KINDS),
  ].flatMap((kind) =>
    (kind === "describe_image"
      ? [REVISION_BY_KIND[kind], IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION]
      : [REVISION_BY_KIND[kind]]
    ).map((processorRevision) => ({ kind, processorRevision })),
  );
  const eligible = (
    processor: (typeof processors)[number],
    contentType: string,
  ) =>
    // AVIF descriptions need both the device normalization and the cloud call.
    !pausedLanes.has(imageProcessingLane({ ...processor, contentType })) &&
    !pausedLanes.has(imageProcessingLane({ ...processor, contentType: null }));
  const missing = processors.flatMap((processor) => {
    const avif = eligible(processor, "image/avif");
    const other = eligible(processor, "image/jpeg");
    if (!avif && !other) return [];
    const source =
      avif === other
        ? sql`true`
        : avif
          ? sql`i."contentType" = ${"image/avif"}`
          : sql`i."contentType" <> ${"image/avif"}`;
    // includes-deleted: a retained job owns its unique source identity after soft deletion.
    return [
      sql`(${source} AND NOT EXISTS (SELECT 1 FROM "ImageProcessingJob" j
      WHERE j."imageId" = i.id AND j."sourceContentHash" = i.sha256
      AND j.kind = ${processor.kind} AND j."processorRevision" = ${processor.processorRevision}))`,
    ];
  });
  if (!missing.length) return { scheduled: 0, next: null, paused };
  return withTransactionDatabase(db, async (tx) => {
    const q = getDb(tx);
    const after = input.after;
    const sources = z
      .array(
        z.object({
          id: z.uuid().transform((id) => parseEntityId("image", id)),
          sha256: z.string(),
          contentType: z.string(),
          createdAt: z.string(),
        }),
      )
      .parse(
        await q.execute(
          sql`
      SELECT i.id, i.sha256, i."contentType", i."createdAt"::text AS "createdAt"
      FROM "Image" i WHERE ${notDeleted("i")} AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 IS NOT NULL
        AND i."contentType" LIKE 'image/%' AND (${sql.join(missing, sql` OR `)})
        ${after ? sql`AND (i."createdAt",i.id) > (${after.createdAt}::timestamp, ${after.id}::uuid)` : sql``}
      ORDER BY i."createdAt", i.id LIMIT ${input.batchSize} FOR UPDATE OF i`,
          "objects",
        ),
      );
    if (!sources.length) return { scheduled: 0, next: null, paused };
    const ids = sources.map((source) => source.id);
    const existing = await q
      .select()
      .from(imageProcessingJob)
      .where(inArray(imageProcessingJob.imageId, ids));
    const requested = sources.flatMap((source) =>
      processors
        .filter((processor) => eligible(processor, source.contentType))
        .map((processor) => ({
          ...processor,
          imageId: source.id,
          sourceContentHash: source.sha256,
          lane: imageProcessingLane({
            ...processor,
            contentType: source.contentType,
          }),
        })),
    );
    const identity = (
      job: Pick<
        (typeof requested)[number],
        "kind" | "processorRevision" | "imageId" | "sourceContentHash"
      >,
    ) =>
      JSON.stringify([
        job.imageId,
        job.sourceContentHash,
        job.kind,
        job.processorRevision,
      ]);
    const known = new Map(existing.map((job) => [identity(job), job]));
    const fresh = requested.filter((job) => !known.has(identity(job)));
    const lifts = fresh.filter((job) => job.kind === "subject_lift");
    const derivatives = new Map<string, string>();
    if (lifts.length) {
      await q
        .insert(imageDerivative)
        .values(
          lifts.map((job) => ({
            imageId: job.imageId,
            sourceContentHash: job.sourceContentHash,
            processorRevision: job.processorRevision,
            purpose: "transparent" as const,
            status: "pending" as const,
            key: `pending/${crypto.randomUUID()}.png`,
          })),
        )
        .onConflictDoNothing();
      for (const derivative of await q
        .select()
        .from(imageDerivative)
        .where(
          inArray(
            imageDerivative.imageId,
            lifts.map((job) => job.imageId),
          ),
        ))
        if (
          derivative.purpose === "transparent" &&
          derivative.processorRevision === IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION
        )
          derivatives.set(
            derivative.imageId + derivative.sourceContentHash,
            derivative.id,
          );
    }
    const reused = requested.flatMap((job) => known.get(identity(job)) ?? []);
    const submission = fresh.length
      ? await createImageProcessingSubmission(tx)
      : null;
    const created = await insertManyWithShortcode(
      tx,
      "imageJob",
      fresh.map((job) => {
        const id = parseEntityId("imageJob", crypto.randomUUID());
        return {
          ...job,
          id,
          askId: id,
          runId: input.runId,
          state: "pending",
          runAt: new Date(),
          derivativeId:
            job.kind === "subject_lift"
              ? derivatives.get(job.imageId + job.sourceContentHash)
              : null,
          submissionId: submission?.id,
        };
      }),
    );
    await queueNewImageAsks(tx, created);
    const jobs = [...created, ...reused];
    if (submission)
      await attachSubmissionJobs(
        tx,
        submission.id,
        jobs.map((job) => job.id),
        reused.map((job) => job.id),
      );
    if (created.some((job) => job.lane === "device"))
      await ringImageProcessingCompanionsAfterCommit(tx);
    const last = sources.at(-1)!;
    return {
      scheduled: new Set(created.map((job) => job.imageId)).size,
      next:
        sources.length === input.batchSize
          ? { id: last.id, createdAt: last.createdAt }
          : null,
      paused,
    };
  });
}
