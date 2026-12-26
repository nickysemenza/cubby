// The read side of a photo Run's lifecycle. Kept apart from advancing it so
// run progress can use it without an import cycle through Run control.
import {
  parseShortcodeFor,
  type runShortcode,
  type ImageId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { ImageProcessingJobState } from "@cubby/schemas/image-processing";
import type {
  PhotoInventoryRunInput,
  PhotoRunLifecycle,
  PhotoRunLifecyclePhase,
} from "@cubby/schemas/photo-import-run";
import { runPurpose, type runStatus } from "@cubby/schemas/purchase-import";
import { eq } from "drizzle-orm";

import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import {
  photoGroupProposal,
  type photoRunImage,
  type run as runTable,
} from "~/server/db/schema";

import {
  loadPhotoRunRow,
  loadRunImageRows,
  parsePhotoRunRow,
  PhotoRunNotFoundError,
} from "./photo-run-lookup";

/**
 * A description waiting for a capable device is not settled either; matches
 * the Apple app's `PhotoGroupingReadiness`.
 */
const DESCRIPTION_IN_FLIGHT = new Set([
  "pending",
  "leased",
  "waiting_for_device",
]);

/**
 * A settled description that left the photo without one: a failure, or a
 * skip (its source was replaced or excluded by policy). Both hold the Run
 * for the member; counting a skip as described let the coordinator start on
 * photos it could not read (RUN-6KHAT).
 */
export const DESCRIPTION_MISSING = new Set(["failed", "skipped"]);

/** Targets a stop for review left unfinished (`stopRunForReview`). */
const STOPPED_TARGET_STATES = new Set(["unresolved", "needs_evidence"]);

export type ProgressRun = {
  id: RunId;
  shortcode: ReturnType<typeof runShortcode.parse>;
  status: ReturnType<typeof runStatus.parse>;
  input: PhotoInventoryRunInput | null;
  actorUserId: string;
  dispatchEventId: string | null;
  dispatchError: string | null;
  liveProgress: (typeof runTable.$inferSelect)["liveProgress"];
};

export type ProgressImage = {
  imageId: ImageId;
  shortcode: string;
  state: (typeof photoRunImage.$inferSelect)["state"];
  cloudDescribe: ImageProcessingJobState | null;
  descriptionReady: boolean;
};

export const awaitingDescription = (
  imageRow: Pick<ProgressImage, "descriptionReady" | "cloudDescribe">,
  requireJob: boolean,
) =>
  !imageRow.descriptionReady &&
  (imageRow.cloudDescribe === null
    ? requireJob
    : DESCRIPTION_IN_FLIGHT.has(imageRow.cloudDescribe));

async function loadPhotoRunForProgress(db: Database, publicId: string) {
  const row = await loadPhotoRunRow(db, publicId);
  if (!row) throw new PhotoRunNotFoundError(publicId);
  assertRunCapability(runPurpose.parse(row.purpose), "photo_commit");
  return parsePhotoRunRow(row);
}

/**
 * Derive where a photo Run stands from durable rows. Pure, so every reader
 * (review, Live Activity push, the automatic advance) agrees.
 */
export function derivePhotoRunProgress(
  run: ProgressRun,
  images: readonly ProgressImage[],
  proposals: readonly Pick<
    typeof photoGroupProposal.$inferSelect,
    "state" | "images" | "skip"
  >[],
): { lifecycle: PhotoRunLifecycle; canGroup: boolean } {
  const pending = images.filter((entry) => entry.state === "pending");
  const inFlight = pending.filter((entry) =>
    awaitingDescription(entry, run.input?.processor != null),
  );
  const failedImageIds = pending
    .filter(
      (entry) =>
        !entry.descriptionReady &&
        entry.cloudDescribe !== null &&
        DESCRIPTION_MISSING.has(entry.cloudDescribe),
    )
    .map((entry) => parseShortcodeFor("image", entry.shortcode));
  const openBatchCount =
    run.input?.batches.filter((batch) => batch.state === "open").length ?? 0;
  const proposedGroupCount = proposals.filter(
    (group) => group.state === "proposed",
  ).length;
  const assigned = new Set(
    proposals.flatMap((group) =>
      [...group.images, ...group.skip].map((entry) => entry.imageId),
    ),
  );
  const canGroup =
    openBatchCount === 0 &&
    pending.some((entry) => !assigned.has(entry.imageId)) &&
    pending.every((entry) => entry.descriptionReady);
  const processor = run.input?.processor ?? null;
  const handedOff =
    run.dispatchEventId !== null &&
    run.liveProgress?.generation === run.dispatchEventId &&
    run.liveProgress.awaitingApproval;
  const dispatched =
    run.status === "running" && run.dispatchEventId !== null && !handedOff;
  let phase: PhotoRunLifecyclePhase;
  if (openBatchCount > 0) phase = "waiting_for_upload";
  else if (inFlight.length > 0) phase = "describing";
  else if (failedImageIds.length > 0) phase = "needs_attention";
  else if (processor !== "external" && dispatched) phase = "grouping";
  else if (
    processor === "cubby" &&
    !handedOff &&
    run.status === "running" &&
    canGroup
  )
    phase = run.dispatchError ? "needs_attention" : "grouping";
  else if (proposedGroupCount > 0) phase = "ready_for_review";
  else if (pending.length === 0)
    phase =
      images.some((entry) => STOPPED_TARGET_STATES.has(entry.state)) ||
      run.status === "failed" ||
      run.status === "dispatch_failed"
        ? "needs_attention"
        : "completed";
  else if (processor === "cubby")
    phase = run.dispatchError ? "needs_attention" : "grouping";
  else phase = "ready_for_handoff";
  const lifecycle: PhotoRunLifecycle = {
    processor,
    phase,
    plannedImageCount: run.input?.processor
      ? run.input.batches.reduce((sum, batch) => sum + batch.imageCount, 0)
      : null,
    openBatchCount,
    finalizedImageCount: images.length,
    describedImageCount:
      pending.length - inFlight.length - failedImageIds.length,
    failedImageIds,
    skippedImageCount: images.filter((entry) => entry.state === "skipped")
      .length,
    proposedGroupCount,
    committedGroupCount: proposals.filter(
      (group) => group.state === "committed",
    ).length,
    dispatchError: run.dispatchError,
  };
  return { lifecycle, canGroup };
}

export async function readPhotoRunProgress(db: Database, publicId: string) {
  const run = await loadPhotoRunForProgress(db, publicId);
  const [images, proposals] = await Promise.all([
    loadRunImageRows(db, run.id),
    getDb(db)
      .select({
        state: photoGroupProposal.state,
        images: photoGroupProposal.images,
        skip: photoGroupProposal.skip,
      })
      .from(photoGroupProposal)
      .where(eq(photoGroupProposal.runId, run.id)),
  ]);
  return {
    run,
    images,
    proposals,
    ...derivePhotoRunProgress(run, images, proposals),
  };
}
