import { type RunId } from "@cubby/schemas/identifiers";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { runPurpose } from "@cubby/schemas/purchase-import";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy-rules";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  photoRunImage,
  run as runTable,
  runOperation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import {
  loadPhotoRunForCommit,
  loadPhotoRunRow,
  loadRunImageRows,
  parsePhotoRunRow,
  PhotoRunNotFoundError,
  type RunImage,
} from "./photo-run-lookup";

export { PhotoRunNotFoundError, type RunImage };

export async function loadPhotoRun(
  db: Database,
  publicId: string,
  readAction?: "run_context" | "proposals",
) {
  if (!readAction) return loadPhotoRunForCommit(db, publicId);
  const row = await loadPhotoRunRow(db, publicId);
  if (!row || row.deletedAt !== null)
    throw createAppError(
      "RUN_NOT_FOUND",
      `Photo-inventory run ${publicId} was not found`,
    );
  const purpose = runPurpose.parse(row.purpose);
  if (purpose !== "photo_inventory") {
    const context =
      purpose === "purchase_repair" ? "run_read.repair_context or " : "";
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      `run_read.${readAction} only supports photo_inventory Runs (got ${purpose}). Use ${context}run_read.work_snapshot instead.`,
    );
  }
  assertRunCapability(purpose, "photo_commit");
  return parsePhotoRunRow(row);
}

export type LoadedRun = Awaited<ReturnType<typeof loadPhotoRun>>;

export async function loadRunImages(db: Database, runId: RunId) {
  const ordered = await loadRunImageRows(db, runId);
  const byCode = new Map(ordered.map((entry) => [entry.shortcode, entry]));
  const byId = new Map(ordered.map((entry) => [entry.imageId, entry]));
  return { byCode, byId, ordered };
}

/** Stopping a Run for review keeps its unfinished photos reviewable. */
export async function leavePhotoTargetsForReview(db: Database, runId: RunId) {
  await getDb(db)
    .update(photoRunImage)
    .set({ state: "unresolved", outcome: null, updatedAt: new Date() })
    .where(
      and(
        eq(photoRunImage.runId, runId),
        inArray(photoRunImage.state, ["pending", "prepared", "needs_evidence"]),
      ),
    );
}

export type PhotoRunImageRoster = Awaited<ReturnType<typeof loadRunImages>>;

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
