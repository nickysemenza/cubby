import { userId, type UserId } from "@cubby/schemas/identifiers";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import type { PhotoInventoryRunInput } from "@cubby/schemas/photo-import-run";
import { runShortcode, runTargetState } from "@cubby/schemas/purchase-import";
import { and, eq, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { photoRunImage, run as runTable } from "~/server/db/schema";
import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/server/domains/image-processing/repo/processor-policy";
import {
  loadRunScopeByShortcode,
  scheduleCoordinatorExecution,
} from "~/server/domains/run/repo/run-control";
import { createAppError } from "~/server/errors/app-error";
import { hasRunActorBinding } from "~/server/machinery/client";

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

/** Arm a photo run only after upload has produced pending targets. */
export async function startPhotoInventoryCoordinator(
  db: Database,
  input: { publicId: string; actorUserId: string },
) {
  const publicId = runShortcode.parse(input.publicId);
  const actorUserId = userId.parse(input.actorUserId);
  const started = await armPhotoCoordinator(db, publicId, actorUserId, []);
  if (started) return started;
  const scope = await loadRunScopeByShortcode(db, publicId);
  if (scope.public.purpose !== "photo_inventory")
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "Import run is not a photo-inventory run",
    );
  if (scope.actorUserId !== actorUserId)
    throw new Error("Only the run's initiating member can start its agent");
  if (scope.public.status !== "running")
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Import run is ${scope.public.status}`,
    );
  if (scope.public.dispatchEventId)
    return {
      id: scope.public.runId,
      publicId,
      eventId: scope.public.dispatchEventId,
      created: false as const,
    };
  throw new Error(
    "Upload and finalize photos before asking the agent to group them",
  );
}

/**
 * Arm a chosen-processor photo Run's coordinator only if what was judged
 * ready still holds at the write: `Run.input` is unchanged (no new batch,
 * seal or switch to `external`), no batch is open, and every pending photo
 * has a ready current description. Null when any of that moved;
 * the change that moved it runs its own advance.
 */
export async function startGuardedPhotoCoordinator(
  db: Database,
  input: {
    publicId: string;
    actorUserId: string;
    expectedInput: PhotoInventoryRunInput;
  },
) {
  return armPhotoCoordinator(
    db,
    runShortcode.parse(input.publicId),
    userId.parse(input.actorUserId),
    [
      sql`${runTable.input} = ${JSON.stringify(input.expectedInput)}::jsonb`,
      sql`NOT (${runTable.input} @> ${JSON.stringify({ batches: [{ state: "open" }] })}::jsonb)`,
      // Literal qualified names: the correlation must name the outer Run.
      sql`NOT EXISTS (
        SELECT 1 FROM "PhotoRunImage" target
        JOIN "Image" source ON source."id" = target."imageId" AND ${notDeleted("source")}
        WHERE target."runId" = "Run"."id"
          AND target."state" = ${runTargetState.enum.pending}
          AND NOT ${photoDescriptionReadySql(sql`source."id"`, sql`source."sha256"`)}
      )`,
    ],
  );
}

async function armPhotoCoordinator(
  db: Database,
  publicId: ReturnType<typeof runShortcode.parse>,
  actorUserId: UserId,
  guards: readonly SQL[],
) {
  return withTransaction(db, async (tx) => {
    const eventId = crypto.randomUUID();
    const useRunActor = hasRunActorBinding();
    const [started] = await tx
      .update(runTable)
      .set({
        dispatchEventId: eventId,
        dispatchError: null,
        ...(useRunActor
          ? { commitSeq: sql`coalesce(${runTable.commitSeq}, 0)` }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(runTable.shortcode, publicId),
          eq(runTable.actorUserId, actorUserId),
          eq(runTable.purpose, "photo_inventory"),
          eq(runTable.status, "running"),
          isNull(runTable.dispatchEventId),
          sql`EXISTS (SELECT 1 FROM ${photoRunImage} WHERE ${photoRunImage.runId} = ${runTable.id} AND ${photoRunImage.state} = ${runTargetState.enum.pending})`,
          ...guards,
        ),
      )
      .returning({
        id: runTable.id,
        publicId: runTable.shortcode,
        trigger: runTable.trigger,
        commitSeq: runTable.commitSeq,
      });
    if (started) {
      await scheduleCoordinatorExecution(databaseForTransaction(tx), {
        runId: started.id,
        purpose: "photo_inventory",
        eventId,
        trigger: started.trigger,
        memberRequested: true,
        commitSeqBase: started.commitSeq,
      });
    }
    return started
      ? {
          id: started.id,
          publicId: runShortcode.parse(started.publicId),
          eventId,
          created: true as const,
        }
      : null;
  });
}
