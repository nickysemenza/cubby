import type { Database } from "~/server/db/database";
import {
  requestDerivedCatchUp,
  requestDerivedRebuild,
} from "~/server/generic/derived/repo/rebuild";
import { readSnapshotState as readDerivedRebuildStatus } from "~/server/generic/derived/repo/snapshot-state";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

/**
 * Explicit search repair schedules immediate catalog-lane catch-up for missing
 * search documents and stale recipe totals, joins the full derived sweep, and
 * enqueues `embedding_sync` + `photo_embedding_sync` jobs directly so unembedded
 * vectors backfill right away.
 */
export async function scheduleSearchRepair(db: Database): Promise<void> {
  await requestDerivedCatchUp(db, { memberRequested: true });
  await requestDerivedRebuild(db);
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "embedding_sync",
  });
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "photo_embedding_sync",
  });
}
export async function readSearchRepairProgress(db: Database) {
  const pass = await readDerivedRebuildStatus(db);
  return pass;
}
