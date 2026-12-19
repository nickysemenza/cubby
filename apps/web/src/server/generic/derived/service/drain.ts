import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import {
  contributingCaptureTables,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  capturedWritesPending,
  deleteCapturedWrites,
  DrainLeaseLost,
  mergeCapturedWrites,
  readBroadSentinelVersions,
  readCapturedWrites,
  releaseDrainLease,
  renewDrainLease,
  requestTargetSweep,
  type CapturedWrite,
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
  /** Declarations whose publication was skipped because a source revision advanced before publish. */
  fenced: string[];
  /** Captured writes remain, so another drain should follow. */
  more: boolean;
  /** How long the batch's oldest write waited until its refresh published. */
  lagMs: number | null;
  /** The batch's refresh or follow-up obligations failed. */
  failure?: unknown;
};

const SKIPPED: DerivedDrainOutcome = {
  skipped: true,
  drained: 0,
  refreshed: 0,
  broad: [],
  fenced: [],
  more: false,
  lagMs: null,
};

function oldestDirtyAtForTarget(
  target: string,
  rows: readonly CapturedWrite[],
  fallback: Date | undefined,
): Date | undefined {
  const declaration = rebuildDeclarations().find(
    (entry) => entry.target === target,
  );
  if (!declaration) return fallback;
  const tables = new Set(contributingCaptureTables(declaration));
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (tables.has(row.table)) {
      const ms = row.dirtyAt.getTime();
      if (ms < oldestMs) oldestMs = ms;
    }
  }
  return Number.isFinite(oldestMs) ? new Date(oldestMs) : fallback;
}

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
    const [rows, broadBaseline] = await Promise.all([
      readCapturedWrites(db, DRAIN_ROWS),
      readBroadSentinelVersions(db),
    ]);
    if (rows.length)
      oldest = Math.min(...rows.map((row) => row.dirtyAt.getTime()));
    const oldestDirtyAt = oldest === null ? undefined : new Date(oldest);
    const { writes, broadTables } = mergeCapturedWrites(rows);
    let refreshed = 0;
    let broad: string[] = [];
    let fenced: string[] = [];
    let fencedTables = new Set<string>();
    let refreshFailure: unknown;

    try {
      const refresh = await refreshDerivedForWrite(db, computes, writes, {
        broadTables,
        fence,
        reconcilers: options.reconcilers,
        capturedRows: rows,
        broadBaseline,
      });
      for (const target of refresh.broad)
        await requestTargetSweep(
          db,
          target,
          oldestDirtyAtForTarget(target, rows, oldestDirtyAt),
        );
      refreshed = refresh.refreshed;
      broad = refresh.broad;
      fenced = refresh.fenced;
      fencedTables = new Set(refresh.fencedTables);
    } catch (error) {
      // A successor holds the work now; leave its rows to it.
      if (error instanceof DrainLeaseLost) throw error;
      const targets = rebuildDeclarations()
        .filter((declaration) =>
          writes.some((write) => writtenInputs(declaration, write).length),
        )
        .map((declaration) => declaration.target);
      for (const target of targets)
        await requestTargetSweep(
          db,
          target,
          oldestDirtyAtForTarget(target, rows, oldestDirtyAt),
        );
      log.error("derived drain refresh failed; sweeping its targets", {
        tables: writes.map((write) => write.table),
        targets,
        error,
      });
      broad = targets;
      refreshFailure = error;
    }

    // Durable follow-up obligations (meal staleness, coaching dirty mark,
    // catch-up wake) run ONLY for completed (unretained) rows so fenced rows
    // never repeat obligations prematurely; any obligation failure retains all
    // rows intact for restart / next drain recovery.
    const completedRows = rows.filter((row) => !fencedTables.has(row.table));
    let obligationsSucceeded = true;
    let afterRefreshFailure: unknown;
    if (options.afterRefresh && completedRows.length > 0) {
      const completed = mergeCapturedWrites(completedRows);
      try {
        await options.afterRefresh(completed.writes, completed.broadTables);
      } catch (error) {
        if (error instanceof DrainLeaseLost) throw error;
        obligationsSucceeded = false;
        afterRefreshFailure = error;
        log.error(
          "derived drain afterRefresh failed; retaining captured writes",
          {
            tables: completed.writes.map((write) => write.table),
            error,
          },
        );
      }
    }

    const rowsToDelete = obligationsSucceeded ? completedRows : [];
    if (rowsToDelete.length > 0) {
      await deleteCapturedWrites(db, rowsToDelete, fence);
    }

    outcome = {
      skipped: false,
      drained: rowsToDelete.length,
      refreshed,
      broad,
      fenced,
      ...(afterRefreshFailure !== undefined
        ? { failure: afterRefreshFailure }
        : refreshFailure !== undefined
          ? { failure: refreshFailure }
          : {}),
    };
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
