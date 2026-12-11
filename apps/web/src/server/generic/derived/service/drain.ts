import { createLogger } from "@cubby/worker-tracing";

import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  capturedWritesPending,
  deleteCapturedWrites,
  mergeCapturedWrites,
  readCapturedWrites,
  releaseDrainLease,
} from "~/server/generic/derived/repo/write-capture";
import {
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const log = createLogger("derived-drain");

/** Captured statements one drain refreshes together. */
const DRAIN_ROWS = 200;
/** How long a drain that dies holding the lease blocks the next one. */
const DRAIN_LEASE_MS = 5 * 60_000;

export type DerivedDrainOutcome = {
  /** Another drain held the lease; it rechecks after releasing it. */
  skipped: boolean;
  drained: number;
  refreshed: number;
  broad: string[];
  /** Captured writes remain, so another drain should follow. */
  more: boolean;
  /** The batch's refresh failed; its targets went to sweeps instead. */
  failure?: unknown;
};

const sweep = (target: string) =>
  enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "derived_target_sweep",
    target,
  });

/**
 * Refresh what the oldest captured writes reach, then forget exactly those
 * writes. One drain runs at a time under a lease; a drain that finds the
 * lease held leaves the work to its holder, which checks for more only after
 * releasing it, so a write committed meanwhile is never stranded. A batch
 * whose refresh fails hands every declaration it reaches to a sweep instead,
 * so one bad write cannot hold the queue; the caller reports the failure.
 */
export async function drainDerivedWrites(
  db: Database,
  computes: DerivedComputes,
  options: {
    afterRefresh?: (writes: readonly DerivedWrite[]) => Promise<void>;
  } = {},
): Promise<DerivedDrainOutcome> {
  const holder = crypto.randomUUID();
  if (!(await acquireDrainLease(db, holder, DRAIN_LEASE_MS)))
    return { skipped: true, drained: 0, refreshed: 0, broad: [], more: false };
  let outcome: Omit<DerivedDrainOutcome, "more">;
  try {
    const rows = await readCapturedWrites(db, DRAIN_ROWS);
    const { writes, broadTables } = mergeCapturedWrites(rows);
    try {
      const refresh = await refreshDerivedForWrite(
        db,
        computes,
        writes,
        broadTables,
      );
      for (const target of refresh.broad) await sweep(target);
      await options.afterRefresh?.(writes);
      outcome = {
        skipped: false,
        drained: rows.length,
        refreshed: refresh.refreshed,
        broad: refresh.broad,
      };
    } catch (error) {
      const targets = rebuildDeclarations()
        .filter((declaration) =>
          writes.some((write) => writtenInputs(declaration, write).length),
        )
        .map((declaration) => declaration.target);
      for (const target of targets) await sweep(target);
      log.error("derived drain refresh failed; sweeping its targets", {
        tables: writes.map((write) => write.table),
        targets,
        error,
      });
      outcome = {
        skipped: false,
        drained: rows.length,
        refreshed: 0,
        broad: targets,
        failure: error,
      };
    }
    await deleteCapturedWrites(
      db,
      rows.map((row) => row.seq),
    );
  } finally {
    await releaseDrainLease(db, holder);
  }
  return { ...outcome, more: await capturedWritesPending(db) };
}
