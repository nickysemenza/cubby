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
import {
  and,
  eq,
  isNull,
  sql,
  type AnyColumn,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";

import { imageJobDisplayStateSql } from "~/domains/image-processing/server/repo/image-job-state";
import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy-rules";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  imageProcessingJob,
  ledgerParty,
  photoRunImage,
  run as runTable,
} from "~/server/db/schema";

/** A run that does not exist, or that this actor may not review; routes map it to 404. */
export class PhotoRunNotFoundError extends Error {
  constructor(runShortcode: string) {
    super(`Import run ${runShortcode} was not found`);
    this.name = "PhotoRunNotFoundError";
  }
}

const photoRunSelection = {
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

/**
 * Raw stored Run lookup by public shortcode. Callers own deleted-run checks,
 * read-action errors, capability guards, and purpose-specific parsing.
 */
export async function loadPhotoRunRow(db: Database, publicId: string) {
  const [row] = await getDb(db)
    .select(photoRunSelection)
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(eq(runTable.shortcode, runShortcode.parse(publicId)))
    .limit(1);
  return row ?? null;
}

export type PhotoRunRow = NonNullable<
  Awaited<ReturnType<typeof loadPhotoRunRow>>
>;

/** Parse a validated photo-inventory Run row after boundary checks succeed. */
export function parsePhotoRunRow(row: PhotoRunRow) {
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

/** Load a photo-inventory Run for write or progress callers, checking photo_commit capability. */
export async function loadPhotoRunForCommit(db: Database, publicId: string) {
  const row = await loadPhotoRunRow(db, publicId);
  if (!row) throw new PhotoRunNotFoundError(publicId);
  assertRunCapability(runPurpose.parse(row.purpose), "photo_commit");
  return parsePhotoRunRow(row);
}

/**
 * The one order every photo-run read uses: capture time, because grouping a
 * tag with its garment depends on the order the photos were taken. `position`
 * is only per-upload picker order — appending a batch to an open run restarts
 * it at 0 — so photos with tied or missing capture times fall back to the
 * order their uploads were finalized, then to `position` within one upload.
 * Undated photos sort last. A read that does not join `PhotoRunImage` passes
 * subqueries for both target columns.
 */
export const photoRunImageOrder = (
  target: { addedAt: AnyColumn | SQL; position: AnyColumn | SQL } = {
    addedAt: photoRunImage.createdAt,
    position: photoRunImage.position,
  },
) => [
  sql`${image.capturedAt} asc nulls last`,
  sql`${target.addedAt} asc nulls last`,
  sql`${target.position} asc nulls last`,
  sql`${image.createdAt} asc`,
  sql`${image.shortcode} asc`,
];

/** A current Apple or cloud result can release the description barrier. */
export const photoDescriptionReadySql = (
  imageExpr: SQLWrapper,
  sourceExpr: SQLWrapper,
) => sql<boolean>`EXISTS (
  SELECT 1 FROM "ImageProcessingJob" job
  WHERE job."imageId" = ${imageExpr} AND ${notDeleted("job")}
    AND job."kind" = ${imageProcessingJobKind.enum.describe_image}
    AND (job."supersededAt" IS NULL
      OR (job."processorRevision" = ${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}
        AND nullif(btrim(job."result"->'description'->>'description'), '') IS NOT NULL))
    AND job."sourceContentHash" = ${sourceExpr}
    AND job."state" = ${imageProcessingJobState.enum.ready}
)`;

export async function loadRunImageRows(db: Database, runId: RunId) {
  const q = getDb(db);
  const cloudDescription = q
    .select({ state: imageJobDisplayStateSql() })
    .from(imageProcessingJob)
    .where(
      and(
        // A successor must repair work retired by its predecessor.
        sql`${imageProcessingJob.lastError} IS DISTINCT FROM ${"requester_cancelled"}`,
        eq(imageProcessingJob.imageId, image.id),
        eq(imageProcessingJob.sourceContentHash, image.sha256),
        eq(imageProcessingJob.kind, imageProcessingJobKind.enum.describe_image),
        isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
    );
  const rows = await q
    .select({
      imageId: image.id,
      shortcode: image.shortcode,
      sha256: image.sha256,
      imageDeletedAt: image.deletedAt,
      diff: photoRunImage.commitReceipt,
      cloudDescribe: sql<ImageProcessingJobState | null>`(${cloudDescription})`,
      descriptionReady: photoDescriptionReadySql(image.id, image.sha256),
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
  return rows.map((row) => ({
    ...row,
    imageId: imageId.parse(row.imageId),
  }));
}

export type RunImage = Awaited<ReturnType<typeof loadRunImageRows>>[number];
