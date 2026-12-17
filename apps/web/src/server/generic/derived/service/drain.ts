import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  capturedWritesPending,
  deleteCapturedWrites,
  DrainLeaseLost,
  mergeCapturedWrites,
  readCapturedWrites,
  releaseDrainLease,
  renewDrainLease,
  requestTargetSweep,
} from "~/server/generic/derived/repo/write-capture";
import {
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import {
  refreshDerivedForWrite,
  type DerivedReconcilers,
} from "~/server/generic/derived/service/refresh";
import { createLogger } from "~/server/observability/log";

const log = createLogger("derived-drain");

/** Coalesced dirty targets one drain refreshes together (must exceed `REFRESH_TARGET_LIMIT` so broad writes escalate to sweeps). */
const DRAIN_ROWS = 1000;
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
  /** How long the batch's oldest write waited until its refresh published. */
  lagMs: number | null;
  /** The batch's refresh failed; its targets went to sweeps instead. */
  failure?: unknown;
};

const SKIPPED: DerivedDrainOutcome = {
  skipped: true,
  drained: 0,
  refreshed: 0,
  broad: [],
  more: false,
  lagMs: null,
};

/**
 * Refresh what the oldest captured writes reach, then forget exactly those
 * writes. One drain runs at a time under a lease; a drain that finds the
 * lease held leaves the work to its holder, which checks for more only after
 * releasing it, so a write committed meanwhile is never stranded. Every
 * publish and the final delete prove the lease is still held, so a drain that
 * outlived its lease stops instead of overwriting a successor. A batch
 * whose refresh fails hands every declaration it reaches to a sweep instead,
 * so one bad write cannot hold the queue; the caller reports the failure.
 */
export async function drainDerivedWrites(
  db: Database,
  computes: DerivedComputes,
  options: {
    afterRefresh?: (
      writes: readonly DerivedWrite[],
      broadTables: readonly string[],
    ) => Promise<void>;
    reconcilers?: DerivedReconcilers;
  } = {},
): Promise<DerivedDrainOutcome> {
  const holder = crypto.randomUUID();
  if (!(await acquireDrainLease(db, holder, DRAIN_LEASE_MS))) return SKIPPED;
  const fence = (tx: Database) => renewDrainLease(tx, holder, DRAIN_LEASE_MS);
  let outcome: Omit<DerivedDrainOutcome, "more" | "lagMs">;
  let oldest: number | null = null;
  try {
    const rows = await readCapturedWrites(db, DRAIN_ROWS);
    if (rows.length)
      oldest = Math.min(...rows.map((row) => row.dirtyAt.getTime()));
    const { writes, broadTables } = mergeCapturedWrites(rows);
    try {
      const refresh = await refreshDerivedForWrite(db, computes, writes, {
        broadTables,
        fence,
        reconcilers: options.reconcilers,
      });
      for (const target of refresh.broad) await requestTargetSweep(db, target);
      await options.afterRefresh?.(writes, broadTables);
      outcome = {
        skipped: false,
        drained: rows.length,
        refreshed: refresh.refreshed,
        broad: refresh.broad,
      };
    } catch (error) {
      // A successor holds the work now; leave its rows to it.
      if (error instanceof DrainLeaseLost) throw error;
      const targets = rebuildDeclarations()
        .filter((declaration) =>
          writes.some((write) => writtenInputs(declaration, write).length),
        )
        .map((declaration) => declaration.target);
      for (const target of targets) await requestTargetSweep(db, target);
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
    await deleteCapturedWrites(db, rows, fence);
  } catch (error) {
    if (!(error instanceof DrainLeaseLost)) throw error;
    log.warn("derived drain outlived its lease; leaving its rows");
    return SKIPPED;
  } finally {
    await releaseDrainLease(db, holder);
  }
  return {
    ...outcome,
    more: await capturedWritesPending(db),
    lagMs: oldest === null ? null : Math.max(0, Date.now() - oldest),
  };
}
