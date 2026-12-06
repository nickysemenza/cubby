import type { Database } from "~/server/db/database";
import {
  requestDerivedCatchUp,
  requestDerivedRebuild,
} from "~/server/generic/derived/repo/rebuild";
import { readSnapshotState as readDerivedRebuildStatus } from "~/server/generic/derived/repo/snapshot-state";
import { scheduleMachineryPass } from "~/server/kernel/api";

/**
 * Explicit search repair schedules immediate catalog-lane catch-up for missing
 * search documents and stale recipe totals, joins the full derived sweep, and
 * wakes `embedding.sync` immediately so unembedded vectors backfill right away.
 */
export async function scheduleSearchRepair(db: Database): Promise<void> {
  await requestDerivedCatchUp(db, { memberRequested: true });
  await requestDerivedRebuild(db);
  await scheduleMachineryPass(db, "embedding.sync", {
    key: "default",
    memberRequested: true,
  });
  await scheduleMachineryPass(db, "photo-embedding.sync", {
    key: "default",
    memberRequested: true,
  });
}
export async function readSearchRepairProgress(db: Database) {
  const pass = await readDerivedRebuildStatus(db);
  return pass;
}
