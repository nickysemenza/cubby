import type { Database } from "~/server/db/database";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import {
  contributingCaptureTables,
  reconciledDeclarations,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  admitCapturedWrites,
  capturedWritesPending,
  deleteCapturedWrites,
  DRAIN_LEASE_MS,
  DrainLeaseLost,
  drainLeaseRemainingMs,
  groupCapturedWrites,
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
  resolveReach,
  SWEEP_ID_LIMIT,
  type DerivedReconcilers,
} from "~/server/generic/derived/service/refresh";
import { createLogger } from "~/server/observability/log";

const log = createLogger("derived-drain");

/** Coalesced dirty targets one drain refreshes together. `SWEEP_ID_LIMIT` is sized against it. */
const DRAIN_ROWS = 1000;

/**
 * A burst of writes drains once it pauses this long, or once its oldest write
 * has waited `BURST_MAX_WAIT_MS`. Draining sooner mostly wastes the work: each
 * further write to a table a value reads refuses that value's publication. The
 * pause matches the delay of a commit's own wake (`db-pg-tracing.ts`), so an
 * isolated edit has always paused by the time its drain arrives.
 */
const BURST_PAUSE_MS = 2_000;
const BURST_MAX_WAIT_MS = 45_000;
/**
 * Once a fenced declaration's oldest contributing write has waited at least
 * this long, hand its unpublished IDs off to a target sweep (`drain_xmin` /
 * `lease_only`) instead of retaining all of its contributing tables in
 * `DerivedDirtyTarget` and livelocking behind sustained write traffic.
 */
export const FENCE_SWEEP_HANDOFF_MS = 30_000;
/**
 * Active drain lease duration (renewed on every publish, stale capture, and
 * reconciler step). Short enough that a hard-killed worker does not stall the
 * pipeline for 5 minutes while staying well above the 30s statement timeout.
 */
const DRAIN_ACTIVE_LEASE_MS = Math.min(DRAIN_LEASE_MS, 2 * 60_000);
/** How soon to look again behind another holder, which may have died with the lease. */
const HELD_LEASE_RECHECK_MS = 60_000;

export type DerivedDrainOutcome = {
  /** This drain did not run: another held the lease, or a burst is still arriving. */
  skipped: boolean;
  /** Captured writes wait on something no one is sure to wake a drain for: look again after `ms`. */
  recheck?: { reason: "burst" | "lease"; ms: number };
  drained: number;
  refreshed: number;
  /** Declarations handed to a sweep chain, by ID or for their whole table. */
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

const IDLE: DerivedDrainOutcome = {
  skipped: false,
  drained: 0,
  refreshed: 0,
  broad: [],
  fenced: [],
  more: false,
  lagMs: null,
};

/** The holder rechecks after releasing its lease, unless it died holding it. */
const behindHolder = async (db: Database): Promise<DerivedDrainOutcome> => ({
  ...IDLE,
  skipped: true,
  recheck: {
    reason: "lease",
    ms: Math.min(HELD_LEASE_RECHECK_MS, await drainLeaseRemainingMs(db)),
  },
});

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
 * whose refresh fails hands rebuildable targets to sweeps and keeps the
 * captured inputs a configured reconciler may still need to replay.
 *
 * With nothing captured it returns before taking the lease, whose every change
 * fences the sweep pages computing meanwhile. With `groupBursts` it also leaves
 * a burst that is still arriving; the caller must then act on `recheck`.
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
    groupBursts?: boolean;
  } = {},
): Promise<DerivedDrainOutcome> {
  const ages = await admitCapturedWrites(db);
  if (!ages) return IDLE;
  if (
    options.groupBursts &&
    ages.newestMs < BURST_PAUSE_MS &&
    ages.oldestMs < BURST_MAX_WAIT_MS
  )
    return {
      ...IDLE,
      skipped: true,
      recheck: {
        reason: "burst",
        ms: Math.max(
          0,
          Math.min(
            BURST_PAUSE_MS - ages.newestMs,
            BURST_MAX_WAIT_MS - ages.oldestMs,
          ),
        ),
      },
    };
  const holder = crypto.randomUUID();
  if (!(await acquireDrainLease(db, holder, DRAIN_ACTIVE_LEASE_MS)))
    return behindHolder(db);
  const fence = (tx: Database) =>
    renewDrainLease(tx, holder, DRAIN_ACTIVE_LEASE_MS);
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
    const writes = groupCapturedWrites(rows);
    const handOff = (target: string, ids: readonly string[] | null) =>
      requestTargetSweep(
        db,
        target,
        oldestDirtyAtForTarget(target, rows, oldestDirtyAt),
        ids ?? undefined,
      );
    let refreshed = 0;
    let broad: string[] = [];
    const fenced: string[] = [];
    const retainedTables = new Set<string>();
    const handedOffTargets = new Set<string>();
    const escalatedFenced: {
      target: string;
      ids: readonly string[];
      dirtyAt: Date | undefined;
      ageMs: number;
    }[] = [];
    let refreshFailure: unknown;

    try {
      const refresh = await refreshDerivedForWrite(db, computes, writes, {
        fence,
        onFenced: (target, tables, remainingIds) => {
          const targetDirtyAt = oldestDirtyAtForTarget(
            target,
            rows,
            oldestDirtyAt,
          );
          const targetAgeMs = targetDirtyAt
            ? Math.max(0, Date.now() - targetDirtyAt.getTime())
            : 0;
          if (
            targetAgeMs >= FENCE_SWEEP_HANDOFF_MS &&
            remainingIds.length > 0
          ) {
            escalatedFenced.push({
              target,
              ids: remainingIds,
              dirtyAt: targetDirtyAt,
              ageMs: targetAgeMs,
            });
            return;
          }
          fenced.push(target);
          for (const table of tables) retainedTables.add(table);
        },
        reconcilers: options.reconcilers,
        capturedRows: rows,
        broadBaseline,
      });
      for (const { target, ids } of refresh.handoffs) {
        await handOff(target, ids);
        handedOffTargets.add(target);
      }
      for (const { target, ids, dirtyAt, ageMs } of escalatedFenced) {
        await requestTargetSweep(db, target, dirtyAt, ids);
        handedOffTargets.add(target);
        log.info(
          "escalated persistently fenced derived target to sweep by ID",
          {
            target,
            ageMs,
            ids: ids.length,
          },
        );
      }
      refreshed = refresh.refreshed;
      broad = [
        ...new Set([
          ...refresh.broad,
          ...escalatedFenced.map(({ target }) => target),
        ]),
      ];
    } catch (error) {
      // A successor holds the work now; leave its rows to it.
      if (error instanceof DrainLeaseLost) throw error;
      // Rebuild sweeps cannot replay reconcilers. The failure may also have
      // interrupted the refresh before it reached the reconciliation phase.
      for (const declaration of reconciledDeclarations()) {
        if (
          !declaration.reconciler ||
          !options.reconcilers?.[declaration.reconciler]
        )
          continue;
        for (const write of writes) {
          if (writtenInputs(declaration, write).length)
            retainedTables.add(write.table);
        }
      }
      const targets = new Set<string>(handedOffTargets);
      for (const declaration of rebuildDeclarations()) {
        if (handedOffTargets.has(declaration.target)) continue;
        if (!writes.some((write) => writtenInputs(declaration, write).length))
          continue;
        const { ids } = await resolveReach(
          db,
          computes,
          declaration,
          { writes },
          SWEEP_ID_LIMIT,
          // The resolution itself may be what failed: cover the whole table.
        ).catch(() => ({ ids: null }));
        if (ids && !ids.length) continue;
        await handOff(declaration.target, ids);
        handedOffTargets.add(declaration.target);
        targets.add(declaration.target);
      }
      log.error("derived drain refresh failed; sweeping its targets", {
        tables: [...new Set(writes.map((write) => write.table))],
        targets: [...targets],
        error,
      });
      broad = [...targets];
      refreshFailure = error;
    }

    // Durable follow-up obligations (meal staleness, coaching dirty mark,
    // catch-up wake) run only for completed rows so retained rows never
    // repeat obligations prematurely; any obligation failure retains all
    // rows intact for restart / next drain recovery.
    const completedRows = rows.filter((row) => !retainedTables.has(row.table));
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
    return await behindHolder(db);
  } finally {
    await releaseDrainLease(db, holder);
  }
  return {
    ...outcome,
    more: await capturedWritesPending(db),
    lagMs: oldest === null ? null : Math.max(0, Date.now() - oldest),
  };
}
