import { z } from "zod";

import type { Database } from "~/server/db/database";
import {
  isDerivedSink,
  preparationBatchSize,
  type DerivedComputes,
  type DerivedPublishOptions,
} from "~/server/generic/derived/repo/compute";
import {
  contributingCaptureTables,
  enumerateSnapshotPage,
  publishRebuiltValues,
  publishSnapshotPage,
  rebuildDeclarations,
  reconciledDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import { SNAPSHOT_FOLLOW_UP_LIMIT } from "~/server/generic/derived/repo/snapshot-state";
import {
  acquireDrainLease,
  assertSourceRevisionCommitFence,
  capturedWritesPending,
  captureSourceRevisionFence,
  DRAIN_LEASE_MS,
  DrainLeaseLost,
  isSourceRevisionFresh,
  latestSweepMarker,
  oldestSweepMarkerDirtyAt,
  releaseDrainLease,
  renewDrainLease,
  requestTargetSweep,
  settleSweepMarkers,
  StaleSourceRevision,
  wakeDerivedDrain,
  type CapturedSourceRow,
  type SourceRevisionFenceMode,
} from "~/server/generic/derived/repo/write-capture";
import {
  BroadDerivedWrite,
  resolveDependentTargets,
  resolveInputTargets,
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import { createLogger } from "~/server/observability/log";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("derived-refresh");

/** Past this many dependents a write sweeps its declaration instead. */
const REFRESH_TARGET_LIMIT = 250;
/**
 * Reconcilers have no keyset sweep fallback (dropping a batch leaves rows stale
 * until the daily pass), so allow bounded bursts up to 500 IDs (e.g., routine
 * mail discovery batches) to reconcile by exact ID.
 */
const RECONCILE_TARGET_LIMIT = 500;

/** A check run inside each publish transaction before it writes. */
type PublishFence = (tx: Database) => Promise<void>;

type SourceRevisionContext = {
  readonly capturedRows: readonly CapturedSourceRow[];
  readonly broadBaseline?: ReadonlyMap<string, string>;
};

type RefreshDeclarationResult = {
  readonly publishedIds: readonly string[];
  readonly fenced: boolean;
  readonly contributingTables: readonly string[];
};

/** Recompute and publish one declaration for `ids`, a batch per transaction, fenced on source revisions. */
async function refreshDeclaration(
  db: Database,
  computes: DerivedComputes,
  declaration: ReturnType<typeof rebuildDeclarations>[number],
  ids: readonly string[],
  fence?: PublishFence,
  sourceRevision?: SourceRevisionContext,
  options: DerivedPublishOptions & {
    fenceMode?: SourceRevisionFenceMode;
  } = {},
): Promise<RefreshDeclarationResult> {
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const contributingTables = contributingCaptureTables(declaration);
  const size = preparationBatchSize(compute);
  const publishedIds: string[] = [];
  let fenced = false;
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    const revisionFence = await captureSourceRevisionFence(
      db,
      contributingTables,
      sourceRevision?.capturedRows ?? [],
      sourceRevision?.broadBaseline,
      { mode: options.fenceMode },
    );
    if (isDerivedSink(compute)) {
      const prepared = await compute.prepare(db, chunk);
      let published: boolean;
      try {
        published = await publishSnapshotPage(db, async (tx) => {
          await fence?.(tx);
          if (!(await isSourceRevisionFresh(tx, revisionFence))) return false;
          await compute.publish(tx, chunk, prepared, SNAPSHOT_FOLLOW_UP_LIMIT, {
            exhaustivePass: options.exhaustivePass,
          });
          // Acquire non-blocking exclusive source-table advisory locks and
          // re-verify freshness right before commit (zero deadlock risk).
          await assertSourceRevisionCommitFence(tx, revisionFence);
          return true;
        });
      } catch (error) {
        if (error instanceof StaleSourceRevision) published = false;
        else throw error;
      }
      if (!published) {
        fenced = true;
        break;
      }
      publishedIds.push(...chunk);
    } else {
      const values = await compute(db, chunk);
      let published: boolean;
      try {
        published = await publishSnapshotPage(db, async (tx) => {
          await fence?.(tx);
          let chunkFenced = false;
          await publishRebuiltValues(tx, declaration, chunk, values, {
            sourceRevisionFence: revisionFence,
            onFenced: () => {
              chunkFenced = true;
            },
          });
          return !chunkFenced;
        });
      } catch (error) {
        if (error instanceof StaleSourceRevision) published = false;
        else throw error;
      }
      if (!published) {
        fenced = true;
        break;
      }
      publishedIds.push(...chunk);
    }
  }
  return { publishedIds, fenced, contributingTables };
}

/** Reconcilers by the name a declaration's `reconciler` gives, each taking record IDs. */
export type DerivedReconcilers = Readonly<
  Record<string, (db: Database, ids: readonly string[]) => Promise<void>>
>;

export type DerivedRefreshOutcome = {
  /** Records refreshed, summed across declarations. */
  refreshed: number;
  /** Declarations whose dependents were too broad to resolve by ID. */
  broad: string[];
  /** Declarations skipped because a contributing source row or broad sentinel advanced before publish. */
  fenced: string[];
  /** Source tables whose captured rows must stay queued because a declaration reading them was fenced. */
  fencedTables: string[];
};

/**
 * Refresh the derived values writes can change, for just the records they
 * reach: each declaration that reads a written table resolves its dependent
 * IDs through the declared match and path, then recomputes those once.
 * Declarations run in rebuild order; a dependent of a refreshed value
 * refreshes the records its `dependsOn` match reaches after it, and a
 * self-dependency (a parent's subtree rollup) follows every record above.
 * A table in `broadTables` had a statement too large to list its rows, so
 * every declaration that reads it sweeps instead. A reconciler-owned
 * declaration is reconciled for the records the writes reach, and `fence`
 * runs in every publish transaction.
 */
export async function refreshDerivedForWrite(
  db: Database,
  computes: DerivedComputes,
  writes: readonly DerivedWrite[],
  options: {
    broadTables?: readonly string[];
    fence?: PublishFence;
    reconcilers?: DerivedReconcilers;
    capturedRows?: readonly CapturedSourceRow[];
    broadBaseline?: ReadonlyMap<string, string>;
  } = {},
): Promise<DerivedRefreshOutcome> {
  const broadTables = options.broadTables ?? [];
  const outcome: DerivedRefreshOutcome = {
    refreshed: 0,
    broad: [],
    fenced: [],
    fencedTables: [],
  };
  const fencedTablesSet = new Set<string>();
  const sourceRevision: SourceRevisionContext | undefined =
    options.capturedRows || options.broadBaseline
      ? {
          capturedRows: options.capturedRows ?? [],
          broadBaseline: options.broadBaseline,
        }
      : undefined;
  const declarations = rebuildDeclarations();
  const byTarget = new Map(declarations.map((entry) => [entry.target, entry]));
  const refreshedIds = new Map<string, readonly string[]>();
  for (const declaration of declarations) {
    const ids = new Set<string>();
    const dependencies = declaration.dependsOn.map((dependency) => ({
      dependency,
      source: byTarget.get(`${dependency.entity}.${dependency.key}`),
    }));
    try {
      for (const { source, dependency } of dependencies) {
        const carried = source && refreshedIds.get(source.target);
        if (!carried || source === declaration) continue;
        for (const id of await resolveDependentTargets(
          db,
          declaration,
          source,
          dependency,
          carried,
          REFRESH_TARGET_LIMIT,
        ))
          ids.add(id);
      }
      for (const write of writes)
        for (const input of writtenInputs(declaration, write)) {
          if (broadTables.includes(write.table))
            throw new BroadDerivedWrite(declaration.target);
          for (const id of await resolveInputTargets(
            db,
            declaration,
            input,
            write,
            REFRESH_TARGET_LIMIT,
          ))
            ids.add(id);
          if (ids.size > REFRESH_TARGET_LIMIT)
            throw new BroadDerivedWrite(declaration.target);
        }
      const selfDependencies = dependencies
        .filter(({ source }) => source === declaration)
        .map(({ dependency }) => dependency);
      if (selfDependencies.length && ids.size) {
        // Fixed point across every self-dependency path so alternating edges
        // (e.g. option sub-recipe -> primary sub-recipe) reach transitive parents.
        let frontier = [...ids];
        while (frontier.length) {
          const next = new Set<string>();
          for (const dependency of selfDependencies) {
            for (const id of await resolveDependentTargets(
              db,
              declaration,
              declaration,
              dependency,
              frontier,
              REFRESH_TARGET_LIMIT,
            )) {
              if (!ids.has(id)) {
                ids.add(id);
                next.add(id);
                if (ids.size > REFRESH_TARGET_LIMIT)
                  throw new BroadDerivedWrite(declaration.target);
              }
            }
          }
          frontier = [...next];
        }
      }
    } catch (error) {
      if (!(error instanceof BroadDerivedWrite)) throw error;
      outcome.broad.push(declaration.target);
      continue;
    }
    if (!ids.size) continue;
    const selected = [...ids];
    const result = await refreshDeclaration(
      db,
      computes,
      declaration,
      selected,
      options.fence,
      sourceRevision,
    );
    if (result.fenced) {
      outcome.fenced.push(declaration.target);
      for (const table of result.contributingTables) fencedTablesSet.add(table);
      log.info(
        "skipped stale derived publication after source revision advanced",
        {
          target: declaration.target,
          tables: result.contributingTables,
        },
      );
      if (result.publishedIds.length > 0) {
        refreshedIds.set(declaration.target, result.publishedIds);
        outcome.refreshed += result.publishedIds.length;
      }
      continue;
    }
    refreshedIds.set(declaration.target, selected);
    outcome.refreshed += selected.length;
  }
  for (const declaration of reconciledDeclarations()) {
    const reconcile =
      declaration.reconciler && options.reconcilers?.[declaration.reconciler];
    if (!reconcile) continue;
    const ids = new Set<string>();
    try {
      for (const write of writes)
        for (const input of writtenInputs(declaration, write)) {
          if (broadTables.includes(write.table))
            throw new BroadDerivedWrite(declaration.target);
          for (const id of await resolveInputTargets(
            db,
            declaration,
            input,
            write,
            RECONCILE_TARGET_LIMIT,
          ))
            ids.add(id);
          if (ids.size > RECONCILE_TARGET_LIMIT)
            throw new BroadDerivedWrite(declaration.target);
        }
    } catch (error) {
      if (!(error instanceof BroadDerivedWrite)) throw error;
      // A reconciler has no keyset sweep; its writers and the daily
      // reconciliation own a write this broad.
      log.warn("derived write too broad to reconcile by ID", {
        target: declaration.target,
        tables: writes.map((write) => write.table),
        writeIds: writes.reduce((sum, write) => sum + write.ids.length, 0),
      });
      continue;
    }
    if (!ids.size) continue;
    await reconcile(db, [...ids]);
    outcome.refreshed += ids.size;
  }
  if (outcome.broad.length)
    log.info("derived write too broad for a targeted refresh", {
      tables: writes.map((write) => write.table),
      targets: outcome.broad,
    });
  outcome.fencedTables = [...fencedTablesSet].sort();
  return outcome;
}

const targetSweepCursor = z
  .object({
    afterId: z.uuid().nullable().default(null),
    /** The newest sweep marker pending when this sweep started. */
    upTo: z.number().int().nullable().default(null),
    /** Records refreshed so far, for the chain's progress. */
    processed: z.number().int().nonnegative().default(0),
    /** Consecutive source-revision fence retries on the current page. */
    fenceRetries: z.number().int().nonnegative().default(0),
  })
  .catch({ afterId: null, upTo: null, processed: 0, fenceRetries: 0 });

const SWEEP_FENCE_BACKOFF_BASE_MS = 1_000;
const SWEEP_FENCE_BACKOFF_MAX_MS = 30_000;
const SWEEP_LEASE_ESCALATION_RETRIES = 2;
const SWEEP_LEASE_BUSY_DELAY_MS = 2_000;

/**
 * One keyset page of a single declaration: the bounded fallback for a write
 * whose dependents cannot be resolved by ID, instead of a sweep of every
 * declaration. The chain visits every live record before it settles its
 * marker, so a page publishes as part of an exhaustive pass.
 */
export async function sweepDerivedTargetPage(
  db: Database,
  computes: DerivedComputes,
  target: string,
  raw: PageJson | null,
): Promise<DirectPageResult> {
  const declaration = rebuildDeclarations().find(
    (entry) => entry.target === target,
  );
  if (!declaration) return { cursor: null, done: true };
  const cursor = targetSweepCursor.parse(raw ?? {});
  const upTo = cursor.upTo ?? (await latestSweepMarker(db, target));
  const size = preparationBatchSize(computes[declaration.compute]);
  const ids = await enumerateSnapshotPage(
    db,
    declaration,
    cursor.afterId,
    size,
  );
  if (ids.length) {
    let result: RefreshDeclarationResult;
    let fenceMode: SourceRevisionFenceMode = "drain_xmin";
    if (cursor.fenceRetries >= SWEEP_LEASE_ESCALATION_RETRIES) {
      fenceMode = "lease_only";
      // `DerivedDrain.holder` is a PostgreSQL `uuid` column.
      const holder = crypto.randomUUID();
      const acquired = await acquireDrainLease(db, holder, DRAIN_LEASE_MS);
      if (!acquired) {
        log.info(
          "deferring escalated derived target sweep page while drain lease is held",
          {
            target,
            afterId: cursor.afterId,
            fenceRetries: cursor.fenceRetries,
            delayMs: SWEEP_LEASE_BUSY_DELAY_MS,
          },
        );
        return {
          cursor: {
            afterId: cursor.afterId,
            upTo,
            processed: cursor.processed,
            fenceRetries: cursor.fenceRetries,
          },
          availableAt: new Date(Date.now() + SWEEP_LEASE_BUSY_DELAY_MS),
          done: false,
        };
      }
      let succeeded = false;
      let cleanupError: Error | undefined;
      try {
        result = await refreshDeclaration(
          db,
          computes,
          declaration,
          ids,
          async (tx) => {
            try {
              await renewDrainLease(tx, holder, DRAIN_LEASE_MS);
            } catch (error) {
              if (error instanceof DrainLeaseLost) {
                throw new StaleSourceRevision();
              }
              throw error;
            }
          },
          undefined,
          { fenceMode, exhaustivePass: true },
        );
        succeeded = true;
      } finally {
        let released = false;
        try {
          await releaseDrainLease(db, holder);
          released = true;
        } catch (error) {
          log.warn(
            "failed to release derived drain lease after escalated sweep",
            {
              target,
              error,
            },
          );
          if (succeeded) {
            cleanupError =
              error instanceof Error ? error : new Error(String(error));
          }
        }
        if (released) {
          try {
            if (await capturedWritesPending(db)) {
              await wakeDerivedDrain();
            }
          } catch (error) {
            log.warn("failed to wake derived drain after escalated sweep", {
              target,
              error,
            });
            if (succeeded) {
              cleanupError ??=
                error instanceof Error ? error : new Error(String(error));
            }
          }
        }
      }
      if (cleanupError) throw cleanupError;
    } else {
      result = await refreshDeclaration(
        db,
        computes,
        declaration,
        ids,
        undefined,
        undefined,
        { fenceMode, exhaustivePass: true },
      );
    }
    if (result.fenced) {
      const nextFenceRetries = cursor.fenceRetries + 1;
      const backoffMs = Math.min(
        SWEEP_FENCE_BACKOFF_MAX_MS,
        SWEEP_FENCE_BACKOFF_BASE_MS * 2 ** Math.min(cursor.fenceRetries, 5),
      );
      log.info(
        "retrying derived target sweep page after source revision advanced",
        {
          target,
          afterId: cursor.afterId,
          fenceMode,
          fenceRetries: nextFenceRetries,
          backoffMs,
        },
      );
      return {
        cursor: {
          afterId: cursor.afterId,
          upTo,
          processed: cursor.processed,
          fenceRetries: nextFenceRetries,
        },
        availableAt: new Date(Date.now() + backoffMs),
        done: false,
      };
    }
  }
  const last = ids.at(-1);
  const processed = cursor.processed + ids.length;
  if (ids.length === size && last)
    return {
      cursor: { afterId: last, upTo, processed, fenceRetries: 0 },
      done: false,
    };
  // A sweep publishes without capture, so the values that depend on this one
  // sweep after it; their markers land before this one settles, so they never
  // read fresh in between, and carry forward the parent sweep's oldest dirtyAt.
  const parentDirtyAt = await oldestSweepMarkerDirtyAt(db, target);
  for (const dependent of rebuildDeclarations())
    if (
      dependent.target !== target &&
      dependent.dependsOn.some(
        (dependency) => `${dependency.entity}.${dependency.key}` === target,
      )
    )
      await requestTargetSweep(db, dependent.target, parentDirtyAt);
  await settleSweepMarkers(db, target, upTo);
  return { cursor: null, done: true };
}
