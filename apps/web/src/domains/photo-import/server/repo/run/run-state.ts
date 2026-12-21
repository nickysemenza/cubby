import {
  imageId,
  ledgerPartyShortcode,
  runShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
  type ImageProcessingJobState,
} from "@cubby/schemas/image-processing";
import { storedPhotoRunInput } from "@cubby/schemas/photo-import-run";
import { runPurpose, runStatus } from "@cubby/schemas/purchase-import";
import { PHOTO_RUN_IMAGE_LIMIT } from "@cubby/schemas/values/client-constants";
import { and, desc, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import { imageJobDisplayStateSql } from "~/domains/image-processing/server/repo/image-job-state";
import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { photoRunImageOrder } from "~/domains/photo-import/server/repo/photo-import";
import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  imageProcessingJob,
  ledgerParty,
  photoRunImage,
  run as runTable,
  runOperation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

/** A run that does not exist, or that this actor may not review; routes map it to 404. */
export class PhotoRunNotFoundError extends Error {
  constructor(runShortcode: string) {
    super(`Import run ${runShortcode} was not found`);
    this.name = "PhotoRunNotFoundError";
  }
}

const runSelection = {
  id: runTable.id,
  shortcode: runTable.shortcode,
  purpose: runTable.purpose,
  status: runTable.status,
  notes: runTable.notes,
  updatedAt: runTable.updatedAt,
  deletedAt: runTable.deletedAt,
  ledgerPartyShortcode: ledgerParty.shortcode,
  input: runTable.input,
  actorUserId: runTable.actorUserId,
  dispatchEventId: runTable.dispatchEventId,
  dispatchError: runTable.dispatchError,
  liveProgress: runTable.liveProgress,
  retiredAt: runTable.retiredAt,
};

export async function loadPhotoRun(
  db: Database,
  publicId: string,
  readAction?: "run_context" | "proposals",
) {
  const [row] = await getDb(db)
    .select(runSelection)
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(eq(runTable.shortcode, runShortcode.parse(publicId)))
    .limit(1);
  if (readAction && (!row || row.deletedAt !== null))
    throw createAppError(
      "RUN_NOT_FOUND",
      `Photo-inventory run ${publicId} was not found`,
    );
  if (!row) throw new PhotoRunNotFoundError(publicId);
  const purpose = runPurpose.parse(row.purpose);
  if (readAction && purpose !== "photo_inventory") {
    const context =
      purpose === "purchase_repair" ? "run_read.repair_context or " : "";
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      `run_read.${readAction} only supports photo_inventory Runs (got ${purpose}). Use ${context}run_read.work_snapshot instead.`,
    );
  }
  assertRunCapability(purpose, "photo_commit");
  return {
    ...row,
    shortcode: runShortcode.parse(row.shortcode),
    status: runStatus.parse(row.status),
    ledgerPartyId: row.ledgerPartyShortcode
      ? ledgerPartyShortcode.parse(row.ledgerPartyShortcode)
      : null,
    input: storedPhotoRunInput.parse(row.input ?? null),
  };
}

export type LoadedRun = Awaited<ReturnType<typeof loadPhotoRun>>;

/** A current Apple or cloud result can release the description barrier. */
const photoDescriptionReady = (
  image: SQLWrapper,
  source: SQLWrapper,
) => sql<boolean>`EXISTS (
  SELECT 1 FROM "ImageProcessingJob" job
  WHERE job."imageId" = ${image} AND ${notDeleted("job")}
    AND job."kind" = ${imageProcessingJobKind.enum.describe_image}
    AND (job."supersededAt" IS NULL
      OR (job."processorRevision" = ${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}
        AND nullif(btrim(job."result"->'description'->>'description'), '') IS NOT NULL))
    AND job."sourceContentHash" = ${source}
    AND job."state" = ${imageProcessingJobState.enum.ready}
)`;

export async function loadRunImages(db: Database, runId: RunId) {
  const q = getDb(db);
  const cloudDescription = q
    .select({ state: imageJobDisplayStateSql() })
    .from(imageProcessingJob)
    .where(
      and(
        eq(imageProcessingJob.imageId, image.id),
        eq(imageProcessingJob.sourceContentHash, image.sha256),
        eq(imageProcessingJob.kind, imageProcessingJobKind.enum.describe_image),
        isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
    )
    .orderBy(desc(imageProcessingJob.processorRevision))
    .limit(1);
  const rows = await q
    .select({
      imageId: image.id,
      shortcode: image.shortcode,
      sha256: image.sha256,
      imageDeletedAt: image.deletedAt,
      diff: photoRunImage.commitReceipt,
      cloudDescribe: sql<ImageProcessingJobState | null>`(${cloudDescription})`,
      descriptionReady: photoDescriptionReady(image.id, image.sha256),
      position: photoRunImage.position,
      capturedAt: image.capturedAt,
      capturedAtOffsetMinutes: image.capturedAtOffsetMinutes,
      state: photoRunImage.state,
      skipReason: photoRunImage.skipReason,
      deviceWorkState: photoRunImage.deviceWorkState,
      deviceWorkError: photoRunImage.deviceWorkError,
      deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
    })
    .from(photoRunImage)
    .innerJoin(image, eq(image.id, photoRunImage.imageId))
    .where(eq(photoRunImage.runId, runId))
    .orderBy(...photoRunImageOrder())
    .limit(PHOTO_RUN_IMAGE_LIMIT);
  const ordered = rows.map((row) => ({
    ...row,
    imageId: imageId.parse(row.imageId),
  }));
  const byCode = new Map(ordered.map((entry) => [entry.shortcode, entry]));
  const byId = new Map(ordered.map((entry) => [entry.imageId, entry]));
  return { byCode, byId, ordered };
}

export type PhotoRunImageRoster = Awaited<ReturnType<typeof loadRunImages>>;
export type RunImage = PhotoRunImageRoster["ordered"][number];

/** Review retains compatibility with legacy targets that have no cloud job. */
export const photoReviewDescriptionBlocked = (image: RunImage) =>
  !image.descriptionReady &&
  image.cloudDescribe !== null &&
  image.cloudDescribe !== imageProcessingJobState.enum.skipped;

const offeredPage = z.object({
  claim: z.string(),
  generation: z.string(),
  images: z.array(z.string()),
  boundary: z
    .object({ groupKey: z.string(), updatedAt: z.string() })
    .nullable(),
});
const kind = "offered_photo_page";

/** Only the byte-bounded first remaining page can authorize a write. */
export async function recordOfferedPhotoPage(
  db: Database,
  runId: RunId,
  generation: string,
  page: {
    runId: string;
    images: { id: string }[];
    boundaryGroup: { groupKey: string; updatedAt: string } | null;
  },
) {
  await withTransactionDatabase(db, async (database) => {
    const q = getDb(database);
    const [owner] = await q
      .select()
      .from(runTable)
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.shortcode, page.runId),
          eq(runTable.status, "running"),
        ),
      )
      .for("no key update");
    if (owner?.dispatchEventId !== generation)
      throw new Error("The photo claim generation has changed.");
    const [claim] = await q
      .select({ id: runOperation.id, result: runOperation.result })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.kind, "claim_next_work"),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
      .limit(1);
    if (
      !claim ||
      !z.object({ kind: z.literal("photo_inventory") }).safeParse(claim.result)
        .success
    )
      return;
    const result = offeredPage.parse({
      claim: claim.id,
      generation: owner.dispatchEventId,
      images: page.images.map((row) => row.id),
      boundary: page.boundaryGroup,
    });
    await insertOperation(q, {
      runId,
      operationId: crypto.randomUUID(),
      kind,
      inputFingerprint: claim.id,
      result,
      state: "completed",
    });
  });
}

export async function readOfferedPhotoPage(
  db: Database,
  runId: RunId,
  claim: string,
  generation: string,
) {
  const [row] = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, kind),
        eq(runOperation.inputFingerprint, claim),
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(1);
  const result = offeredPage.safeParse(row?.result).data;
  return result?.generation === generation ? result : null;
}
