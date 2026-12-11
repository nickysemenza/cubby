import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import type { EntityStoredDerivedDeclaration } from "~/server/db/derived-declarations";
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
} from "~/server/generic/derived/repo/rebuild";
import { SNAPSHOT_FOLLOW_UP_LIMIT } from "~/server/generic/derived/repo/snapshot-state";
import {
  BroadDerivedWrite,
  resolveDependentTargets,
  resolveInputTargets,
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("derived-refresh");

/** Past this many dependents a write sweeps its declaration instead. */
const REFRESH_TARGET_LIMIT = 250;

/** Recompute and publish one declaration for exactly `ids`, a batch per transaction. */
async function refreshDeclaration(
  db: Database,
  computes: DerivedComputes,
  declaration: EntityStoredDerivedDeclaration,
  ids: readonly string[],
): Promise<void> {
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const size = preparationBatchSize(compute);
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    if (isDerivedSink(compute)) {
      const prepared = await compute.prepare(db, chunk);
      await publishSnapshotPage(db, (tx) =>
        compute.publish(tx, chunk, prepared, SNAPSHOT_FOLLOW_UP_LIMIT),
      );
    } else {
      const values = await compute(db, chunk);
      await publishSnapshotPage(db, (tx) =>
        publishRebuiltValues(tx, declaration, chunk, values),
      );
    }
  }
}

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
 * every declaration that reads it sweeps instead.
 */
export async function refreshDerivedForWrite(
  db: Database,
  computes: DerivedComputes,
  writes: readonly DerivedWrite[],
  broadTables: readonly string[] = [],
): Promise<DerivedRefreshOutcome> {
  const outcome: DerivedRefreshOutcome = { refreshed: 0, broad: [] };
  const declarations = rebuildDeclarations();
  const byTarget = new Map(declarations.map((entry) => [entry.target, entry]));
  const refreshedIds = new Map<string, readonly string[]>();
  for (const declaration of declarations) {
    const ids = new Set<string>();
    const dependencies = declaration.dependsOn.map((dependency) => ({
      ...dependency,
      source: byTarget.get(`${dependency.entity}.${dependency.key}`),
    }));
    try {
      for (const { source, match } of dependencies) {
        const carried = source && refreshedIds.get(source.target);
        if (!carried || source === declaration) continue;
        for (const id of await resolveDependentTargets(
          db,
          declaration,
          source,
          match,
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
      for (const { source, match } of dependencies)
        if (source === declaration && match && ids.size)
          for (const id of await resolveDependentTargets(
            db,
            declaration,
            declaration,
            match,
            [...ids],
            REFRESH_TARGET_LIMIT,
          ))
            ids.add(id);
    } catch (error) {
      if (!(error instanceof BroadDerivedWrite)) throw error;
      outcome.broad.push(declaration.target);
      continue;
    }
    if (!ids.size) continue;
    const selected = [...ids];
    await refreshDeclaration(db, computes, declaration, selected);
    refreshedIds.set(declaration.target, selected);
    outcome.refreshed += selected.length;
  }
  if (outcome.broad.length)
    log.info("derived write too broad for a targeted refresh", {
      tables: writes.map((write) => write.table),
      targets: outcome.broad,
    });
  return outcome;
}

const targetSweepCursor = z
  .object({ afterId: z.uuid().nullable().default(null) })
  .catch({ afterId: null });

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
  const { afterId } = targetSweepCursor.parse(raw ?? {});
  const size = preparationBatchSize(computes[declaration.compute]);
  const ids = await enumerateSnapshotPage(db, declaration, afterId, size);
  if (ids.length) await refreshDeclaration(db, computes, declaration, ids);
  const last = ids.at(-1);
  return ids.length === size && last
    ? { cursor: { afterId: last }, done: false }
    : { cursor: null, done: true };
}
