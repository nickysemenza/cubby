import {
  runEntityId,
  type ImageId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { PhotoInventoryRunInput } from "@cubby/schemas/photo-import-run";
import { and, eq, isNull, sql } from "drizzle-orm";

import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { photoRunImage, run as runTable } from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import { startGuardedPhotoCoordinator } from "./photo-run-coordinator";
import { readPhotoRunProgress, type ProgressRun } from "./photo-run-progress";
import { pushPhotoRunRegistrations } from "./run-push-delivery";

const log = createLogger("photo-run-lifecycle");
export const AGENT_CONNECTION_REQUIRED =
  "Connect the Cubby agent so this Run can group its photos";

/** Shown on every photo a member chose to continue without. */
export const EXCLUDED_FAILED_DESCRIPTION_REASON =
  "Description failed; continued without this photo (the photo is kept)";

type RepairPhotoRunDescriptions = (
  db: Database,
  runId: RunId,
  imageCodes: readonly string[],
) => Promise<unknown>;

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
    .selectDistinct({
      runId: photoRunImage.runId,
      shortcode: runTable.shortcode,
    })
    .from(photoRunImage)
    .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
    .where(
      and(
        eq(photoRunImage.imageId, targetImageId),
        eq(runTable.status, "running"),
        eq(runTable.purpose, "photo_inventory"),
        notDeleted(runTable),
      ),
    );
  await Promise.all(
    targets.map(async ({ runId, shortcode }) => {
      try {
        await advancePhotoRunWithRepair(db, shortcode, repairDescriptions);
      } catch (error) {
        log.error("photo run advance failed", { runId, error });
      }
    }),
  );
}
