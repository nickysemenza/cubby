import {
  imageId,
  ledgerPartyShortcode,
  parseShortcodeFor,
  runEntityId,
  runShortcode,
  type ImageId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  imageProcessingJobKind,
  type ImageProcessingJobState,
} from "@cubby/schemas/image-processing";
import {
  storedPhotoRunInput,
  type PhotoInventoryRunInput,
  type PhotoRunLifecycle,
  type PhotoRunLifecyclePhase,
} from "@cubby/schemas/photo-import-run";
import { runPurpose, runStatus } from "@cubby/schemas/purchase-import";
import { PHOTO_RUN_IMAGE_LIMIT } from "@cubby/schemas/values/client-constants";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { imageJobDisplayStateSql } from "~/domains/image-processing/server/repo/image-job-state";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  image,
  imageProcessingJob,
  ledgerParty,
  photoGroupProposal,
  photoRunImage,
  run as runTable,
} from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import {
  photoDescriptionReadySql,
  startGuardedPhotoCoordinator,
} from "./photo-run-coordinator";
import { pushPhotoRunRegistrations } from "./run-push-delivery";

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

const log = createLogger("photo-run-lifecycle");
export const AGENT_CONNECTION_REQUIRED =
  "Connect the Cubby agent so this Run can group its photos";

/** Targets a stop for review left unfinished (`stopRunForReview`). */
const STOPPED_TARGET_STATES = new Set(["unresolved", "needs_evidence"]);

/** Shown on every photo a member chose to continue without. */
export const EXCLUDED_FAILED_DESCRIPTION_REASON =
  "Description failed; continued without this photo (the photo is kept)";

export type RepairPhotoRunDescriptions = (
  db: Database,
  runId: RunId,
  imageCodes: readonly string[],
) => Promise<unknown>;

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

async function loadPhotoRunForProgress(db: Database, publicId: string) {
  const [row] = await getDb(db)
    .select(runSelection)
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(eq(runTable.shortcode, runShortcode.parse(publicId)))
    .limit(1);
  if (!row) {
    const error = new Error(`Import run ${publicId} was not found`);
    error.name = "PhotoRunNotFoundError";
    throw error;
  }
  assertRunCapability(runPurpose.parse(row.purpose), "photo_commit");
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

async function loadRunImagesForProgress(db: Database, runId: RunId) {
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
    .orderBy(
      sql`${image.capturedAt} asc nulls last`,
      sql`${photoRunImage.createdAt} asc nulls last`,
      sql`${photoRunImage.position} asc nulls last`,
      sql`${image.createdAt} asc`,
      sql`${image.shortcode} asc`,
    )
    .limit(PHOTO_RUN_IMAGE_LIMIT);
  return rows.map((row) => ({
    ...row,
    imageId: imageId.parse(row.imageId),
  }));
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
    loadRunImagesForProgress(db, run.id),
    getDb(db)
      .select({
        state: photoGroupProposal.state,
        images: photoGroupProposal.images,
        skip: photoGroupProposal.skip,
      })
      .from(photoGroupProposal)
      .where(eq(photoGroupProposal.runId, run.id)),
  ]);
  return { run, images, ...derivePhotoRunProgress(run, images, proposals) };
}

async function dispatchPhotoCoordinator(
  db: Database,
  run: ProgressRun,
  judgedInput: PhotoInventoryRunInput,
): Promise<string | null> {
  if (!(await findActivePurchaseAgentGrant(db, run.actorUserId)))
    return AGENT_CONNECTION_REQUIRED;
  try {
    await startGuardedPhotoCoordinator(db, {
      publicId: run.shortcode,
      actorUserId: run.actorUserId,
      expectedInput: judgedInput,
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Advance a photo Run after anything that can change its readiness
 * (finalize, a batch seal, a description settling, an exclusion, a
 * settlement, the maintenance sweep). Accepts the description-repair
 * callback so `image-processing` can advance photo Runs without importing
 * back through `image-processing-submission`.
 */
export async function advancePhotoRunProgressWithRepair(
  db: Database,
  publicId: string,
  repairDescriptions: RepairPhotoRunDescriptions,
) {
  let snapshot = await readPhotoRunProgress(db, publicId);
  const unscheduled = snapshot.run.input?.processor
    ? snapshot.images.filter(
        (entry) =>
          entry.state === "pending" &&
          entry.cloudDescribe === null &&
          !entry.descriptionReady,
      )
    : [];
  if (unscheduled.length) {
    await repairDescriptions(
      db,
      snapshot.run.id,
      unscheduled.map((entry) => entry.shortcode),
    ).catch((error: unknown) =>
      log.error("photo run description repair failed", {
        runId: publicId,
        error,
      }),
    );
    snapshot = await readPhotoRunProgress(db, publicId);
  }
  const { run } = snapshot;
  if (
    run.input?.processor === "cubby" &&
    run.status === "running" &&
    run.dispatchEventId === null &&
    (!run.dispatchError || run.dispatchError === AGENT_CONNECTION_REQUIRED) &&
    snapshot.canGroup
  ) {
    const error = await dispatchPhotoCoordinator(db, run, run.input);
    if (error && error !== run.dispatchError) {
      await getDb(db)
        .update(runTable)
        .set({ dispatchError: error.slice(0, 2_000), updatedAt: new Date() })
        .where(
          and(
            eq(runTable.id, run.id),
            eq(runTable.status, "running"),
            isNull(runTable.dispatchEventId),
            sql`${runTable.input} = ${JSON.stringify(run.input)}::jsonb`,
          ),
        );
    }
    snapshot = await readPhotoRunProgress(db, publicId);
  }
  await pushPhotoRunRegistrations(db, run.id, publicId, snapshot.lifecycle);
  return snapshot;
}

export async function advancePhotoRunWithRepair(
  db: Database,
  publicId: string,
  repairDescriptions: RepairPhotoRunDescriptions,
) {
  return (
    await advancePhotoRunProgressWithRepair(db, publicId, repairDescriptions)
  ).lifecycle;
}

export async function advancePhotoRunQuietlyWithRepair(
  db: Database,
  runId: string | null | undefined,
  repairDescriptions: RepairPhotoRunDescriptions,
) {
  if (!runId) return;
  try {
    const [row] = await getDb(db)
      .select({ shortcode: runTable.shortcode, purpose: runTable.purpose })
      .from(runTable)
      .where(eq(runTable.id, runEntityId.parse(runId)))
      .limit(1);
    if (row?.purpose === "photo_inventory")
      await advancePhotoRunWithRepair(db, row.shortcode, repairDescriptions);
  } catch (error) {
    log.error("photo run advance failed", { runId, error });
  }
}

export async function advancePhotoRunsForImageWithRepair(
  db: Database,
  targetImageId: ImageId,
  repairDescriptions: RepairPhotoRunDescriptions,
) {
  const targets = await getDb(db)
    .selectDistinct({ runId: photoRunImage.runId })
    .from(photoRunImage)
    .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
    .where(
      and(
        eq(photoRunImage.imageId, targetImageId),
        eq(runTable.status, "running"),
      ),
    );
  await Promise.all(
    targets.map(({ runId }) =>
      advancePhotoRunQuietlyWithRepair(db, runId, repairDescriptions),
    ),
  );
}
