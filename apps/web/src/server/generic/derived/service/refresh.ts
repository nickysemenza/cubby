import { z } from "zod";

import type { Database } from "~/server/db/database";
import {
  isDerivedSink,
  preparationBatchSize,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  enumerateSnapshotPage,
  publishRebuiltValues,
  publishSnapshotPage,
  rebuildDeclarations,
  reconciledDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import { SNAPSHOT_FOLLOW_UP_LIMIT } from "~/server/generic/derived/repo/snapshot-state";
import {
  latestSweepMarker,
  requestTargetSweep,
  settleSweepMarkers,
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

/** A check run inside each publish transaction before it writes. */
type PublishFence = (tx: Database) => Promise<void>;

/** Recompute and publish one declaration for exactly `ids`, a batch per transaction. */
async function refreshDeclaration(
  db: Database,
  computes: DerivedComputes,
  declaration: ReturnType<typeof rebuildDeclarations>[number],
  ids: readonly string[],
  fence?: PublishFence,
): Promise<void> {
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const size = preparationBatchSize(compute);
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    if (isDerivedSink(compute)) {
      const prepared = await compute.prepare(db, chunk);
      await publishSnapshotPage(db, async (tx) => {
        await fence?.(tx);
        return compute.publish(tx, chunk, prepared, SNAPSHOT_FOLLOW_UP_LIMIT);
      });
    } else {
      const values = await compute(db, chunk);
      await publishSnapshotPage(db, async (tx) => {
        await fence?.(tx);
        await publishRebuiltValues(tx, declaration, chunk, values);
      });
    }
  }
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
  } = {},
): Promise<DerivedRefreshOutcome> {
  const broadTables = options.broadTables ?? [];
  const outcome: DerivedRefreshOutcome = { refreshed: 0, broad: [] };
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
    await refreshDeclaration(
      db,
      computes,
      declaration,
      selected,
      options.fence,
    );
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
            REFRESH_TARGET_LIMIT,
          ))
            ids.add(id);
          if (ids.size > REFRESH_TARGET_LIMIT)
            throw new BroadDerivedWrite(declaration.target);
        }
    } catch (error) {
      if (!(error instanceof BroadDerivedWrite)) throw error;
      // A reconciler has no keyset sweep; its writers and the daily
      // reconciliation own a write this broad.
      log.warn("derived write too broad to reconcile by ID", {
        target: declaration.target,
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
  return outcome;
}

const targetSweepCursor = z
  .object({
    afterId: z.uuid().nullable().default(null),
    /** The newest sweep marker pending when this sweep started. */
    upTo: z.number().int().nullable().default(null),
    /** Records refreshed so far, for the chain's progress. */
    processed: z.number().int().nonnegative().default(0),
  })
  .catch({ afterId: null, upTo: null, processed: 0 });

/**
 * One keyset page of a single declaration: the bounded fallback for a write
 * whose dependents cannot be resolved by ID, instead of a sweep of every
 * declaration.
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
  if (ids.length) await refreshDeclaration(db, computes, declaration, ids);
  const last = ids.at(-1);
  const processed = cursor.processed + ids.length;
  if (ids.length === size && last)
    return { cursor: { afterId: last, upTo, processed }, done: false };
  // A sweep publishes without capture, so the values that depend on this one
  // sweep after it; their markers land before this one settles, so they never
  // read fresh in between.
  for (const dependent of rebuildDeclarations())
    if (
      dependent.target !== target &&
      dependent.dependsOn.some(
        (dependency) => `${dependency.entity}.${dependency.key}` === target,
      )
    )
      await requestTargetSweep(db, dependent.target);
  await settleSweepMarkers(db, target, upTo);
  return { cursor: null, done: true };
}
