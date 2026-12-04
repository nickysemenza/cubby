import type { Database } from "~/server/db/database";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { readSnapshotState as readDerivedRebuildStatus } from "~/server/generic/derived/repo/snapshot-state";
import { startPass } from "~/server/kernel/api";
import { wakeAfterCommit } from "~/server/kernel/wake";

/**
 * Explicit search repair joins the same coarse Worker pass and schedules
 * `embedding.sync` immediately so unembedded vectors backfill right away.
 */
export async function scheduleSearchRepair(db: Database): Promise<void> {
  await requestDerivedRebuild(db);
  await startPass(db, "embedding.sync", {
    key: "default",
    memberRequested: true,
  });
  await startPass(db, "photo-embedding.sync", {
    key: "default",
    memberRequested: true,
  });
  await wakeAfterCommit(db);
}
export async function readSearchRepairProgress(db: Database) {
  const pass = await readDerivedRebuildStatus(db);
  return pass;
}
